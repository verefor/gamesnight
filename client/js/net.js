// Relay transport: game messages flow through a Firebase Realtime Database
// (RTDB) tree keyed by the room code — NO WebRTC, no ICE, no TURN. Works in
// every browser on every network (hardened Firefox, corporate Wi-Fi),
// because the only network requirement is one HTTPS websocket to the
// database.
//
// Topology: app-level star. The player who starts the room is the host and
// owns all room state; joiners unicast actions to the host, the host
// broadcasts state back. The host tab is still the authority — the relay
// just carries bytes.
//
// Addressing: every player has a per-tab clientId (sessionStorage — two
// tabs of one browser must never share an address; reloads keep it so
// reconnect-reattach works). Messages carry { from, to, msg }: to == null
// means everyone; the host unicasts to individual joiners by id. Delivery
// is a per-peer INBOX (rooms/<code>/inbox/<peerId>): a send pushes to the
// target's inbox, the recipient consumes and deletes each entry. A
// broadcast is one write per recipient. Joiners therefore never download
// each other's unicast traffic (RTDB bills data volume, not message count),
// and inbox entries are deleted as they are handled, so nothing lingers.
//
// Membership: each peer writes rooms/<code>/peers/<clientId> and arms
// onDisconnect().remove() on it — Firebase deletes the entry the moment the
// socket dies. The arming+publish is REDONE on every relay reconnect (the
// .info/connected keeper, keepPresence_): after a blip the server has already
// executed the old onDisconnect, so a client that published presence once
// would stay invisible to its peers for the rest of the session. A value
// listener on `peers` fires once with the CURRENT members (peers that joined
// before you do NOT produce leave events) and then on every membership
// change; the peer set is diffed against the previous one, which gives fast
// host-leave detection.
//
// Host hand-off: when the host peer disappears, the lowest-id live player is
// elected and promotes its shadow copy of the room state (see shadow.js) to
// a real HostCore. Everyone else switches their host to the adopter on its
// `adopted` message.
//
// The room code is the whole address: both sides derive the same RTDB
// subtree from it. No IP, no port, no server anywhere else.

import './compat.js'; // polyfills for older browsers (must load before the vendor bundle)
import { newRoomCode, normalizeCode } from './invite.js';
import { pickHost } from './shadow.js';
import { FIREBASE_CONFIG } from './config.js';

// Diagnostics — browser console only (keeps node:test TAP output clean).
// Bump when transport internals change: a stale cached module shows the old
// number in the console.
const TRANSPORT_VERSION = 14; // RTDB relay: re-armed presence, unload-proof bye, session/tombstone persistence
const logInfo = (...args) => { if (globalThis.window) console.info('[gamesnight]', ...args); };

const READY_TIMEOUT_MS = 6000;      // relay subscription must confirm within 6 s (+4 s grace)
const HELLO_TIMEOUT_MS = 8000;      // welcome must arrive within 8 s
const LIVENESS_TIMEOUT_MS = 20_000; // silent host for 20 s → force rejoin
const MAX_REJOIN_ATTEMPTS = 6;
const PING_INTERVAL_MS = 5000;

// Lazy Firebase bootstrap: one app + database per tab, created on first use.
// (Tests inject an in-memory relay through the instance dbFactory_ hook.)
let dbPromise = null;
async function db_() {
  if (!dbPromise) {
    dbPromise = (async () => {
      const appMod = await import('./vendor/firebase-app-13.4.0.mjs');
      const dbMod = await import('./vendor/firebase-database-13.4.0.mjs');
      const app = appMod.initializeApp(FIREBASE_CONFIG);
      return { mod: dbMod, db: dbMod.getDatabase(app, FIREBASE_CONFIG.databaseURL) };
    })();
    dbPromise.catch(() => { dbPromise = null; }); // allow a retry after a failed load
  }
  return dbPromise;
}

export class Net {
  constructor({ onMessage, onStatus, onHosted, shadow }) {
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.onHosted = onHosted; // host mode only: fired with the generated code
    this.shadow = shadow;     // join mode: the room-state mirror used for hand-off
    this.mode = null;         // 'join' | 'host'
    this.core = null;         // HostCore (host mode)
    this.code = '';
    this.hostPeerId = null;   // join mode: peer that sent us `welcome` / `adopted`
    this.livePeers = new Set(); // peers currently seen on the channel
    this.stopped = true;
    this.attempts = 0;
    this.timers = [];
    this.election = null;     // { failed: Set<playerId>, timer? } while electing
    this.mod = null;          // firebase-database module bundle
    this.db = null;           // the RTDB database instance
    this.peersRef_ = null;    // rooms/<code>/peers
    this.inboxRef_ = null;    // rooms/<code>/inbox/<myPeerId>
    this.unsubscribers = [];  // detach relay listeners on teardown
    this.inboxReady_ = false; // gate: ignore stale inbox entries during setup
    this.myPeerId = null;     // our address on the channel (== clientId)
    this.pendingPings = new Map();
    this.relayLastCursor = 0; // relay quota: cursor stream throttled to 10 Hz
    this.epoch = 0;           // bumped on teardown: aborts in-flight keepPresence_ work
    this.dbFactory_ = null;   // test hook: in-memory relay instead of Firebase
    // Relay persistence surface for the host core (tombstones, session
    // checkpoints) and for hand-off reads. Paths are relative to
    // rooms/<code>/; every call re-reads the current session so a relay
    // rebuild (rejoin) keeps working with the same closures.
    this.store = {
      get: async (path) => {
        const mod = this.mod;
        const db = this.db;
        if (!mod || !db || !this.code) return null;
        const snap = await mod.get(mod.ref(db, `rooms/${this.code}/${path}`));
        return snap ? snap.val() : null;
      },
      set: (path, value) => {
        const mod = this.mod;
        const db = this.db;
        if (!mod || !db || !this.code) return;
        try { mod.set(mod.ref(db, `rooms/${this.code}/${path}`), value).catch?.(() => {}); } catch {}
      },
      remove: (path) => {
        const mod = this.mod;
        const db = this.db;
        if (!mod || !db || !this.code) return;
        try { mod.remove(mod.ref(db, `rooms/${this.code}/${path}`)).catch?.(() => {}); } catch {}
      },
    };
  }

  // ---------- public API ----------

  // Become the host: generate a code, open the channel, boot the HostCore.
  async host({ name, clientId }) {
    await this.open_({ code: newRoomCode(), name, clientId, asHost: true });
    this.onHosted?.(this.code);
  }

  // Join an existing room by code.
  async join({ code, name, clientId }) {
    await this.open_({ code: normalizeCode(code), name, clientId, asHost: false });
  }

  send(obj) {
    if (this.stopped) return;
    if (this.mode === 'host') {
      this.core?.localHandle(obj);
      return;
    }
    if (!this.hostPeerId) return;
    // Quota: cursor streaming is the bulk of relay traffic — 10 Hz is plenty.
    if (obj.t === 'cursor') {
      const now = Date.now();
      if (now - this.relayLastCursor < 100) return;
      this.relayLastCursor = now;
    }
    this.relaySend({ to: this.hostPeerId, msg: obj });
  }

  close() {
    // Last one out wipes the room: with no successor there is nothing to
    // migrate to, so the relay node (identity tombstones, session
    // checkpoint, everything) would otherwise linger forever.
    const lastOut = this.isLastOut();
    if (!lastOut) this.goodbye();
    if (lastOut) this.wipeRoom();
    this.stopped = true;
    this.clearTimers_();
    this.teardownAll_();
    this.status_('closed');
  }

  // Tell the host we are leaving, on TWO channels:
  //  1. the normal relay (queued by the SDK; flushes while the socket lives)
  //  2. the RTDB REST endpoint via sendBeacon / fetch keepalive — the browser
  //     guarantees these outlive the page, which the websocket does not.
  // This is what makes a tab close or refresh drop the player INSTANTLY
  // instead of after the presence grace window. Idempotent on the host: a
  // duplicate bye from an unknown peer is ignored (handleRemote).
  goodbye() {
    if (this.mode !== 'join' || !this.hostPeerId || !this.code || !this.myPeerId) return;
    const msg = { t: 'bye' };
    try {
      this.relaySend({ to: this.hostPeerId, msg });
    } catch {}
    try {
      const url = `${FIREBASE_CONFIG.databaseURL}/rooms/${this.code}/inbox/${this.hostPeerId}.json`;
      const body = JSON.stringify({ from: this.myPeerId, to: this.hostPeerId, msg: JSON.stringify(msg) });
      if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
        // text/plain is CORS-safelisted — sendBeacon rejects other types.
        navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }));
      } else {
        fetch(url, { method: 'POST', body, keepalive: true }).catch(() => {});
      }
    } catch {}
  }

  // True when no OTHER transport-live peer remains: once we leave, the room
  // is dead and its relay node can be wiped. Join mode needs a completed
  // join (shadow.you) — a client that never got a welcome knows nothing
  // about the room and must not touch it.
  isLastOut() {
    if (!this.code) return false;
    if (this.mode === 'host') return this.core ? !this.core.hasLiveOthers() : true;
    if (this.mode !== 'join' || !this.shadow || this.shadow.you == null) return false;
    const snap = this.shadow.snapshot();
    // The host's roster entry carries no peerId (their transport address
    // lives in hostPeerId), so liveness is checked on both channels.
    const hostLive = this.hostPeerId != null && this.livePeers.has(this.hostPeerId);
    const otherLive = snap.players.some((p) => p.id !== snap.selfId && p.peerId && this.livePeers.has(p.peerId));
    return !hostLive && !otherLive;
  }

  // Delete the room's whole relay node. SDK write while the socket lives;
  // unload-proof REST DELETE otherwise (pagehide path).
  wipeRoom() {
    if (!this.code) return;
    try {
      const mod = this.mod;
      const db = this.db;
      if (mod && db) {
        mod.remove(mod.ref(db, `rooms/${this.code}`)).catch?.(() => {});
        return;
      }
    } catch {}
    try {
      fetch(`${FIREBASE_CONFIG.databaseURL}/rooms/${this.code}.json`, { method: 'DELETE', keepalive: true }).catch?.(() => {});
    } catch {}
  }

  // A join that no room answered (hello timeout): the code is abandoned —
  // clear its persistent residue (identity tombstones, stale session
  // checkpoint). Deliberately NOT peers/inbox: they self-clean via
  // onDisconnect, and a stalled-but-alive host must not lose in-flight mail.
  wipeResidue_() {
    if (this.mode !== 'join' || !this.code) return;
    this.store.remove('departed');
    this.store.remove('session');
  }

  // The page came back from the back/forward cache: its relay session died
  // with the freeze (socket closed, presence removed). Re-open immediately
  // instead of sitting silent until the 20 s liveness timeout notices.
  resync() {
    if (this.stopped || this.mode !== 'join' || !this.hostPeerId) return;
    this.scheduleRejoin_('Connection restored — resyncing…');
  }

  // HOST pagehide: flush the migration checkpoint for a running game. The
  // debounced SDK write usually holds a copy ≤1.5 s old; this adds the
  // final, current one through the unload-proof REST channel (PUT).
  checkpointHost() {
    if (this.mode !== 'host' || this.stopped || !this.core) return;
    try { this.core.checkpointNow(); } catch {}
    try {
      const snap = this.core.games?.sessionSnapshot?.();
      if (!snap) return;
      const body = JSON.stringify(snap);
      if (body.length > 60_000) return; // over the keepalive cap — the SDK checkpoint covers us
      fetch(`${FIREBASE_CONFIG.databaseURL}/rooms/${this.code}/session.json`, { method: 'PUT', body, keepalive: true }).catch?.(() => {});
    } catch {}
  }

  // ---------- setup ----------

  async open_({ code, name, clientId, asHost }) {
    this.hardClose_(); // silently drop any previous session
    this.mode = asHost ? 'host' : 'join';
    this.code = code;
    this.name = name;
    this.clientId = clientId;
    this.myPeerId = clientId;
    this.hostPeerId = null;
    this.livePeers = new Set();
    this.election = null;
    this.stopped = false;
    this.attempts = 0;
    this.lastSeen = Date.now();
    this.status_('connecting');
    logInfo(`transport v${TRANSPORT_VERSION} (relay)`);

    try {
      await this.openRelay_(code);
    } catch {
      this.fail_('Could not reach the relay network — check your connection and try again.');
      return;
    }
    if (asHost) {
      await this.startCore_({ name, clientId });
    } else {
      this.sendHelloRelay_();
      this.armLiveness_();
      this.armHelloTimeout_('No room answered that code. Double-check it — and make sure the host still has the room open.');
    }
  }

  // ---------- relay channel ----------

  async openRelay_(code) {
    const { mod, db } = await this.db_();
    this.mod = mod;
    this.db = db;
    this.peersRef_ = mod.ref(db, `rooms/${code}/peers`);
    this.inboxRef_ = mod.ref(db, `rooms/${code}/inbox/${this.myPeerId}`);
    this.inboxReady_ = false;

    // Membership: the first `value` event carries the CURRENT peer set.
    // Listeners are detached via the unsubscribe function onValue/onChildAdded
    // RETURN — mod.off() with that handle matches nothing (it compares against
    // the original callback), so the old teardown silently leaked every
    // session's listeners: duplicate deliveries and ghost callbacks.
    this.unsubscribers.push(mod.onValue(this.peersRef_, (snap) => this.onPeersSync_(snap)));
    this.unsubscribers.push(mod.onChildAdded(this.inboxRef_, (snap) => this.onInboxChild_(snap)));

    // Presence keeper: re-arm disconnect cleanup and re-publish our presence
    // entry on EVERY connect event. After a socket drop the server has already
    // executed the previous onDisconnect (the peer entry is gone), so a client
    // that only set presence once stayed invisible for the rest of the session
    // after any network blip — peers diffed us out, broadcasts skipped us, and
    // the joiner sat silent until liveness forced a full rejoin. The RTDB SDK
    // reconnects on its own; this is what makes that reconnect seamless.
    const connRef = mod.ref(db, '.info/connected');
    this.unsubscribers.push(mod.onValue(connRef, (snap) => {
      if (this.stopped) return;
      const up = snap.val() === true;
      // Surface socket blips instantly in the UI (chip goes amber and back)
      // instead of waiting for the 20 s liveness timeout to notice.
      if (this.mode === 'join' && this.hostPeerId && !this.election) {
        this.status_(up ? 'connected' : 'connecting');
      }
      if (up) this.keepPresence_().catch(() => {});
    }));

    // Treat the relay as ready once the socket is up; the first connect event
    // arms disconnect cleanup BEFORE our presence entry lands (a crash between
    // the two must not leave a ghost peer). Then clear any stale inbox
    // leftovers from an unclean previous session (events from that window are
    // gated off).
    await this.waitConnected_(mod, db);
    await this.keepPresence_();
    await mod.remove(this.inboxRef_);
    this.inboxReady_ = true;
  }

  // Re-arm onDisconnect cleanup, then publish presence. Runs on the first
  // connect and on every SDK auto-reconnect (network blip, sleep/wake).
  // Epoch-guarded: a teardown (leave, rejoin, fail) must not be followed by
  // lingering continuations — an in-flight keeper that landed after teardown
  // used to re-publish a GHOST presence entry and re-arm cleanup on a dead
  // session, so the room kept showing a player who had left.
  async keepPresence_() {
    const mod = this.mod;
    const epoch = this.epoch;
    if (!mod || !this.db || this.stopped || !this.code) return;
    await mod.onDisconnect(mod.ref(this.db, `rooms/${this.code}/peers/${this.myPeerId}`)).remove();
    if (epoch !== this.epoch) return;
    await mod.onDisconnect(this.inboxRef_).remove();
    if (epoch !== this.epoch) return;
    await mod.set(mod.ref(this.db, `rooms/${this.code}/peers/${this.myPeerId}`), { ts: Date.now() });
  }

  async db_() {
    if (this.dbFactory_) return this.dbFactory_();
    if (!dbPromise) {
      dbPromise = (async () => {
        const appMod = await import('./vendor/firebase-app-13.4.0.mjs');
        const dbMod = await import('./vendor/firebase-database-13.4.0.mjs');
        const app = appMod.initializeApp(FIREBASE_CONFIG);
        return { mod: dbMod, db: dbMod.getDatabase(app, FIREBASE_CONFIG.databaseURL) };
      })();
      dbPromise.catch(() => { dbPromise = null; }); // allow a retry after a failed load
    }
    return dbPromise;
  }

  // Resolve once the relay socket is up. The SDK raises .info/connected's
  // CURRENT value SYNCHRONOUSLY inside onValue() — on a same-page rejoin the
  // socket is already up, so the first event is `true` and fires BEFORE the
  // listener handle exists. Referencing the handle there (the old code did,
  // to detach itself) threw a TDZ ReferenceError, resolve() never ran, and
  // the whole open stalled on this await forever: "Connecting…" with no
  // hello, no timeout, no recovery. Detach asynchronously instead.
  waitConnected_(mod, db) {
    return new Promise((resolve, reject) => {
      const ref = mod.ref(db, '.info/connected');
      let unsub = null;
      const timer = setTimeout(() => {
        if (unsub) unsub();
        reject(new Error('relay connect timeout'));
      }, READY_TIMEOUT_MS + 4000);
      unsub = mod.onValue(ref, (snap) => {
        if (snap.val() !== true) return;
        clearTimeout(timer);
        queueMicrotask(() => { try { unsub?.(); } catch {} });
        resolve();
      });
    });
  }

  // Diff the current peer set against the previous one: disappearing peers
  // left; a departed host triggers the election.
  onPeersSync_(snap) {
    const val = snap.val() || {};
    const ids = new Set(Object.keys(val).filter((pid) => pid && pid !== this.myPeerId));
    for (const pid of [...this.livePeers]) {
      if (ids.has(pid)) continue;
      this.livePeers.delete(pid);
      if (this.mode === 'host') {
        this.core?.peerLeft(pid);
      } else if (pid === this.hostPeerId) {
        this.hostPeerId = null;
        this.beginElection_(pid);
      }
    }
    for (const pid of ids) {
      this.livePeers.add(pid);
      if (this.mode === 'host') {
        // A parked player's presence came back before the grace drop fired —
        // they never actually left (see HostCore.peerLeft). Cancel the drop.
        this.core?.peerBack?.(pid);
      }
      // The vanished host's presence came back — their relay connection
      // rebuilt (network blip, brief sleep, or a REFRESHING host tab whose
      // new page re-publishes presence while its old core is gone). Their
      // core may well still be alive; probing (probeHost_) lets it prove
      // that before we depose it. One probe is enough — see attemptElection_.
      if (this.election && pid === this.election.hostPeerId && !this.hostPeerId) {
        this.probeHost_();
      }
    }
  }

  onInboxChild_(snap) {
    const val = snap.val() ?? {};
    this.mod?.remove(snap.ref).catch?.(() => {}); // consume: never replayed
    if (!this.inboxReady_) return; // stale traffic from a previous session
    // Messages travel as JSON strings: Firebase RTDB drops empty arrays and
    // objects (they are indistinguishable from a missing key), which used to
    // corrupt every payload that legitimately carried one — an empty chat
    // history, a draw's empty winners list, an empty events buffer.
    let msg = val.msg;
    if (typeof msg === 'string') {
      try {
        msg = JSON.parse(msg);
      } catch {
        return; // undecodable — drop
      }
    }
    this.onData_(msg, val.from, val.to ?? null);
  }

  relaySend({ to, msg }) {
    try {
      const mod = this.mod;
      if (!mod) return;
      // JSON-stringify the message (see onInboxChild_ for why).
      const payload = { from: this.myPeerId, to: to ?? null, msg: JSON.stringify(msg) };
      if (to) {
        mod.push(mod.ref(this.db, `rooms/${this.code}/inbox/${to}`), payload).catch?.(() => {});
      } else {
        for (const pid of this.livePeers) {
          mod.push(mod.ref(this.db, `rooms/${this.code}/inbox/${pid}`), payload).catch?.(() => {});
        }
      }
    } catch {}
  }

  sendHelloRelay_(attempt = 0) {
    if (this.stopped || this.mode !== 'join' || this.hostPeerId) return;
    // Retry window sized to outlive a host hand-off (~3.2 s): a joiner
    // arriving mid-election would otherwise exhaust its hellos before the
    // new core exists to answer them.
    if (attempt > 15) return;
    this.relaySend({ msg: { t: 'hello', name: this.name, clientId: this.clientId } });
    this.timers.push(setTimeout(() => this.sendHelloRelay_(attempt + 1), 500));
  }

  relayPing_(peerId) {
    return new Promise((resolve, reject) => {
      const ts = Date.now() + ':' + Math.random().toString(36).slice(2, 6);
      const start = Date.now();
      const timer = setTimeout(() => {
        this.pendingPings.delete(ts);
        reject(new Error('ping timeout'));
      }, 3000);
      // The key must stay unique (a tick pings every peer in the same
      // millisecond) but is NOT a number — measure elapsed time from the
      // stored start, never by parsing the key.
      this.pendingPings.set(ts, { start, resolve });
      this.relaySend({ to: peerId, msg: { t: '__ping', ts } });
    });
  }

  // ---------- incoming data ----------

  onData_(data, from, to = null) {
    // Relay-level ping/pong (host RTT measurement over the channel).
    if (data && data.t === '__ping') {
      this.relaySend({ to: from, msg: { t: '__pong', ts: data.ts } });
      return;
    }
    if (data && data.t === '__pong') {
      const entry = this.pendingPings?.get(data.ts);
      if (entry) {
        this.pendingPings.delete(data.ts);
        entry.resolve(Date.now() - entry.start);
      }
      return;
    }
    if (this.mode === 'host') {
      this.core?.handleRemote(from, data);
      return;
    }
    if (!data || typeof data !== 'object') return;
    if (to && to !== this.myPeerId) return; // addressed to another joiner
    if (data.t === 'adopted') {
      // Hand-off: the sender is the new host. Only meaningful while we're
      // electing (a stray one from a random peer is ignored).
      if (this.election && this.livePeers.has(from)) {
        this.endElection_(from);
      }
      return;
    }
    if (data.t === 'welcome' && !this.hostPeerId) {
      // First `welcome` wins: its sender is the host for the rest of the
      // session; everything from other peers is ignored from now on. During
      // an election this is the departed host answering our probe — the
      // deposition is off.
      this.hostPeerId = from;
      this.attempts = 0;
      this.election = null;
      this.clearTimers_();
      this.status_('connected');
      this.armLiveness_();
    }
    if (from !== this.hostPeerId) return; // only host traffic reaches the app
    this.lastSeen = Date.now();
    this.onMessage(data);
  }

  // ---------- host core ----------

  async startCore_({ name, clientId, adopt = null }) {
    // Host code is heavy (game engine + word lists) — load it only when
    // actually hosting so joiners never download it.
    const { startHost } = await import('./host/host.js');
    // The core dispatches its own `welcome` synchronously during construction
    // — before the assignment below lands. Buffer those loopback messages
    // (and any sends the UI makes while handling them, e.g. asking for a
    // saved color back) until the core exists, then replay them in order;
    // dropping them silently swallowed the host's color restore.
    const buffered = [];
    this.core = await startHost({
      name,
      clientId,
      adopt,
      store: this.store,
      sendTo: (peerId, obj) => this.relaySend({ to: peerId, msg: obj }),
      onMessage: (obj) => {
        if (!this.core) {
          buffered.push(obj);
          return;
        }
        this.lastSeen = Date.now();
        // The loopback must not deliver live references: the session mutates
        // its stroke arrays after emitting, and an aliased mirror would see
        // "future" state (duplicated points, broken incremental draws).
        // Remote peers get serialized copies from the transport — match that.
        this.onMessage(structuredClone(obj));
      },
      pingPeer: (peerId) => this.relayPing_(peerId),
    });
    this.lastSeen = Date.now();
    for (const obj of buffered) this.onMessage(structuredClone(obj));
    this.timers.push(setInterval(() => this.core?.tick().catch(() => {}), PING_INTERVAL_MS));
    this.status_('connected');
  }

  // ---------- host hand-off (election + adoption) ----------

  beginElection_(hostPeerId) {
    this.clearTimers_();
    this.election = { failed: new Set(), hostPeerId: hostPeerId ?? null, timer: null, probes: 0 };
    this.status_('reconnecting');
    this.timers.push(setTimeout(() => this.attemptElection_(), 1200));
  }

  attemptElection_() {
    if (this.stopped || this.mode !== 'join' || !this.election || this.hostPeerId) return;
    // Relay presence cannot tell a dead host core from a rebuilt connection
    // (network blip, brief sleep): both drop the presence entry and may bring
    // it right back. If the host's address is present again, probe ONCE: a
    // live core answers immediately (its socket is up — that is why presence
    // returned), so silence means the core is dead — a REFRESHING host tab,
    // whose new page republishes presence but runs no core. Probing the old
    // three times used to stall every hand-off ~4.5 s extra. When the host's
    // address is simply gone (tab closed), skip probing and elect right away.
    if (this.election.hostPeerId && this.livePeers.has(this.election.hostPeerId) && this.election.probes < 1) {
      this.probeHost_();
      return;
    }
    const snap = this.shadow?.snapshot();
    if (!snap || !snap.oldHostId) {
      this.scheduleRejoin_('Lost the host. If the room is still open, rejoin with the code.');
      return;
    }
    const target = pickHost(snap.players, snap.selfId, snap.oldHostId, this.livePeers, this.election.failed);
    if (!target) {
      this.scheduleRejoin_('Lost the host. If the room is still open, rejoin with the code.');
      return;
    }
    if (target.id === snap.selfId) {
      // We're the successor. Small guard window: if someone adopted anyway
      // (divergent shadows), stand down instead of splitting the room.
      this.election.timer = setTimeout(() => {
        if (this.hostPeerId || this.stopped || this.mode !== 'join') return;
        this.adopt_(snap);
      }, 500);
      this.timers.push(this.election.timer);
      return;
    }
    // Someone else should adopt — give them their window, then re-elect
    // without them (their departure will usually trigger this sooner).
    this.election.timer = setTimeout(() => {
      if (this.hostPeerId || this.stopped || this.mode !== 'join' || !this.election) return;
      this.election.failed.add(target.id);
      this.attemptElection_();
    }, 6000);
    this.timers.push(this.election.timer);
  }

  endElection_(newHostPeerId) {
    this.clearTimers_();
    this.election = null;
    this.attempts = 0;
    this.hostPeerId = newHostPeerId;
    this.status_('connected');
    if (this.mode === 'join') this.armLiveness_();
  }

  // Ask the departed host's address whether their core is still alive (see
  // attemptElection_). A live core re-attaches us in place: its welcome sets
  // hostPeerId and dissolves the election. Bounded — a dead core must not
  // block recovery, so after three silent probes the election proceeds.
  probeHost_() {
    if (this.stopped || this.mode !== 'join' || !this.election || this.hostPeerId) return;
    this.clearTimers_(); // one probe timer at a time (replaces any pending attemptElection_)
    this.election.probes++;
    this.relaySend({ msg: { t: 'hello', name: this.name, clientId: this.clientId } });
    this.election.timer = setTimeout(() => {
      if (!this.election || this.hostPeerId || this.stopped || this.mode !== 'join') return;
      this.attemptElection_();
    }, 1500);
    this.timers.push(this.election.timer);
  }

  // Promote our shadow snapshot to a real host core in the same room.
  async adopt_(snap) {
    if (this.stopped || this.mode !== 'join') return;
    // The departed host's transport address (their relay presence key). The
    // shadow can't carry it — the host's own roster entry has peerId null —
    // but the new core needs it to park the old host's identity so a
    // REFRESHING host reattaches with the same player id, color and wins.
    const oldHostPeerId = this.election?.hostPeerId ?? null;
    this.election = null;
    // Announce first (single ordered channel): everyone switches their host
    // to us before the new core's state broadcasts arrive.
    this.relaySend({ msg: { t: 'adopted' } });
    this.mode = 'host';
    try {
      // The relay carries what the old host's memory would have lost:
      // identity tombstones and, when a game was running, its migration
      // checkpoint. Both are best-effort reads — absent nodes degrade to
      // exactly the pre-persistence behavior.
      const [departed, session] = await Promise.all([
        this.store.get('departed').catch(() => ({})),
        this.store.get('session').catch(() => null),
      ]);
      await this.startCore_({ name: this.name, clientId: this.clientId, adopt: { ...snap, oldHostPeerId, departed: departed ?? {}, session } });
    } catch (err) {
      this.fail_('Could not take over the room: ' + (err?.message || 'unknown error'));
    }
  }

  // ---------- join-mode resilience ----------

  checkLiveness_() {
    if (this.stopped || this.mode !== 'join' || !this.hostPeerId || this.election) return;
    if (Date.now() - this.lastSeen <= LIVENESS_TIMEOUT_MS) return;
    this.hostPeerId = null;
    this.scheduleRejoin_('Connection stalled — reconnecting…');
  }

  scheduleRejoin_(failMessage) {
    if (this.stopped) return;
    this.election = null;
    this.attempts++;
    if (this.attempts > MAX_REJOIN_ATTEMPTS) {
      this.fail_(failMessage);
      return;
    }
    const delay = Math.min(15000, 1000 * 2 ** (this.attempts - 1));
    this.status_('reconnecting', delay);
    this.clearTimers_();
    this.timers.push(setTimeout(() => {
      if (!this.stopped) this.rejoin_(failMessage);
    }, delay));
  }

  async rejoin_(failMessage) {
    if (this.stopped || this.mode !== 'join') return;
    this.teardownAll_();
    try {
      await this.openRelay_(this.code);
    } catch {
      this.fail_(failMessage);
      return;
    }
    this.lastSeen = Date.now();
    this.sendHelloRelay_();
    this.armLiveness_();
    this.armHelloTimeout_(failMessage);
  }

  armHelloTimeout_(failMessage) {
    this.timers.push(setTimeout(() => {
      if (!this.stopped && !this.hostPeerId) {
        // No room ever answered: the code is abandoned — clear residue.
        this.wipeResidue_();
        this.fail_(failMessage);
      }
    }, HELLO_TIMEOUT_MS));
  }

  armLiveness_() {
    if (this.mode !== 'join') return;
    this.timers.push(setInterval(() => this.checkLiveness_(), 5000));
  }

  // ---------- teardown & status ----------

  fail_(message) {
    this.stopped = true;
    this.clearTimers_();
    this.teardownAll_();
    this.status_('failed', 0, message);
  }

  hardClose_() {
    this.stopped = true;
    this.clearTimers_();
    this.teardownAll_();
  }

  clearTimers_() {
    for (const t of this.timers) {
      clearInterval(t);
      clearTimeout(t);
    }
    this.timers = [];
  }

  teardownAll_() {
    this.epoch++; // abort any in-flight keepPresence_ (see its epoch guard)
    for (const fn of this.unsubscribers) {
      try { fn(); } catch {}
    }
    this.unsubscribers = [];
    this.inboxReady_ = false;
    const mod = this.mod;
    if (mod && this.db && this.code) {
      const peerRef = mod.ref(this.db, `rooms/${this.code}/peers/${this.myPeerId}`);
      try { mod.onDisconnect(peerRef).cancel?.().catch?.(() => {}); } catch {}
      try { mod.onDisconnect(this.inboxRef_)?.cancel?.().catch?.(() => {}); } catch {}
      try { mod.remove(peerRef).catch?.(() => {}); } catch {}
      try { mod.remove(this.inboxRef_).catch?.(() => {}); } catch {}
    }
    this.peersRef_ = null;
    this.inboxRef_ = null;
    this.mod = null;
    this.db = null;
    this.core = null;
  }

  status_(state, delay, message) {
    this.onStatus(state, delay, message);
  }
}
