// Host core: the room "server" running inside the host player's browser.
//
// Players are peers on the relay transport (see net.js). The host's own
// messages arrive through a loopback (its `send` closure IS the local
// onMessage callback), so the host UI code is identical to a joiner's.
//
// Trust note: the relay carries protocol messages from every peer, so any
// peer could in principle inject messages directly. The host still validates
// and rate-limits everything it relays, but a malicious peer in the room
// could bypass it. Same trust level as sharing the room code — play with
// people you invited.

import { Room, isLegalPlayerColor } from './room.js';
import { GameManager } from './manager.js';
import { GAMES } from './games/registry.js';
import {
  sanitizeName,
  sanitizeChat,
  sanitizeChatImage,
  sanitizeClientId,
  clampCoord,
  TokenBucket,
  SlidingWindow,
} from './protocol.js';
import { loadAll } from './data.js';

// Diagnostics — browser console only (keeps node:test TAP output clean).
const logInfo = (...args) => { if (globalThis.window) console.info('[gamesnight]', ...args); };

// A peer whose pings fail this many consecutive ticks (5 s apart) is dropped.
const MAX_MISSED_PINGS = 3;

// A player whose relay presence vanished is parked this long before their
// room slot is dropped: presence is deleted server-side the moment the socket
// dies, often seconds BEFORE the client's SDK reconnects and re-publishes it
// (see net.js keepPresence_). Dropping instantly would kick players out of
// games — sometimes aborting the round — for a two-second network hiccup.
export const PRESENCE_GRACE_MS = 8000;

export async function startHost({ name, clientId, sendTo, onMessage, pingPeer, maxPlayers = 12, joinAsPlayer = true, adopt = null, presenceGraceMs = PRESENCE_GRACE_MS, store = null }) {
  await loadAll(); // dictionary + word packs must exist before games run
  return new HostCore({ name, clientId, sendTo, onMessage, pingPeer, maxPlayers, joinAsPlayer, adopt, presenceGraceMs, store });
}

class HostCore {
  constructor({ name, clientId, sendTo, onMessage, pingPeer, maxPlayers = 12, joinAsPlayer = true, adopt = null, presenceGraceMs = PRESENCE_GRACE_MS, store = null }) {
    this.sendTo = sendTo;
    this.pingPeer = pingPeer;
    this.onMessage = onMessage; // local loopback: the host player's "socket"
    this.presenceGraceMs = presenceGraceMs;
    this.pendingDrop = new Map(); // peerId -> grace timer (see peerLeft)
    // Relay persistence (wired up by net.js): tombstone mirror, session
    // checkpoints, ghost-inbox cleanup. Paths are relative to rooms/<code>/.
    this.store = store;
    this.room = new Room({
      maxPlayers,
      onDeparted: (clientId, entry) => {
        if (!this.store) return;
        if (entry) this.store.set(`departed/${clientId}`, entry);
        else this.store.remove(`departed/${clientId}`);
      },
    });
    this.games = new GameManager({ room: this.room });
    this.games.onCheckpoint = (snap) => this.store?.set('session', snap);
    this.games.onSessionEnd = () => this.store?.remove('session');
    this.byPeer = new Map(); // relay peerId -> player

    if (adopt) {
      this.adopt_(adopt);
      return;
    }

    // The host player itself (tests host without playing). Its outbound
    // "socket" is the loopback, so broadcasts (which call every player's
    // send) reach the host UI too.
    this.self = null;
    if (joinAsPlayer) {
      this.self = this.room.add(name, (obj) => onMessage(obj), clientId);
      attachLimits(this.self);
      onMessage({
        t: 'welcome',
        you: this.self.id,
        hostId: this.self.id,
        players: this.room.roster(),
        chat: this.room.chat,
      });
      this.games.onPlayerJoined(this.self); // hands the host the lobby (or a running game)
    }
    this.games.hostPlayerId = this.self?.id ?? null;
  }

  // Host hand-off: rebuild the room from a joiner's shadow snapshot (see
  // shadow.js). Players keep their ids, colors and send targets; lobby votes
  // and results-screen votes are restored. A round that was running is
  // restored from the relay session checkpoint when one exists (see
  // session-snapshot.js); otherwise it is cancelled back to the lobby.
  adopt_(adopt) {
    let maxId = 0;
    for (const p of adopt.players) {
      if (p.id === adopt.oldHostId) {
        // Park the departed host's identity: a REFRESHING host reloads and
        // auto-joins with the same client id, and the parked entry makes that
        // hello reattach to the same player (id, color, win count) instead of
        // minting a stranger with a fresh id and a zeroed score.
        if (adopt.oldHostPeerId) {
          this.room.parkIdentity(adopt.oldHostPeerId, p);
          // Probe hellos from the election may have recreated their inbox —
          // nobody will ever consume those.
          this.store?.remove(`inbox/${adopt.oldHostPeerId}`);
        }
        continue; // the departed host is gone
      }
      const isSelf = p.id === adopt.selfId;
      const player = {
        id: p.id,
        name: p.name,
        color: p.color,
        wins: p.wins ?? 0,
        send: isSelf ? (obj) => this.onMessage(obj) : (obj) => this.sendTo(p.peerId, obj),
        clientId: null,
        peerId: isSelf ? null : p.peerId,
      };
      this.room.players.set(p.id, player);
      if (!isSelf && p.peerId) this.byPeer.set(p.peerId, player);
      attachLimits(player);
      const n = parseInt(String(p.id).slice(1), 10);
      if (Number.isFinite(n)) maxId = Math.max(maxId, n);
    }
    this.room.nextId = maxId + 1;
    this.self = this.room.players.get(adopt.selfId);
    this.games.hostPlayerId = this.self?.id ?? null;
    this.room.chat = adopt.chat.slice(-this.room.chatHistoryLimit);

    // Replay the phase the room was in (votes included; a live game degrades
    // to the lobby).
    // Identity tombstones from the relay outlive the old host's memory —
    // players who left BEFORE the hand-off reattach with their id, color and
    // wins. Newest first, capped, and skipped for ids a live player claims.
    if (adopt.departed && typeof adopt.departed === 'object') {
      const tombstones = Object.entries(adopt.departed)
        .filter(([cid, e]) => cid && e && typeof e === 'object' && typeof e.id === 'string' && typeof e.name === 'string')
        .map(([cid, e]) => [cid, { id: String(e.id), name: String(e.name), color: e.color, wins: e.wins ?? 0, ts: e.ts ?? 0 }])
        .sort((a, b) => b[1].ts - a[1].ts)
        .slice(0, 50);
      for (const [cid, e] of tombstones) {
        if (!this.room.claimsClientId(cid)) this.room.departed.set(cid, e);
      }
    }

    if (adopt.phase === 'ended') {
      this.games.phase = 'ended';
      this.games.lastGameId = adopt.lastGameId;
      this.games.endVotes = new Map(Object.entries(adopt.endVotes));
    } else {
      this.games.phase = 'lobby';
      this.games.votes = new Map(Object.entries(adopt.votes));
    }
    // The departed host no longer counts toward any vote.
    this.games.votes.delete(adopt.oldHostId);
    this.games.endVotes.delete(adopt.oldHostId);

    this.onMessage({
      t: 'welcome',
      you: this.self.id,
      hostId: this.self.id,
      players: this.room.roster(),
      chat: this.room.chat,
    });
    this.room.broadcast({ t: 'leave', id: adopt.oldHostId, hostId: this.self.id });
    this.room.broadcast({ t: 'system', text: `${adopt.oldHostName} left` });
    this.room.broadcast({ t: 'system', text: `${this.self.name} is now the host` });

    let restored = false;
    if (adopt.session && adopt.session.v === 1 && GAMES.has(adopt.session.game)) {
      // Mid-game hand-off with a restorable snapshot: the round continues
      // under the new host instead of degrading to the lobby.
      this.games.start(adopt.session.game, adopt.session);
      // The rebuilt roster excludes the departed host — the session must
      // learn they are gone (turn orders, parked votes, abort checks) —
      // unless the departure flush already folded that into the snapshot.
      if (!adopt.session.hostGone) {
        this.games.onPlayerLeft({ id: adopt.oldHostId, clientId: adopt.oldHostPeerId });
      }
      this.games.sendViews();
      restored = true;
    } else if (adopt.hadGame) {
      this.room.broadcast({ t: 'system', text: 'The host left mid-game — the round was cancelled.' });
      this.room.broadcast({ t: 'gameOver', aborted: true });
    }
    if (restored) {
      // gameStart, per-player views and quit votes already went out via the
      // restore path; a lobby broadcast would clobber the running game.
    } else if (this.games.phase === 'ended') this.games.broadcastEnded();
    else this.games.broadcastLobby();
    if (!restored) {
      this.games.maybeStart(); // everyone may already have voted
      this.games.broadcastQuitVotes();
    }
  }

  // ---------- peer lifecycle (wired up by net.js) ----------

  handleRemote(peerId, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
    let player = this.byPeer.get(peerId);
    if (!player) {
      if (msg.t !== 'hello') return; // nothing but hello before identity
      this.hello_(peerId, msg);
      return;
    }
    if (msg.t === 'hello') {
      // Re-hello from the same transport address: the client rebuilt its
      // relay connection (blip, liveness rejoin, quick reload) faster than
      // presence noticed — or the old connection is a ghost. Re-deliver the
      // session in place instead of swallowing the hello — a swallowed hello
      // strands the returning client on "Connecting…" until presence reaps
      // the old entry (or forever, for ghosts).
      this.refresh_(player, msg);
      return;
    }
    if (msg.t === 'bye') {
      // Explicit goodbye (leave button): skip the presence grace window.
      this.cancelPendingDrop(peerId);
      this.byPeer.delete(peerId);
      if (this.room.players.get(player.id) === player) this.drop_(player);
      return;
    }
    this.handle_(player, msg);
  }

  peerLeft(peerId) {
    const player = this.byPeer.get(peerId);
    if (!player) return;
    // Presence is a flaky signal: a relay blip deletes the peer entry
    // server-side seconds before the client reconnects and re-publishes it.
    // Park the room slot for a grace window instead of dropping it: presence
    // coming back (peerBack, via net.js) or a re-hello (refresh_) cancels
    // the drop; a peer that is genuinely gone is evicted either by this
    // timer or by the ping sweep, whichever lands first.
    if (this.presenceGraceMs <= 0) {
      this.byPeer.delete(peerId);
      this.drop_(player);
      return;
    }
    this.cancelPendingDrop(peerId); // a re-flicker restarts the window
    this.pendingDrop.set(peerId, setTimeout(() => {
      this.pendingDrop.delete(peerId);
      if (this.byPeer.get(peerId) !== player) return;
      // A reattached player (reconnect with a fresh peerId) owns the room
      // slot now — only drop it if this peer is still the live owner.
      if (this.room.players.get(player.id) !== player) return;
      this.byPeer.delete(peerId);
      this.drop_(player);
    }, this.presenceGraceMs));
  }

  // Presence came back before the grace window elapsed: the player never
  // actually left. Cancel the parked drop (wired up by net.js).
  peerBack(peerId) {
    this.cancelPendingDrop(peerId);
  }

  cancelPendingDrop(peerId) {
    const t = this.pendingDrop.get(peerId);
    if (t) {
      clearTimeout(t);
      this.pendingDrop.delete(peerId);
    }
  }

  // Local UI action: routed through the exact same path as remote messages.
  localHandle(msg) {
    this.handle_(this.self, msg);
  }

  // ---------- periodic ping / dead-peer sweep (called every 5 s by net.js) ----------

  async tick() {
    // Ping all peers in parallel — one slow/half-dead peer must not delay
    // everyone else's display update. Failures count toward eviction.
    const measurements = [...this.room.players.values()].map(async (p) => {
      if (p === this.self) return [p.id, 0];
      if (!p.peerId) return [p.id, null]; // never ping the broadcast address
      try {
        const ms = Math.round(await this.pingPeer(p.peerId));
        p.missedPings = 0;
        return [p.id, ms];
      } catch {
        p.missedPings = (p.missedPings || 0) + 1;
        if (p.missedPings >= MAX_MISSED_PINGS) {
          this.cancelPendingDrop(p.peerId);
          this.byPeer.delete(p.peerId);
          this.drop_(p);
          return null;
        }
        return [p.id, null];
      }
    });
    const pings = {};
    for (const m of await Promise.all(measurements)) {
      if (m) pings[m[0]] = m[1];
    }
    // hostId rides along so joiners' shadows always know who the host is —
    // a hand-off must move the star AND the election's oldHostId even if a
    // leave broadcast was missed (see shadow.js).
    this.room.broadcast({ t: 'pings', pings, hostId: this.self?.id ?? null });
  }

  // ---------- internals ----------

  // A known player helloed again from their own address: same player object
  // (id, color, votes all intact), refreshed name and a full state re-send.
  refresh_(player, msg) {
    logInfo(`[gamesnight] re-hello from ${player.name} (${String(player.peerId).slice(0, 10)}…) — reattaching in place`);
    const name = sanitizeName(msg.name);
    if (name && name !== player.name) {
      player.name = name;
      this.room.broadcast({ t: 'update', player: this.room.publicPlayer(player) });
    }
    player.missedPings = 0;
    this.cancelPendingDrop(player.peerId); // re-hello during the grace window: they never left
    this.sendTo(player.peerId, { t: 'welcome', you: player.id, hostId: this.self?.id ?? null, players: this.room.roster(), chat: this.room.chat });
    this.sendTo(player.peerId, { t: 'pings', pings: { [player.id]: null } });
    this.games.refreshPlayer(player);
  }

  hello_(peerId, msg) {
    logInfo(`[gamesnight] hello from ${sanitizeName(msg.name) ?? '?'} (${String(peerId).slice(0, 10)}…)`);
    const name = sanitizeName(msg.name);
    if (!name) {
      this.sendTo(peerId, { t: 'error', message: 'Invalid name.' });
      return;
    }
    if (this.room.isFull()) {
      this.sendTo(peerId, { t: 'error', message: 'Room is full.' });
      return;
    }
    const player = this.room.add(name, (obj) => this.sendTo(peerId, obj), sanitizeClientId(msg.clientId));
    player.peerId = peerId;
    this.byPeer.set(peerId, player);
    attachLimits(player);
    this.sendTo(peerId, { t: 'welcome', you: player.id, hostId: this.self?.id ?? null, players: this.room.roster(), chat: this.room.chat });
    this.sendTo(peerId, { t: 'pings', pings: { [player.id]: null } }); // real RTT lands with the next tick
    this.room.broadcast({ t: 'join', player: this.room.publicPlayer(player) }, { except: player });
    this.room.broadcast({ t: 'system', text: `${player.name} joined` }, { except: player });
    this.games.onPlayerJoined(player); // lobby state, or slot into a running game
  }

  // The message switch. Everything is validated and rate-limited here;
  // clients are never trusted.
  handle_(player, msg) {
    switch (msg.t) {
      case 'hello':
        return; // duplicate hello from an already-joined peer
      case 'cursor': {
        const x = clampCoord(msg.x);
        const y = clampCoord(msg.y);
        if (x === null || y === null) return;
        if (!player.cursorBucket.tryTake(Date.now())) return;
        this.room.broadcast({ t: 'cursors', moves: [{ id: player.id, x, y }] }, { except: player });
        this.games.onCursor(player.id, x, y); // cursor-driven games read the stream here
        return;
      }
      case 'chat': {
        const text = sanitizeChat(msg.text);
        const image = sanitizeChatImage(msg.image);
        if (!text && !image) return;
        if (!player.chatWindow.tryTake(Date.now())) {
          player.send({ t: 'warn', message: 'Slow down a little.' });
          return;
        }
        if (image && !player.imageWindow.tryTake(Date.now())) {
          player.send({ t: 'warn', message: 'Too many pictures — wait a bit.' });
          return;
        }
        const entry = { id: player.id, name: player.name, text: text || '', ts: Date.now() };
        if (image) entry.image = image;
        this.room.addChat(entry);
        this.room.broadcast({ t: 'chat', ...entry });
        return;
      }
      case 'rename': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        const name = sanitizeName(msg.name);
        if (!name || name === player.name) return;
        player.name = name;
        this.room.broadcast({ t: 'update', player: this.room.publicPlayer(player) });
        return;
      }
      case 'color': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        const color = typeof msg.color === 'string' ? msg.color.toLowerCase() : '';
        // Fixed palette colors plus custom #rrggbb hex (visibility-checked).
        if (!isLegalPlayerColor(color)) return;
        const taken = [...this.room.players.values()].some((p) => p !== player && p.color === color);
        if (taken) {
          player.send({ t: 'warn', message: 'That color is already taken.' });
          return;
        }
        player.color = color;
        this.room.broadcast({ t: 'update', player: this.room.publicPlayer(player) });
        return;
      }
      case 'voteGame': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        this.games.vote(player, msg.gameId);
        return;
      }
      case 'voteEnd': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        this.games.voteEnd(player, msg.choice);
        return;
      }
      case 'voteQuit': {
        if (!player.profileWindow.tryTake(Date.now())) return;
        this.games.voteQuit(player);
        return;
      }
      case 'gameAction': {
        if (!player.gameBucket.tryTake(Date.now())) return;
        this.games.action(player, msg);
        return;
      }
      default:
        return; // unknown types ignored
    }
  }

  // Any joiner whose relay socket is still alive? Parked players (presence
  // gone, grace window running) count as gone — their return path is a
  // fresh join, and a wiped room simply fails that hello.
  hasLiveOthers() {
    for (const p of this.room.players.values()) {
      if (p === this.self) continue;
      if (p.peerId && !this.pendingDrop.has(p.peerId)) return true;
    }
    return false;
  }

  drop_(player) {
    const had = this.room.remove(player.id);
    if (!had) return;
    // Ghost-inbox cleanup: the departed peer can never consume again, and
    // anything pushed there (ping sweeps, probe hellos) would otherwise sit
    // in the relay until the room tree dies.
    if (player.peerId) this.store?.remove(`inbox/${player.peerId}`);
    this.room.broadcast({ t: 'leave', id: player.id });
    this.room.broadcast({ t: 'system', text: `${player.name} left` });
    this.games.onPlayerLeft(player);
  }

  // Departure flush (the pagehide path — net.js follows up with an
  // unload-proof REST write): the host leaves the SESSION first, so the
  // adopter receives post-departure state.
  checkpointNow() {
    this.games.checkpointNow(true);
  }
}

function attachLimits(player) {
  player.cursorBucket = new TokenBucket(40, 40, Date.now());
  player.chatWindow = new SlidingWindow(5, 10_000);
  player.profileWindow = new SlidingWindow(10, 10_000); // renames + color changes
  player.imageWindow = new SlidingWindow(4, 60_000); // pasted chat images (heavy payloads)
  player.gameBucket = new TokenBucket(60, 60, Date.now()); // in-game actions (stroke batches stream at up to ~60/s while drawing)
}
