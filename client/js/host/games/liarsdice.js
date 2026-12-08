// Liar's Dice: the classic bluffing game. Everyone rolls five dice and keeps
// them hidden; on your turn you either raise the bid — a quantity of a face
// across ALL dice at the table, where ones are wild — or call "Liar!" on the
// current bid. The dice are revealed: if the bid was at least met, the
// challenger loses a die; otherwise the bidder does. Whoever loses a die
// starts the next round with everything rerolled. A player with no dice is
// out; the last player with dice wins.
//
// On launch there is a settings page (phase 'settings') where any player can
// configure the table — dice per player, whether ones are wild and the turn
// timer. When everyone is ready the first round rolls.
//
// Privacy: dice are private. A player's view contains their own dice only;
// everyone else appears as a die count. Dice only become public at a
// challenge reveal, which is the point of the game.
//
// Bidding rules: a raise must increase the quantity (any face), or keep the
// quantity and raise the face. A ones bid counts ones only and can only be
// raised by a higher quantity of ones.
//
// Play flow: settings → play (bids and challenges) → reveal (dice public,
// short intermission) → play … → over. The game ends once one player or
// fewer still holds dice.
//
// Tests can inject a fixed rng via `create(ctx)` with `ctx.rng` (drives every
// die: face = 1 + floor(rng() * 6)) and shorten the reveal with
// `ctx.revealMs`.

import { clampInt, GameTimer, ReadyGate, computeStandings } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'liarsdice',
  name: "Liar's Dice",
  desc: 'Bluff with hidden dice — raise the bid or call Liar! Loser of the challenge loses a die; last dice standing wins.',
  category: 'card',
  minPlayers: 2,
  maxPlayers: 8,
};

export const DEFAULT_SETTINGS = {
  diceCount: 5, // dice every player starts with (and late joiners would get)
  onesWild: false, // 1s count toward every face except a ones bid (off by default)
  turnSeconds: 30, // per-turn timer; 0 = off
};

// Validate a partial settings patch (never trust the client); only sane
// fields come back.
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.diceCount !== undefined) out.diceCount = clampInt(patch.diceCount, 1, 5, prev.diceCount);
  if (patch.onesWild !== undefined) out.onesWild = Boolean(patch.onesWild);
  if (patch.turnSeconds !== undefined) out.turnSeconds = clampInt(patch.turnSeconds, 0, 300, prev.turnSeconds);
  return out;
}

export const FACE_NAMES = { 1: 'ones', 2: 'twos', 3: 'threes', 4: 'fours', 5: 'fives', 6: 'sixes' };

// Is `qty × face` a legal raise over `prev` (null = opening bid)?
export function canRaise(qty, face, prev) {
  if (!Number.isInteger(qty) || !Number.isInteger(face) || qty < 1 || face < 1 || face > 6) return false;
  if (!prev) return true;
  if (prev.face === 1) return face === 1 && qty > prev.qty; // ones only go up in ones
  return qty > prev.qty || (qty === prev.qty && face > prev.face);
}

export function create(ctx) {
  const session = new LiarsDice(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class LiarsDice {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | play | reveal | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.revealMs = Number.isFinite(ctx.revealMs) ? ctx.revealMs : 5000;
    this.order = []; // seating order (player ids at game start)
    this.done = new Set(); // players who left mid-game
    this.counts = new Map(); // playerId -> dice left in hand
    this.dice = new Map(); // playerId -> current roll [faces]
    this.names = new Map(); // id -> last known name (for log lines)
    this.turnIdx = -1; // index into order of the player deciding
    this.turn = null; // player id whose turn it is (drives roster badge)
    this.bid = null; // { qty, face, by } — the live bid, null until opened
    this.reveal = null; // challenge reveal payload (public during 'reveal')
    this.loser = null; // who starts the next round (loser of the challenge)
    this.log = []; // recent public events, oldest first
    this.timer = new GameTimer();
    this.revealTimer = new GameTimer();
    this.standings = null;
    this.winners = [];
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'bid': return this.actionBid(player, msg);
      case 'challenge': return this.actionChallenge(player);
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    Object.assign(this.settings, clampSettings(patch, this.settings));
    return true; // manager re-sends views to everyone
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.readyGate.toggle(player.id);
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startGame();
    return true;
  }

  // ---------- game start & rounds ----------

  startGame() {
    const roster = this.ctx.players();
    this.order = roster.map((p) => p.id);
    this.done = new Set();
    this.outAnnounced = new Set(); // eliminations already logged
    this.counts = new Map();
    this.dice = new Map();
    this.reveal = null;
    this.loser = null;
    this.log = [];
    for (const p of roster) {
      this.names.set(p.id, p.name);
      this.counts.set(p.id, this.settings.diceCount);
    }
    this.startRound(this.order[0]);
  }

  // Reroll everyone's dice, clear the bid and seat `starterId` (or the next
  // active player when they can no longer play).
  startRound(starterId) {
    for (const id of this.activeIds()) this.roll(id);
    this.bid = null;
    this.reveal = null;
    this.phase = 'play';
    const total = this.totalDice();
    this.addLog(`All ${total} dice rerolled — ${this.name(starterId)} to bid.`);
    this.seatTurn(this.order.indexOf(starterId));
  }

  roll(id) {
    const dice = [];
    for (let i = 0; i < (this.counts.get(id) ?? 0); i++) dice.push(1 + Math.floor(this.rng() * 6));
    this.dice.set(id, dice);
  }

  // ---------- turn seating ----------

  seatTurn(idx) {
    const n = this.order.length;
    let i = ((idx % n) + n) % n;
    for (let s = 0; s < n; s++) {
      const id = this.order[i];
      if (!this.done.has(id) && (this.counts.get(id) ?? 0) > 0) {
        this.turnIdx = i;
        this.turn = id;
        this.armTimer();
        return;
      }
      i = (i + 1) % n;
    }
    // Nobody can play — the game is over (handled by the caller, but never
    // leave a phantom turn behind).
    this.turn = null;
    this.turnIdx = -1;
  }

  armTimer() {
    const id = this.turn;
    this.timer.arm(
      this.decisionMs(),
      () => this.phase === 'play' && this.turn === id,
      () => this.turnExpired(),
    );
  }

  decisionMs() {
    const t = this.settings.turnSeconds;
    return t > 0 ? t * 1000 : 0;
  }

  // ---------- table state helpers ----------

  // Players still in the game: never left and holding at least one die.
  activeIds() {
    return this.order.filter((id) => !this.done.has(id) && (this.counts.get(id) ?? 0) > 0);
  }

  totalDice() {
    return this.activeIds().reduce((sum, id) => sum + (this.counts.get(id) ?? 0), 0);
  }

  // How many dice actually show `face` across all live dice. Ones are wild:
  // they count toward every face except a bid ON ones.
  actualCount(face) {
    let n = 0;
    for (const id of this.activeIds()) {
      for (const d of this.dice.get(id) ?? []) {
        if (d === face || (this.settings.onesWild && face !== 1 && d === 1)) n++;
      }
    }
    return n;
  }

  // ---------- actions: bid / challenge ----------

  actionBid(player, msg) {
    if (this.phase !== 'play' || this.turn !== player.id) return false;
    const qty = Math.round(Number(msg.qty));
    const face = Math.round(Number(msg.face));
    if (!canRaise(qty, face, this.bid)) return false;
    if (qty > this.totalDice()) return false; // can't bid more dice than exist
    this.bid = { qty, face, by: player.id };
    this.addLog(`${this.name(player.id)} bids ${qty} × ${FACE_NAMES[face]}.`);
    this.seatTurn(this.turnIdx + 1);
    return true;
  }

  actionChallenge(player) {
    if (this.phase !== 'play' || this.turn !== player.id || !this.bid) return false;
    if (this.bid.by === player.id) return false; // you can't challenge yourself
    this.resolveChallenge(player.id);
    return true;
  }

  // Reveal every live die and settle the challenge: the bid stands if the
  // table actually holds at least `qty` of the face — the challenger loses a
  // die; otherwise the bidder does. The loser starts the next round.
  resolveChallenge(challengerId) {
    const { qty, face, by } = this.bid;
    const actual = this.actualCount(face);
    const truthful = actual >= qty;
    const loserId = truthful ? challengerId : by;
    const winnerId = truthful ? by : challengerId;
    // Snapshot the counted dice BEFORE the loser's die goes away — the reveal
    // must show exactly the dice the verdict was computed over, even when the
    // loser drops to zero and would otherwise fall out of activeIds().
    const dice = this.activeIds().map((id) => ({ id, dice: [...(this.dice.get(id) ?? [])] }));
    this.counts.set(loserId, Math.max(0, (this.counts.get(loserId) ?? 0) - 1));
    this.addLog(
      `${this.name(challengerId)} calls Liar on ${qty} × ${FACE_NAMES[face]} — ` +
      `${actual} on the table${this.settings.onesWild && face !== 1 ? ' (ones wild)' : ''}. ` +
      `${truthful ? 'The bid was good!' : 'The bid was a bluff!'} ` +
      `${this.name(loserId)} loses a die.`,
    );
    this.reveal = {
      bid: { qty, face, by },
      actual,
      truthful,
      loser: loserId,
      winner: winnerId,
      dice,
      until: Date.now() + this.revealMs,
    };
    this.loser = loserId;
    this.phase = 'reveal';
    this.turn = null;
    this.timer.clear();
    this.revealTimer.arm(this.revealMs, () => this.phase === 'reveal', () => this.afterReveal());
  }

  afterReveal() {
    if (this.roomEmpty()) return;
    // Anyone who just ran out of dice is out. (activeIds() excludes zero-dice
    // players, so iterate the seating order; leavers were announced by
    // playerLeft and are already `done`. Zero-dice players stay in `order`,
    // so track announced ids — exactly one log line per elimination.)
    for (const id of this.order) {
      if (this.done.has(id) || this.outAnnounced.has(id)) continue;
      if ((this.counts.get(id) ?? 0) <= 0) {
        this.outAnnounced.add(id);
        this.addLog(`${this.name(id)} is out of dice.`);
      }
    }
    const active = this.activeIds();
    if (active.length <= 1) return this.endGame(active);
    // The challenge loser opens the next round; if they are gone, play passes
    // to the next player still holding dice.
    this.startRound(this.loser ?? active[0]);
    this.ctx.sendViews();
  }

  // ---------- AFK auto-play ----------

  // Timer expiry plays for the AFK player: challenge the live bid (the safe
  // default — a bluff costs the bidder, a good bid costs the caller one die),
  // or open with the minimum bid of a random face.
  turnExpired() {
    if (this.roomEmpty() || this.phase !== 'play') return;
    const id = this.turn;
    if (id === null || !this.order.includes(id) || this.done.has(id)) return;
    if (this.bid) {
      this.resolveChallenge(id);
    } else {
      this.actionBid({ id }, { qty: 1, face: 1 + Math.floor(this.rng() * 6) });
    }
    this.ctx.sendViews();
  }

  roomEmpty() {
    return this.ctx.players().length === 0;
  }

  // ---------- end ----------

  endGame(active = this.activeIds()) {
    if (this.phase === 'over') return;
    this.timer.clear();
    this.revealTimer.clear();
    this.reveal = null;
    this.turn = null;
    // Standings by dice left; leavers hold nothing. Winners = everyone at the
    // top count, unless that count is 0 (everyone bust — nobody wins).
    const { entries, winners } = computeStandings(
      this.ctx.players(),
      (id) => (this.done.has(id) ? 0 : (this.counts.get(id) ?? 0)),
    );
    this.standings = entries;
    this.winners = active.length === 1 ? [active[0]] : winners;
    this.phase = 'over';
    this.ctx.sendViews(); // final views first…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    // Mid-game joiners spectate; the next game seats them from the start.
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort("Liar's Dice cancelled — everyone left.");
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) {
        this.startGame();
        this.ctx.sendViews();
      }
      return;
    }
    // Their dice leave the table with them.
    this.done.add(id);
    this.counts.set(id, 0);
    this.dice.set(id, []);
    this.addLog(`${this.name(id)} left the game.`);
    if (this.phase === 'reveal') {
      if (this.loser === id) this.loser = null; // the next active player opens
      this.ctx.sendViews();
      return;
    }
    if (this.turn === id) {
      this.timer.clear();
      this.seatTurn(this.turnIdx + 1);
    }
    const active = this.activeIds();
    if (active.length <= 1 && this.phase === 'play') return this.endGame(active);
    this.ctx.sendViews();
  }

  // ---------- views ----------

  // Per-player view. Dice are private: only the recipient's own dice are
  // sent — everyone else appears as a die count. At a challenge reveal every
  // live die is public (that's the point).
  // Re-arm the timers a migration froze (turn decision, reveal pause).
  resume() {
    if (this.phase === 'play' && this.timer.deadline) {
      const id = this.turn;
      this.timer.rearm(() => this.phase === 'play' && this.turn === id, () => this.turnExpired());
    }
    if (this.phase === 'reveal' && this.revealTimer.deadline) {
      this.revealTimer.rearm(() => this.phase === 'reveal', () => this.afterReveal());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
      turn: this.phase === 'play' ? this.turn : null,
      bid: this.bid ? { ...this.bid } : null,
      diceTotal: this.totalDice(),
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    if (this.phase === 'over') {
      return { ...base, standings: this.standings, winners: this.winners };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const inGame = new Set(this.order);
    return {
      ...base,
      myDice: this.done.has(id) ? [] : [...(this.dice.get(id) ?? [])],
      reveal: this.phase === 'reveal' ? this.reveal : null,
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        dice: this.counts.get(pid) ?? 0,
        out: this.done.has(pid) || (this.counts.get(pid) ?? 0) <= 0,
      })),
      log: this.log.slice(-10),
      spectators: rosterIds.filter((pid) => !inGame.has(pid)).map((pid) => ({ id: pid })),
      deadline: this.timer.deadline || undefined,
    };
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }
}
