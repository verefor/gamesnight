// GameManager: routes players between the game-selection lobby and an active
// game session. Owns the vote flow and delivers per-player game views (each
// player gets their own personalized `game` message — games must not
// broadcast secrets globally).
//
// Messages go out through each player's `send(obj)` closure (relay transport,
// or loopback for the host itself).
import { GAMES, gameMetas } from './games/registry.js';

// Session checkpoints are debounced — a fast-paced game (strokes, claims)
// would otherwise write to the relay on every action.
const CHECKPOINT_DEBOUNCE_MS = 1500;

// Session contract (see games/hangman.js for the reference implementation):
//   create(ctx) -> { start(), action(player, msg), view(playerId),
//                    playerJoined(player), playerLeft(id),
//                    cursor?(id, x, y) — optional pointer stream (dodgeball) }
//   ctx = {
//     players(): current roster snapshot [{ id, name, color }],
//     sendTo(id, obj): direct message to one player,
//     broadcast(obj): room-wide message,
//     sendViews(): send every player their personalized `game` view,
//     end(): natural end — final views already sent by the session,
//     abort(text): cancel the round (system text + gameOver.aborted).
//   }

export class GameManager {
  constructor({ room }) {
    this.room = room;
    this.phase = 'lobby'; // lobby | game | ended
    this.votes = new Map(); // playerId -> gameId (lobby)
    this.endVotes = new Map(); // playerId -> 'again' | 'different' (results screen)
    this.quitVotes = new Map(); // playerId -> true (in-game quit vote)
    // Votes of players who dropped while the phase was live, keyed by the
    // player's persistent client id (falls back to the name for clients that
    // don't send one). The room reattaches a returning client to its old
    // player id, so the parked vote is handed back on rejoin. Cleared on
    // every phase change.
    this.leftVotes = new Map(); // clientId -> gameId
    this.leftEndVotes = new Map(); // clientId -> 'again' | 'different'
    this.session = null;
    this.lastGameId = null; // game that just finished (for rematch votes)
    // Settings from the last round of each game, so "play again" keeps the
    // table configured the way it was. Keyed by game id; lives as long as the
    // room does.
    this.lastSettings = new Map();
    // The host's player id — the departure flush removes them from the
    // session before the migration snapshot is taken.
    this.hostPlayerId = null;
  }

  lobbyMsg() {
    return { t: 'lobby', games: gameMetas(), votes: Object.fromEntries(this.votes) };
  }

  broadcastLobby() {
    this.room.broadcast(this.lobbyMsg());
  }

  // Called right after a player was added to the room (post-welcome).
  onPlayerJoined(player) {
    const key = player.clientId || player.name;
    if (this.phase === 'lobby') {
      const prior = this.leftVotes.get(key);
      if (prior !== undefined && GAMES.has(prior)) {
        // Returning player: hand their vote back and show it to everyone.
        this.leftVotes.delete(key);
        this.votes.set(player.id, prior);
        this.broadcastLobby(); // includes the rejoiner
      } else {
        player.send(this.lobbyMsg());
      }
      this.maybeStart();
    } else if (this.phase === 'ended') {
      const prior = this.leftEndVotes.get(key);
      if (prior !== undefined) {
        this.leftEndVotes.delete(key);
        this.endVotes.set(player.id, prior);
        this.broadcastEnded(); // includes the rejoiner
      } else {
        player.send(this.endedMsg());
      }
      this.maybeResolveEnd();
    } else if (this.session) {
      this.session.playerJoined(player);
      this.sendViews();
      player.send(this.quitVotesMsg()); // reconnects see the live quit vote
    }
  }

  // A player helloed again from their own transport address without ever
  // being dropped (relay blip, quick reconnect): same player object — id,
  // color and votes all intact — so just re-deliver the current phase state.
  // Mirrors the rejoin branches of onPlayerJoined.
  refreshPlayer(player) {
    if (this.phase === 'lobby') {
      player.send(this.lobbyMsg());
      this.maybeStart();
    } else if (this.phase === 'ended') {
      player.send(this.endedMsg());
      this.maybeResolveEnd();
    } else if (this.session) {
      player.send({ t: 'game', state: this.session.view(player.id) });
      player.send(this.quitVotesMsg());
    }
  }

  // Called after the player was removed from the room.
  onPlayerLeft(player) {
    const key = player.clientId || player.name;
    if (this.phase === 'lobby') {
      if (this.votes.has(player.id)) {
        // Park the vote so the player gets it back when they rejoin.
        this.leftVotes.set(key, this.votes.get(player.id));
        this.votes.delete(player.id);
        this.broadcastLobby();
        this.maybeStart(); // remaining players may now all have voted
      }
    } else if (this.phase === 'ended') {
      if (this.endVotes.has(player.id)) {
        this.leftEndVotes.set(key, this.endVotes.get(player.id));
        this.endVotes.delete(player.id);
      }
      this.broadcastEnded();
      this.maybeResolveEnd();
    } else if (this.session) {
      this.session.playerLeft(player.id);
      if (this.quitVotes.has(player.id)) {
        this.quitVotes.delete(player.id);
        this.broadcastQuitVotes();
        this.maybeResolveQuit(); // the leaver's vote no longer blocks unanimity
      }
      if (this.phase === 'game' && this.session) this.sendViews();
    }
  }

  vote(player, gameId) {
    if (this.phase !== 'lobby') return;
    if (typeof gameId !== 'string' || !GAMES.has(gameId)) return;
    // Clicking the same game again takes the vote back.
    if (this.votes.get(player.id) === gameId) this.votes.delete(player.id);
    else this.votes.set(player.id, gameId);
    this.broadcastLobby();
    this.maybeStart();
  }

  maybeStart() {
    if (this.phase !== 'lobby') return;
    if (this.room.count === 0 || this.votes.size < this.room.count) return;
    const tally = new Map();
    for (const g of this.votes.values()) tally.set(g, (tally.get(g) || 0) + 1);
    const sorted = [...tally.entries()].sort((a, b) => b[1] - a[1]);
    const top = sorted.filter(([, n]) => n === sorted[0][1]).map(([id]) => id);
    const winner = top[Math.floor(Math.random() * top.length)];
    const { meta } = GAMES.get(winner);
    if (this.room.count < meta.minPlayers || this.room.count > meta.maxPlayers) return;
    this.start(winner);
  }

  start(gameId, restore = null) {
    const mod = GAMES.get(gameId);
    this.phase = 'game';
    this.votes.clear();
    this.endVotes.clear();
    this.quitVotes.clear();
    this.leftVotes.clear();
    this.leftEndVotes.clear();
    this.lastGameId = gameId;
    this.room.broadcast({ t: 'system', text: restore ? `${mod.meta.name} — continuing!` : `${mod.meta.name} — starting!` });
    this.room.broadcast({ t: 'gameStart', game: gameId, name: mod.meta.name });
    this.session = mod.create({
      players: () => [...this.room.players.values()].map((p) => ({ id: p.id, name: p.name, color: p.color })),
      sendTo: (id, obj) => {
        const p = this.room.players.get(id);
        if (p) p.send(obj);
      },
      broadcast: (obj) => this.room.broadcast(obj),
      sendViews: () => this.sendViews(),
      end: () => this.endGame(),
      abort: (text) => this.abortGame(text),
      // Host hand-off migration: the snapshot captured by the outgoing host.
      // Games wire it up in create() (see session-snapshot.js); games without
      // snapshot support ignore it and behave exactly as before.
      restore: restore ?? null,
    });
    if (restore) {
      // State (settings included) came from the snapshot — just bring back
      // the in-flight quit vote and re-arm the session's timers.
      this.quitVotes = new Map(restore.quitVotes ?? []);
      try {
        this.session.resume?.();
      } catch (err) {
        // A game whose resume() fails still migrates — timers stay disarmed
        // and the session continues without them (turn timers re-arm on the
        // next state change; rounds without timers are unaffected).
        console.error('[gamesnight] session resume failed after migration:', err);
      }
    } else {
      // Rematch (or a re-vote for the same game): restore the settings the
      // table used last time. Replayed through the session's own setSettings
      // action so each game's clampSettings validates the saved values —
      // stale or unknown keys are simply dropped.
      const saved = this.lastSettings.get(gameId);
      if (saved) this.session.action({ id: 'system', name: 'System' }, { action: 'setSettings', settings: saved });
      // start() delivers the initial per-player views itself.
      this.session.start();
    }
    this.scheduleCheckpoint();
    this.broadcastQuitVotes(); // clients show the quit button with zero votes
  }

  // In-game quit vote: when EVERY player currently in the room has voted,
  // the round ends and the whole room returns to the lobby (same unanimous
  // rule as the lobby's game vote). Clicking again takes the vote back. Lives
  // on the manager (not the session) so every game gets it for free.
  voteQuit(player) {
    if (this.phase !== 'game' || !this.session) return;
    if (this.quitVotes.has(player.id)) this.quitVotes.delete(player.id);
    else this.quitVotes.set(player.id, true);
    this.broadcastQuitVotes();
    this.maybeResolveQuit();
  }

  quitVotesMsg() {
    return { t: 'quitVotes', votes: Object.fromEntries(this.quitVotes) };
  }

  broadcastQuitVotes() {
    this.room.broadcast(this.quitVotesMsg());
  }

  maybeResolveQuit() {
    if (this.phase !== 'game' || !this.session) return;
    if (this.room.count > 0 && this.quitVotes.size >= this.room.count) {
      this.abortGame('Quit vote passed — back to the lobby.');
    }
  }

  // Pointer stream from the host's cursor relay, forwarded to cursor-driven
  // sessions (dodgeball). Never triggers a view resend — those games push
  // views from their own tick.
  onCursor(id, x, y) {
    if (this.phase === 'game' && this.session?.cursor) this.session.cursor(id, x, y);
  }

  // Game-specific message from a player, forwarded to the active session.
  // Sessions return false when the action was invalid/ignored — no view resend.
  action(player, msg) {
    if (this.phase !== 'game' || !this.session) return;
    if (typeof msg.action !== 'string' || msg.action.length > 24) return;
    if (this.session.action(player, msg) === false) return;
    if (this.phase === 'game' && this.session) this.sendViews();
  }

  sendViews() {
    if (!this.session) return;
    for (const p of this.room.players.values()) {
      p.send({ t: 'game', state: this.session.view(p.id) });
    }
    this.scheduleCheckpoint();
  }

  // ---------- host hand-off checkpoints ----------

  // The live session's migration snapshot, or null when the phase is not a
  // restorable running game (no session, or a game without snapshot support).
  sessionSnapshot() {
    if (this.phase !== 'game' || !this.session || !this.session.snapshot) return null;
    try {
      const state = this.session.snapshot();
      if (!state || typeof state !== 'object') return null;
      return { v: 1, ts: Date.now(), game: this.lastGameId, state, quitVotes: [...this.quitVotes] };
    } catch {
      return null; // a game whose state refuses to serialize just doesn't migrate
    }
  }

  // Called after every state change (sendViews) — the actual write is
  // debounced so a fast game doesn't hammer the relay.
  scheduleCheckpoint() {
    if (this.phase !== 'game' || !this.session?.snapshot) return;
    clearTimeout(this.ckptTimer);
    this.ckptTimer = setTimeout(() => this.checkpointNow(), CHECKPOINT_DEBOUNCE_MS);
    this.ckptTimer.unref?.();
  }

  checkpointNow(hostGone = false) {
    clearTimeout(this.ckptTimer);
    this.ckptTimer = null;
    if (this.phase !== 'game' || !this.session) return;
    if (hostGone && this.hostPlayerId != null) {
      // Departure flush: the outgoing host leaves the SESSION before the
      // snapshot lands, so the adopter receives post-departure state and
      // must not apply the departure twice. A game that cannot survive its
      // host leaving (e.g. the hangman word master) aborts here — the
      // snapshot then comes back null and the hand-off degrades to the
      // lobby, exactly like the pre-migration behavior.
      try { this.session.playerLeft?.(this.hostPlayerId); } catch {}
      if (this.phase !== 'game' || !this.session) return;
    }
    const snap = this.sessionSnapshot();
    if (snap) {
      snap.hostGone = hostGone;
      this.onCheckpoint?.(snap);
    }
  }

  cancelCheckpoint() {
    clearTimeout(this.ckptTimer);
    this.ckptTimer = null;
    this.onSessionEnd?.();
  }

  // Snapshot the live session's settings so a rematch of the same game can
  // restore them (see start()). Games without settings have none to save.
  saveSettings() {
    const s = this.session?.settings;
    if (s && typeof s === 'object' && this.lastGameId) this.lastSettings.set(this.lastGameId, { ...s });
  }

  // Natural end: the session already sent its final per-player views. The room
  // now sits on the results screen while players vote on what's next.
  endGame() {
    if (this.phase !== 'game') return;
    this.saveSettings();
    this.cancelCheckpoint(); // the round is over — its migration snapshot must not linger
    // Sessions expose their winners as `winners` or `result.winners` (array of
    // player ids) — see the games in host/games/. Count each id as a win and
    // broadcast the updated players so rosters pick up the new totals.
    const winners = this.session?.winners ?? this.session?.result?.winners ?? [];
    const updated = this.room.addWins(winners);
    this.session = null;
    this.phase = 'ended';
    this.endVotes.clear();
    this.quitVotes.clear();
    this.leftEndVotes.clear();
    this.room.broadcast({ t: 'gameOver', aborted: false });
    this.broadcastEnded();
    for (const p of updated) this.room.broadcast({ t: 'update', player: this.room.publicPlayer(p) });
  }

  endedMsg() {
    return { t: 'ended', game: this.lastGameId, votes: Object.fromEntries(this.endVotes) };
  }

  broadcastEnded() {
    this.room.broadcast(this.endedMsg());
  }

  // Results-screen vote: 'again' = rematch, 'different' = back to the menu.
  // Clicking the same option again takes the vote back.
  voteEnd(player, choice) {
    if (this.phase !== 'ended') return;
    if (choice !== 'again' && choice !== 'different') return;
    if (this.endVotes.get(player.id) === choice) this.endVotes.delete(player.id);
    else this.endVotes.set(player.id, choice);
    this.broadcastEnded();
    this.maybeResolveEnd();
  }

  maybeResolveEnd() {
    if (this.phase !== 'ended') return;
    if (this.room.count === 0 || this.endVotes.size < this.room.count) return;
    let again = 0;
    let different = 0;
    for (const v of this.endVotes.values()) (v === 'again' ? again++ : different++);
    const meta = GAMES.get(this.lastGameId)?.meta;
    const canRematch = meta && this.room.count >= meta.minPlayers && this.room.count <= meta.maxPlayers;
    if (again > different && canRematch) this.start(this.lastGameId);
    else this.toLobby(); // majority wants a change, tie, or rematch not possible
  }

  toLobby() {
    this.phase = 'lobby';
    this.endVotes.clear();
    this.quitVotes.clear();
    this.leftVotes.clear();
    this.leftEndVotes.clear();
    this.lastGameId = null;
    this.room.broadcast({ t: 'gameOver', aborted: true });
    this.broadcastLobby();
  }

  // Round cancelled (e.g. word master left): no final views were sent.
  abortGame(text) {
    if (this.phase !== 'game') return;
    this.saveSettings(); // the table config survives aborts too
    this.cancelCheckpoint();
    this.session = null;
    this.phase = 'lobby';
    this.votes.clear();
    this.endVotes.clear();
    this.quitVotes.clear();
    this.leftVotes.clear();
    this.leftEndVotes.clear();
    if (text) this.room.broadcast({ t: 'system', text });
    this.room.broadcast({ t: 'gameOver', aborted: true });
    this.broadcastLobby();
  }
}
