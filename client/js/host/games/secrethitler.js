// Secret Hitler: social deduction for 5–10 players. Liberals hold a majority
// but know nothing; Fascists know Hitler (and each other at 5–6 players) and
// smuggle Fascist policies through a hidden legislative process. Every round:
// an Election (nominate a Chancellor, everyone votes Ja/Nein), a Legislative
// Session (President discards 1 of 3 tiles, Chancellor enacts 1 of 2) and —
// after certain Fascist policies — an Executive Action (peek, investigate,
// special election or execution). Fascists win by enacting six Fascist
// policies or electing Hitler Chancellor once three are down; Liberals win by
// enacting five Liberal policies or executing Hitler.
//
// Privacy: roles live only in this session's memory. The Fascist team list is
// sent only to team members (Hitler is excluded at 7+ players, where even
// Hitler doesn't know his allies), policy hands go only to their holder,
// investigations and peeks only to the President. Board, tracker, ballots and
// the public log are shared. Discarded tiles are never revealed to anyone.
//
// Adaptation notes (physical → online): the "ask if the Chancellor is Hitler"
// moment is resolved by the host, which knows the roles; discussion happens in
// the room chat; optional timers auto-resolve stalls (a missed nomination is a
// failed election, non-votes count Nein, hands auto-discard/enact, undecided
// executive powers pick randomly).
import { clampInt, shuffle, GameTimer, ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'secrethitler',
  name: 'Secret Hitler',
  desc: 'Liberals vs hidden Fascists. Pass laws, sniff out Hitler — or elect him and win.',
  category: 'social',
  minPlayers: 5,
  maxPlayers: 10,
};

export const DEFAULT_SETTINGS = {
  voteSeconds: 60, // ballot window; 0 = wait until everyone has voted
  turnSeconds: 90, // per-decision timer (nominate/discard/enact/powers); 0 = off
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.voteSeconds !== undefined) out.voteSeconds = clampInt(patch.voteSeconds, 0, 240, prev.voteSeconds);
  if (patch.turnSeconds !== undefined) out.turnSeconds = clampInt(patch.turnSeconds, 0, 240, prev.turnSeconds);
  return out;
}

// Fascist-track powers by table size (5–6 / 7–8 / 9–10). Index i is the power
// granted by the i-th Fascist policy; slot 6 is always the Fascist win.
export const BOARDS = {
  5: [null, null, 'peek', 'execute', 'execute'],
  7: [null, 'investigate', 'special', 'execute', 'execute'],
  9: ['investigate', 'investigate', 'special', 'execute', 'execute'],
};

export const POWER_LABELS = {
  peek: 'Policy Peek',
  investigate: 'Investigate Loyalty',
  special: 'Call Special Election',
  execute: 'Execution',
};

export const ROLE_LABELS = {
  liberal: 'Liberal',
  fascist: 'Fascist',
  hitler: 'Hitler',
};

const boardKeyFor = (n) => (n <= 6 ? 5 : n <= 8 ? 7 : 9);
const fascistCountFor = (n) => (n <= 6 ? 1 : n <= 8 ? 2 : 3);

export function create(ctx) {
  const session = new SecretHitler(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class SecretHitler {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | election | vote | legislate | action | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = []; // seated player ids (rotation circle, dead included)
    this.seated = new Set();
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.roles = new Map(); // id -> 'liberal' | 'fascist' | 'hitler'
    this.fascists = new Set(); // every Fascist-team id, Hitler included
    this.alive = new Set();
    this.liberal = 0; // enacted Liberal policies (win at 5)
    this.fascist = 0; // enacted Fascist policies (win at 6)
    this.tracker = 0; // failed elections in a row (chaos at 3)
    this.boardKey = 5;
    this.deck = [];
    this.discard = [];
    this.presHand = null; // the President's 3 tiles during a session
    this.chanHand = null; // the Chancellor's 2 tiles
    this.step = null; // legislate sub-step: 'president' | 'chancellor' | 'vetoAnswer'
    this.canVeto = false; // veto available to the current Chancellor (F5+)
    this.power = null; // pending executive action
    this.peek = null; // the President's private peek at the top 3 tiles
    this.investigations = []; // the President's private results, oldest first
    this.investigated = new Set(); // ids already investigated (never twice)
    this.presidentId = null;
    this.chancellorId = null; // candidate, or the elected Chancellor mid-session
    this.lastPresident = null; // term limits: last ELECTED pair
    this.lastChancellor = null;
    this.specialAnchor = null; // presidency returns left of this id after a special election
    this.ballots = new Map(); // voter id -> 'ja' | 'nein' (vote phase)
    this.roundNo = 0; // election count
    this.result = null;
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for log lines)
    this.turnTimer = new GameTimer();
    this.voteTimer = new GameTimer();
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'nominate': return this.actionNominate(player, msg);
      case 'vote': return this.actionVote(player, msg);
      case 'discard': return this.actionDiscard(player, msg);
      case 'enact': return this.actionEnact(player, msg);
      case 'veto': return this.actionVeto(player);
      case 'vetoAnswer': return this.actionVetoAnswer(player, msg);
      case 'powerTarget': return this.actionPowerTarget(player, msg);
      case 'peekDone': return this.actionPeekDone(player);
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

  startGame() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    this.order = roster.map((p) => p.id);
    this.seated = new Set(this.order);
    this.everSeated = new Set(this.order);
    this.alive = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);

    // Deal roles: Hitler + 1/2/3 Fascists by table size, Liberals fill the rest.
    const n = this.order.length;
    this.boardKey = boardKeyFor(n); // the track is chosen at setup and never changes
    const wanted = fascistCountFor(n);
    const shuffled = shuffle([...this.order], this.rng);
    this.fascists = new Set(shuffled.slice(0, wanted + 1));
    this.roles = new Map(this.order.map((id) => [
      id,
      id === shuffled[0] ? 'hitler' : this.fascists.has(id) ? 'fascist' : 'liberal',
    ]));

    // 6 Liberal + 11 Fascist tiles in one shuffled deck.
    this.deck = shuffle(['L', 'L', 'L', 'L', 'L', 'L', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F'], this.rng);
    this.discard = [];
    this.presHand = null;
    this.chanHand = null;
    this.liberal = 0;
    this.fascist = 0;
    this.tracker = 0;
    this.peek = null;
    this.investigations = [];
    this.investigated = new Set();
    this.lastPresident = null;
    this.lastChancellor = null;
    this.specialAnchor = null;
    this.ballots.clear();
    this.roundNo = 1;
    this.result = null;
    this.log = [];
    this.presidentId = shuffled[Math.floor(this.rng() * n)];
    this.chancellorId = null;
    this.phase = 'election';
    this.addLog(`The year is 1932. ${n} politicians — ${n - wanted - 1} Liberals, ${wanted} Fascist${wanted > 1 ? 's' : ''}, and Secret Hitler.`);
    this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
  }

  // ---------- helpers ----------

  living() {
    return this.order.filter((id) => this.alive.has(id));
  }

  firstLiving() {
    return this.order.find((id) => this.alive.has(id)) || null;
  }

  // The player clockwise after `afterId`, skipping the dead.
  nextInRotation(afterId) {
    const idx = this.order.indexOf(afterId);
    const n = this.order.length;
    if (idx === -1) return this.firstLiving();
    for (let i = 1; i <= n; i++) {
      const id = this.order[(idx + i) % n];
      if (this.alive.has(id)) return id;
    }
    return this.firstLiving();
  }

  // Pass the presidency at the end of a round: after a Special Election the
  // placard returns to the left of the President who called it. Every pass is
  // a new election round.
  advancePresidency() {
    if (this.specialAnchor) {
      const anchor = this.specialAnchor;
      this.specialAnchor = null;
      this.presidentId = this.nextInRotation(anchor);
    } else {
      this.presidentId = this.nextInRotation(this.presidentId);
    }
    this.chancellorId = null;
    this.roundNo += 1;
  }

  // Chancellor candidates: living, not the President, not term-limited. With
  // five or fewer living players only the last Chancellor is term-limited.
  eligibleChancellors() {
    const living = this.living();
    const limited = new Set();
    if (this.lastChancellor) limited.add(this.lastChancellor);
    if (this.lastPresident && living.length > 5) limited.add(this.lastPresident);
    return living.filter((id) => id !== this.presidentId && !limited.has(id));
  }

  // Keep the deck big enough for the next draw/peek; otherwise shuffle the
  // discards back in. Deck contents are never revealed.
  ensureDeck(min) {
    if (this.deck.length < min) {
      this.deck = shuffle([...this.deck, ...this.discard], this.rng);
      this.discard = [];
    }
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.length = 40;
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }

  // Optional turn timer (tests inject raw seconds via ctx.turnSeconds).
  armTurnTimer(guard, fn) {
    const secs = Number.isFinite(this.ctx.turnSeconds) ? this.ctx.turnSeconds : this.settings.turnSeconds;
    this.turnTimer.arm(secs > 0 ? secs * 1000 : 0, guard, fn);
  }

  armVoteTimer() {
    const secs = Number.isFinite(this.ctx.voteSeconds) ? this.ctx.voteSeconds : this.settings.voteSeconds;
    this.voteTimer.arm(
      secs > 0 ? secs * 1000 : 0,
      () => this.phase === 'vote',
      () => this.resolveVote(), // ballots cast so far decide it; silence counts Nein
    );
  }

  // ---------- election phase ----------

  actionNominate(player, msg) {
    if (this.phase !== 'election' || player.id !== this.presidentId) return false;
    const target = msg.target;
    if (typeof target !== 'string' || !this.eligibleChancellors().includes(target)) return false;
    this.turnTimer.clear();
    this.addLog(`${this.name(this.presidentId)} nominated ${this.name(target)} as Chancellor.`);
    this.phase = 'vote';
    this.chancellorId = target;
    this.ballots.clear();
    this.armVoteTimer();
    return true;
  }

  nominateTimeout() {
    if (this.phase !== 'election') return;
    this.addLog('The President did not nominate in time — the opportunity passes.');
    this.failedElection();
  }

  // A rejected government (or a stalled nomination): tracker +1, and at three
  // in a row the top policy is enacted into chaos.
  failedElection() {
    this.tracker += 1;
    if (this.tracker >= 3) return this.chaos();
    this.addLog(`Election tracker: ${this.tracker}/3.`);
    this.advancePresidency();
    this.phase = 'election';
    this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
    this.ctx.sendViews();
  }

  actionVote(player, msg) {
    if (this.phase !== 'vote' || !this.alive.has(player.id)) return false;
    if (msg.vote !== 'ja' && msg.vote !== 'nein') return false;
    this.ballots.set(player.id, msg.vote);
    const living = this.living();
    if (living.length > 0 && living.every((id) => this.ballots.has(id))) this.resolveVote();
    return true;
  }

  resolveVote() {
    if (this.phase !== 'vote') return;
    this.voteTimer.clear();

    const ja = this.living().filter((id) => this.ballots.get(id) === 'ja');
    const nein = this.living().filter((id) => this.ballots.has(id) && this.ballots.get(id) === 'nein');
    const silent = this.living().filter((id) => !this.ballots.has(id));
    const fmt = (ids) => ids.map((id) => this.name(id)).join(', ') || '—';
    this.addLog(`The ballots — Ja: ${fmt(ja)} · Nein: ${fmt(nein)}${silent.length ? ` · silent: ${fmt(silent)}` : ''}.`);

    if (ja.length > this.living().length - ja.length) {
      // Government elected. Past three Fascist policies, electing Hitler ends
      // the game — the host resolves the traditional "are you Hitler?" ask.
      if (this.fascist >= 3) {
        if (this.roles.get(this.chancellorId) === 'hitler') {
          this.addLog(`${this.name(this.chancellorId)} was elected Chancellor — and is Hitler!`);
          return this.finish('fascist', 'hitlerElected');
        }
        this.addLog('The new Chancellor is not Hitler.');
      }
      this.addLog('The government is elected.');
      this.lastPresident = this.presidentId;
      this.lastChancellor = this.chancellorId;
      this.startLegislate();
    } else {
      this.addLog('The vote failed.');
      this.failedElection();
    }
  }

  // ---------- legislative session ----------

  startLegislate() {
    this.ensureDeck(3);
    this.presHand = this.deck.splice(0, 3);
    this.chanHand = null;
    this.step = 'president';
    this.phase = 'legislate';
    this.armTurnTimer(
      () => this.phase === 'legislate' && this.step === 'president',
      () => { // the President stalls — a tile is discarded for them
        this.addLog('The President hesitated — a policy was discarded for them.');
        this.resolveDiscard(this.presHand[0]);
      },
    );
    this.ctx.sendViews(); // reached both from votes and from the ballot timer
  }

  actionDiscard(player, msg) {
    if (this.phase !== 'legislate' || this.step !== 'president' || player.id !== this.presidentId) return false;
    if (!Array.isArray(this.presHand) || !this.presHand.includes(msg.tile)) return false;
    this.turnTimer.clear();
    return this.resolveDiscard(msg.tile);
  }

  resolveDiscard(tile) {
    const idx = this.presHand.indexOf(tile); // remove one tile, not every match
    this.presHand = [...this.presHand.slice(0, idx), ...this.presHand.slice(idx + 1)];
    this.discard.push(tile);
    this.chanHand = this.presHand;
    this.presHand = null;
    this.step = 'chancellor';
    this.canVeto = this.fascist >= 5; // Veto Power unlocks after five Fascist policies
    this.armTurnTimer(
      () => this.phase === 'legislate' && this.step === 'chancellor',
      () => { // the Chancellor stalls — the first tile is enacted for them
        this.addLog('The Chancellor hesitated — a policy was enacted for them.');
        this.resolveEnact(this.chanHand[0]);
      },
    );
    this.ctx.sendViews();
    return true;
  }

  actionEnact(player, msg) {
    if (this.phase !== 'legislate' || this.step !== 'chancellor' || player.id !== this.chancellorId) return false;
    if (!Array.isArray(this.chanHand) || !this.chanHand.includes(msg.tile)) return false;
    this.turnTimer.clear();
    return this.resolveEnact(msg.tile);
  }

  resolveEnact(tile) {
    const idx = this.chanHand.indexOf(tile); // remove one tile, not every match
    const rest = [...this.chanHand.slice(0, idx), ...this.chanHand.slice(idx + 1)];
    if (rest.length) this.discard.push(rest[0]);
    this.chanHand = null;
    this.step = null;
    this.canVeto = false;
    this.enact(tile, false);
    return true;
  }

  actionVeto(player) {
    if (this.phase !== 'legislate' || this.step !== 'chancellor' || player.id !== this.chancellorId || !this.canVeto) return false;
    this.turnTimer.clear();
    this.addLog('The Chancellor wishes to veto this agenda.');
    this.step = 'vetoAnswer';
    this.armTurnTimer(
      () => this.phase === 'legislate' && this.step === 'vetoAnswer',
      () => { // an undecided President refuses the veto
        this.addLog('The President did not answer — the veto is refused.');
        this.resolveVetoAnswer(false);
      },
    );
    this.ctx.sendViews();
    return true;
  }

  actionVetoAnswer(player, msg) {
    if (this.phase !== 'legislate' || this.step !== 'vetoAnswer' || player.id !== this.presidentId) return false;
    if (typeof msg.accept !== 'boolean') return false;
    this.turnTimer.clear();
    return this.resolveVetoAnswer(msg.accept);
  }

  resolveVetoAnswer(accept) {
    if (accept) {
      this.addLog('The President agreed — the agenda is vetoed.');
      this.discard.push(...this.chanHand);
      this.chanHand = null;
      this.step = null;
      this.canVeto = false;
      // A veto is an inactive government: it advances the election tracker.
      this.tracker += 1;
      if (this.tracker >= 3) return this.chaos();
      this.addLog(`Election tracker: ${this.tracker}/3.`);
      this.advancePresidency();
      this.phase = 'election';
      this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
      this.ctx.sendViews();
      return true;
    }
    this.addLog('The President refused the veto — the Chancellor must enact a policy.');
    this.canVeto = false; // one veto offer per agenda
    this.step = 'chancellor';
    this.armTurnTimer(
      () => this.phase === 'legislate' && this.step === 'chancellor',
      () => {
        this.addLog('The Chancellor hesitated — a policy was enacted for them.');
        this.resolveEnact(this.chanHand[0]);
      },
    );
    this.ctx.sendViews();
    return true;
  }

  // A policy hits the track: public count, tracker reset, win checks, and —
  // for an elected government's Fascist policy with a power — an executive action.
  enact(tile, viaChaos) {
    if (tile === 'L') {
      this.liberal += 1;
      this.addLog(`🔵 Liberal policy enacted (${this.liberal}/5).`);
    } else {
      this.fascist += 1;
      this.addLog(`🔴 Fascist policy enacted (${this.fascist}/6).`);
    }
    this.tracker = 0; // any face-up policy resets the tracker

    if (this.liberal >= 5) return this.finish('liberal', 'policies');
    if (this.fascist >= 6) return this.finish('fascist', 'policies');

    if (tile === 'F' && !viaChaos) {
      const power = BOARDS[this.boardKey][this.fascist - 1];
      if (power) return this.startAction(power);
    }
    this.advancePresidency();
    this.phase = 'election';
    this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
    this.ctx.sendViews();
  }

  // ---------- executive actions ----------

  startAction(power) {
    this.phase = 'action';
    this.power = power;
    this.peek = null;
    if (power === 'peek') {
      this.ensureDeck(3);
      this.peek = this.deck.slice(0, 3); // shown only to the President, order kept
    }
    this.armTurnTimer(
      () => this.phase === 'action',
      () => this.powerTimeout(),
    );
    this.ctx.sendViews();
  }

  powerTimeout() {
    if (this.phase !== 'action') return;
    if (this.power === 'peek') return this.resolvePeekDone();
    // An undecided President acts randomly — the table sees the stall anyway.
    const options = this.powerTargets();
    const target = options[Math.floor(this.rng() * options.length)];
    this.addLog('The President hesitated — the power was used at random.');
    this.applyPower(target);
  }

  // Valid targets for the pending power (the President is excluded everywhere).
  powerTargets() {
    const living = this.living();
    if (this.power === 'investigate') return living.filter((id) => id !== this.presidentId && !this.investigated.has(id));
    return living.filter((id) => id !== this.presidentId);
  }

  actionPowerTarget(player, msg) {
    if (this.phase !== 'action' || player.id !== this.presidentId) return false;
    if (this.power === 'peek') return false; // peeks end with peekDone
    const target = msg.target;
    if (typeof target !== 'string' || !this.powerTargets().includes(target)) return false;
    this.turnTimer.clear();
    this.applyPower(target);
    return true;
  }

  applyPower(target) {
    const power = this.power;
    this.power = null;
    if (power === 'investigate') {
      this.investigated.add(target);
      // The Party Membership card shows Fascist for Hitler too — never the role.
      this.investigations.push({ by: this.presidentId, name: this.name(target), party: this.roles.get(target) === 'hitler' ? 'fascist' : this.roles.get(target) });
      this.addLog(`The President investigated ${this.name(target)}.`);
    } else if (power === 'special') {
      this.addLog(`Special Election — ${this.name(target)} is the next Presidential Candidate.`);
      this.specialAnchor = this.presidentId;
      this.presidentId = target;
      this.chancellorId = null;
      this.phase = 'election';
      this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
      this.ctx.sendViews();
      return true;
    } else if (power === 'execute') {
      this.alive.delete(target);
      this.addLog(`The President executed ${this.name(target)}.`);
      if (this.roles.get(target) === 'hitler') return this.finish('liberal', 'hitlerKilled');
      if (this.living().length < 3) return this.ctx.abort('Secret Hitler cancelled — too few players left.');
    }
    this.advancePresidency();
    this.phase = 'election';
    this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
    this.ctx.sendViews();
    return true;
  }

  actionPeekDone(player) {
    if (this.phase !== 'action' || player.id !== this.presidentId || this.power !== 'peek') return false;
    this.turnTimer.clear();
    this.resolvePeekDone();
    return true;
  }

  resolvePeekDone() {
    if (this.phase !== 'action') return;
    this.addLog('The President peeked at the top three policies.');
    this.peek = null;
    this.advancePresidency();
    this.phase = 'election';
    this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
    this.ctx.sendViews();
    return true;
  }

  // Three failed elections in a row: the top policy is enacted, its power is
  // ignored, the tracker resets and term limits are forgotten.
  chaos() {
    this.ensureDeck(1);
    const tile = this.deck.shift();
    this.addLog('💥 Chaos! Three failed elections — the top policy is enacted.');
    this.lastPresident = null;
    this.lastChancellor = null;
    this.enact(tile, true);
  }

  // ---------- end ----------

  finish(winner, reason) {
    if (this.phase === 'over') return;
    this.turnTimer.clear();
    this.voteTimer.clear();
    // Winners are the surviving members of the winning team (house convention,
    // same as Mafia — the reveal below shows everyone's true role regardless).
    const winners = this.living().filter((id) => winner === 'fascist' ? this.fascists.has(id) : !this.fascists.has(id));
    this.result = {
      winner, // 'liberal' | 'fascist'
      reason, // 'policies' | 'hitlerElected' | 'hitlerKilled' | 'fled'
      roles: Object.fromEntries([...this.roles].map(([id, role]) => [id, ROLE_LABELS[role]])),
      hitler: [...this.roles].find(([id, role]) => role === 'hitler')?.[0] ?? null,
      fascists: [...this.fascists],
      winners,
      liberal: this.liberal,
      fascist: this.fascist,
    };
    this.phase = 'over';
    if (winner === 'liberal') {
      this.addLog(reason === 'hitlerKilled'
        ? 'Hitler is dead — the Liberals win!'
        : 'Five Liberal policies enacted — the Liberals win!');
    } else {
      this.addLog(reason === 'hitlerElected'
        ? 'Hitler was elected Chancellor — the Fascists win!'
        : 'Six Fascist policies enacted — the Fascists win!');
    }
    this.ctx.sendViews(); // final views first (reveal)…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    // A reconnecting seated player gets their seat back (dead stays dead);
    // brand-new joiners spectate until the next game.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.order.push(player.id);
      this.seated.add(player.id);
      this.addLog(`${player.name} is back.`);
      this.ctx.sendViews();
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Secret Hitler cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }

    const wasPresident = id === this.presidentId;
    const wasAnchor = id === this.specialAnchor;
    const successor = this.nextInRotation(id); // computed before the seat goes
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      this.seated.delete(id);
    }
    this.alive.delete(id); // a leaver is out of the game either way
    this.ballots.delete(id);

    // Hitler (or the whole Fascist team) leaving hands the Liberals the win;
    // a Liberal wipeout does the reverse. Secret Hitler has no parity rule —
    // a thinned table keeps playing — only total team wipeouts end it.
    const living = this.living();
    const fascistsLeft = living.filter((pid) => this.fascists.has(pid)).length;
    if (!living.some((pid) => this.roles.get(pid) === 'hitler')) {
      return this.finish('liberal', 'fled');
    }
    if (fascistsLeft === 0) return this.finish('liberal', 'fled');
    if (fascistsLeft >= living.length) return this.finish('fascist', 'fled');
    if (living.length < 3) {
      return this.ctx.abort('Secret Hitler cancelled — too few players left.');
    }

    // Phase-specific repairs for losing the President or Chancellor.
    if (this.phase === 'vote') {
      if (wasPresident || id === this.chancellorId) {
        this.addLog('A candidate left — the election is void.');
        this.voteTimer.clear();
        this.advancePresidency();
        this.phase = 'election';
        this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
        this.ctx.sendViews();
        return;
      }
      const remaining = this.living();
      if (remaining.length > 0 && remaining.every((pid) => this.ballots.has(pid))) return this.resolveVote();
    } else if (this.phase === 'legislate') {
      if (wasPresident || id === this.chancellorId) {
        // The session collapses: the drawn tiles return to the deck unseen.
        if (this.presHand) this.deck.push(...this.presHand);
        if (this.chanHand) this.deck.push(...this.chanHand);
        this.presHand = null;
        this.chanHand = null;
        this.step = null;
        this.canVeto = false;
        this.turnTimer.clear();
        this.addLog('A legislator left — the session collapses.');
        this.advancePresidency();
        this.phase = 'election';
        this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
        this.ctx.sendViews();
        return;
      }
    } else if (this.phase === 'action') {
      if (wasPresident) {
        // The power dies with its President.
        this.power = null;
        this.peek = null;
        this.turnTimer.clear();
        this.advancePresidency();
        this.phase = 'election';
        this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
        this.ctx.sendViews();
        return;
      }
    } else if (this.phase === 'election') {
      if (wasPresident || (wasAnchor && this.specialAnchor)) {
        // Presidency passes (a void Special Election returns the placard left
        // of the President who called it — the anchor may be the leaver).
        this.specialAnchor = null;
        this.presidentId = successor && this.alive.has(successor) ? successor : this.firstLiving();
        this.turnTimer.clear();
        this.armTurnTimer(() => this.phase === 'election', () => this.nominateTimeout());
        this.ctx.sendViews();
        return;
      }
    }

    this.ctx.sendViews(); // roster changed
  }

  // ---------- views ----------

  // Per-player view. Role secrets (team lists, hands, peeks, investigations)
  // are included only in their owners' views; the board, tracker, ballots and
  // log are public. Spectators (mid-game joiners) see the public state.
  // Re-arm the phase timer a migration froze. The turn timer guards switch
  // on phase/step — exactly what armTurnTimer's callers guarded.
  resume() {
    if (this.phase === 'election' && this.turnTimer.deadline) {
      this.turnTimer.rearm(() => this.phase === 'election', () => this.nominateTimeout());
    } else if (this.phase === 'vote' && this.voteTimer.deadline) {
      this.voteTimer.rearm(() => this.phase === 'vote', () => this.resolveVote());
    } else if (this.phase === 'legislate' && this.step === 'president' && this.turnTimer.deadline) {
      this.turnTimer.rearm(() => this.phase === 'legislate' && this.step === 'president',
        () => { this.addLog('The President hesitated — a policy was discarded for them.'); this.resolveDiscard(this.presHand[0]); });
    } else if (this.phase === 'legislate' && this.step === 'chancellor') {
      this.turnTimer.rearm(() => this.phase === 'legislate' && this.step === 'chancellor',
        () => { this.addLog('The Chancellor hesitated — a policy was enacted for them.'); this.resolveEnact(this.chanHand[0]); });
    } else if (this.phase === 'legislate' && this.step === 'vetoAnswer' && this.turnTimer.deadline) {
      this.turnTimer.rearm(() => this.phase === 'legislate' && this.step === 'vetoAnswer',
        () => { this.addLog('The President did not answer — the veto is refused.'); this.resolveVetoAnswer(false); });
    } else if (this.phase === 'action' && this.turnTimer.deadline) {
      this.turnTimer.rearm(() => this.phase === 'action', () => this.powerTimeout());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const common = {
      ...base,
      round: this.roundNo,
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        dead: !this.alive.has(pid),
      })),
      // Single actor per phase: president nominates & wields powers, chancellor
      // discards/enacts; the cabinet vote is collective — everyone holds the
      // turn until they have voted.
      turn: this.phase === 'vote' ? this.living()
        : this.phase === 'election' || this.phase === 'action' ? this.presidentId
        : this.phase === 'legislate' ? (this.step === 'chancellor' ? this.chancellorId : this.presidentId)
        : null,
      spectators: rosterIds.filter((pid) => !this.seated.has(pid)).map((pid) => ({ id: pid })),
      liberal: this.liberal,
      fascist: this.fascist,
      tracker: this.tracker,
      boardKey: this.boardKey,
      presidentId: this.presidentId,
      chancellorId: this.chancellorId,
      lastPresident: this.lastPresident,
      lastChancellor: this.lastChancellor,
      vetoUnlocked: this.fascist >= 5,
      deckCount: this.deck.length,
      discardCount: this.discard.length,
      log: this.log.slice(-12),
    };
    if (this.phase === 'over') {
      return { ...common, result: this.result };
    }

    const isSeated = this.seated.has(id);
    const role = !isSeated ? 'spectator' : this.roles.get(id);
    const out = {
      ...common,
      role,
      isAlive: isSeated && this.alive.has(id),
    };
    // The Fascist team list: at 5–6 players Hitler knows his lone Fascist and
    // vice versa; at 7+ the Fascists know Hitler but Hitler knows nobody.
    if (isSeated && this.fascists.has(id) && (this.order.length <= 6 || role === 'fascist')) {
      out.fascistTeam = [...this.fascists];
    }
    if (isSeated && this.investigations.length) {
      // Investigation results belong to the President who gathered them.
      const mine = this.investigations.filter((inv) => inv.by === id);
      if (mine.length) out.investigations = mine.map(({ by, name, party }) => ({ name, party }));
    }

    if (this.phase === 'election') {
      out.deadline = this.turnTimer.deadline || undefined;
      if (isSeated && id === this.presidentId) {
        out.eligible = this.eligibleChancellors();
        out.myPending = true;
      }
    }
    if (this.phase === 'vote') {
      out.deadline = this.voteTimer.deadline || undefined;
      out.voted = [...this.ballots.keys()];
      out.myVote = this.ballots.get(id) ?? null;
    }
    if (this.phase === 'legislate') {
      out.step = this.step;
      out.deadline = this.turnTimer.deadline || undefined;
      if (isSeated && this.step === 'president' && id === this.presidentId) {
        out.hand = [...this.presHand];
        out.myPending = true;
      }
      if (isSeated && this.step === 'chancellor' && id === this.chancellorId) {
        out.hand = [...this.chanHand];
        out.canVeto = this.canVeto;
        out.myPending = true;
      }
      if (isSeated && this.step === 'vetoAnswer' && id === this.presidentId) {
        out.myPending = true;
      }
    }
    if (this.phase === 'action') {
      out.deadline = this.turnTimer.deadline || undefined;
      out.power = this.power;
      if (isSeated && id === this.presidentId) {
        out.myPending = true;
        if (this.power === 'peek') out.peek = [...this.peek];
      }
    }
    return out;
  }
}
