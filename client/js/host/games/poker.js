// Texas Hold 'em: everyone plays their own hole cards with chips. On launch
// there is a settings page (phase 'settings') where any player can configure
// the table — starting chips, the blinds, blind escalation, the hand limit and
// the turn timer. When everyone is ready the first hand deals.
//
// Privacy: hole cards are private. A player's view contains their own cards
// only; everyone else's are masked (null) until a showdown reveals them.
//
// Hand flow: settings → betting (pre-flop, flop, turn, river) → handEnd (brief
// results intermission) → next hand … The game ends when one player has all
// the chips, or after the configured number of hands — the biggest stack wins.
//
// Betting rules implemented: rotating dealer button (heads-up: button is the
// small blind), automatic blind posting (short stacks post all-in), check /
// call / bet / raise (min-raise tracking, all-in for less does not reopen the
// action), uncontested pots and showdown side pots with odd-chip distribution
// to the first winner left of the button.
//
// Tests can inject a fixed deck via `create(ctx)` with `ctx.deck` (card codes,
// dealt as-is: hole cards first, then the community cards) and `ctx.rng`.

import { snapshotSession, restoreSession } from '../session-snapshot.js';
import {
  clampInt, buildDeck, shuffle, GameTimer, ReadyGate, computeStandings, intermissionMs,
} from './shared.js';

export const meta = {
  id: 'poker',
  name: "Texas Hold 'em",
  desc: "Hold 'em with chips — private hole cards, shared board, side pots. Outlast the table to win it all.",
  category: 'card',
  minPlayers: 2,
  maxPlayers: 10,
};

export const DEFAULT_SETTINGS = {
  startingChips: 1000, // chips every player starts (and late joiners) with
  smallBlind: 10,
  bigBlind: 20,
  blindUpEvery: 0, // 0 = blinds never rise; otherwise they double every N hands
  hands: 20, // 0 = no limit — play until one player has everything
  turnSeconds: 30, // per-decision timer; 0 = off
};

// Validate a partial settings patch (never trust the client); only sane fields
// come back, cross-field rules (bigBlind >= smallBlind) enforced here.
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.startingChips !== undefined) out.startingChips = clampInt(patch.startingChips, 10, 100000, prev.startingChips);
  if (patch.smallBlind !== undefined) out.smallBlind = clampInt(patch.smallBlind, 1, 1000, prev.smallBlind);
  if (patch.bigBlind !== undefined) out.bigBlind = clampInt(patch.bigBlind, 2, 5000, prev.bigBlind);
  if (patch.blindUpEvery !== undefined) out.blindUpEvery = clampInt(patch.blindUpEvery, 0, 100, prev.blindUpEvery);
  if (patch.hands !== undefined) out.hands = clampInt(patch.hands, 0, 200, prev.hands);
  if (patch.turnSeconds !== undefined) out.turnSeconds = clampInt(patch.turnSeconds, 0, 300, prev.turnSeconds);
  // The big blind can never be smaller than the small blind (and vice versa).
  const sb = out.smallBlind ?? prev.smallBlind;
  const bb = out.bigBlind ?? prev.bigBlind;
  if (out.smallBlind !== undefined && sb > bb) out.smallBlind = bb;
  else if (out.bigBlind !== undefined && bb < sb) out.bigBlind = sb;
  return out;
}

// ---------- hand evaluation ----------

// '10H' → 10, 'AS' → 14, 'KD' → 13, '7C' → 7
export function rankOf(code) {
  const r = code.slice(0, -1);
  if (r === 'A') return 14;
  if (r === 'K') return 13;
  if (r === 'Q') return 12;
  if (r === 'J') return 11;
  return Number(r === '10' ? 10 : r);
}

const SINGULAR = {
  14: 'Ace', 13: 'King', 12: 'Queen', 11: 'Jack', 10: 'Ten', 9: 'Nine', 8: 'Eight',
  7: 'Seven', 6: 'Six', 5: 'Five', 4: 'Four', 3: 'Three', 2: 'Deuce',
};
const PLURAL = {
  14: 'Aces', 13: 'Kings', 12: 'Queens', 11: 'Jacks', 10: 'Tens', 9: 'Nines', 8: 'Eights',
  7: 'Sevens', 6: 'Sixes', 5: 'Fives', 4: 'Fours', 3: 'Threes', 2: 'Deuces',
};

// Score the best 5-card hand: { score, cat, tie, cards } — score is a single
// number (category + tiebreakers packed base-16), tie is the tiebreaker list,
// cards are the 5 cards that made it.
export function evaluate5(cards) {
  const ranks = cards.map(rankOf).sort((a, b) => b - a);
  const flush = cards.every((c) => c.slice(-1) === cards[0].slice(-1));

  const uniq = [...new Set(ranks)];
  let straightHigh = 0;
  if (uniq.length === 5) {
    if (uniq[0] - uniq[4] === 4) straightHigh = uniq[0];
    else if (uniq[0] === 14 && uniq[1] === 5) straightHigh = 5; // the wheel A-2-3-4-5
  }

  const counts = new Map();
  for (const r of ranks) counts.set(r, (counts.get(r) || 0) + 1);
  // Groups sorted by size, then rank: [ [rank, count], … ]
  const groups = [...counts.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const tr = groups.map((g) => g[0]);
  const pack = (cat, tie) => {
    let score = cat;
    for (let i = 0; i < 5; i++) score = score * 16 + (tie[i] ?? 0);
    return { score, cat, tie };
  };

  if (flush && straightHigh) return { ...pack(8, [straightHigh]), cards };
  if (groups[0][1] === 4) return { ...pack(7, [tr[0], tr[1]]), cards };
  if (groups[0][1] === 3 && groups[1][1] === 2) return { ...pack(6, [tr[0], tr[1]]), cards };
  if (flush) return { ...pack(5, ranks), cards };
  if (straightHigh) return { ...pack(4, [straightHigh]), cards };
  if (groups[0][1] === 3) return { ...pack(3, [tr[0], tr[1], tr[2]]), cards };
  if (groups[0][1] === 2 && groups[1][1] === 2) return { ...pack(2, [tr[0], tr[1], tr[2]]), cards };
  if (groups[0][1] === 2) return { ...pack(1, [tr[0], tr[1], tr[2], tr[3]]), cards };
  return { ...pack(0, ranks), cards };
}

const COMBOS5of7 = (() => {
  const out = [];
  for (let a = 0; a < 3; a++)
    for (let b = a + 1; b < 4; b++)
      for (let c = b + 1; c < 5; c++)
        for (let d = c + 1; d < 6; d++)
          for (let e = d + 1; e < 7; e++) out.push([a, b, c, d, e]);
  return out;
})();

// Best 5-card hand out of 5–7 cards (hole + community). Brute force over all
// 21 combinations of 5 — plenty fast and impossible to get subtly wrong.
export function evaluate7(cards) {
  let best = null;
  for (const combo of COMBOS5of7) {
    const hand = combo.map((i) => cards[i]);
    const ev = evaluate5(hand);
    if (!best || ev.score > best.score) best = ev;
  }
  return best;
}

export function describeHand(ev) {
  const t = ev.tie;
  switch (ev.cat) {
    case 8: return t[0] === 5 ? 'Straight Flush, Five high' : `Straight Flush, ${SINGULAR[t[0]]} high`;
    case 7: return `Four of a Kind, ${PLURAL[t[0]]}`;
    case 6: return `Full House, ${PLURAL[t[0]]} over ${PLURAL[t[1]]}`;
    case 5: return `Flush, ${SINGULAR[t[0]]} high`;
    case 4: return t[0] === 5 ? 'Straight, Five high' : `Straight, ${SINGULAR[t[0]]} high`;
    case 3: return `Three of a Kind, ${PLURAL[t[0]]}`;
    case 2: return `Two Pair, ${PLURAL[t[0]]} & ${PLURAL[t[1]]}`;
    case 1: return `Pair of ${PLURAL[t[0]]}`;
    default: return `${SINGULAR[t[0]]} high`;
  }
}

// ---------- session ----------

export function create(ctx) {
  const session = new Poker(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

const STREETS = ['preflop', 'flop', 'turn', 'river'];

class Poker {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | betting | handEnd | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.chips = new Map(); // playerId -> chip stack; persists across hands
    this.seats = []; // this hand: { id, chips, cards, folded, allIn, streetBet, totalBet, acted, inHand, result, chipsBefore }
    this.hand = 0;
    this.buttonId = null;
    this.sbId = null;
    this.bbId = null;
    this.deck = [];
    this.pendingDeck = Array.isArray(ctx.deck) ? [...ctx.deck] : null; // tests
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.community = [];
    this.street = null;
    this.currentBet = 0;
    this.minRaise = 0;
    this.actor = null; // seat index whose decision it is (drives roster badge)
    this.reveal = new Set(); // ids whose hole cards are shown at handEnd
    this.pots = []; // [{ amount, winners: [{ id, share, label }] }] — handEnd only
    this.timer = new GameTimer();
    this.names = new Map(); // id -> last known name (for seats of players who left)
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
      case 'fold': return this.act(player, 'fold');
      case 'check': return this.act(player, 'check');
      case 'call': return this.act(player, 'call');
      case 'raise': return this.act(player, 'raise', msg.amount);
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
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startHand();
    return true;
  }

  // ---------- hand lifecycle ----------

  startHand() {
    this.timer.clear();
    const roster = this.ctx.players();
    if (roster.length < 2) return this.finishGame();
    this.hand += 1;

    // Seat everyone in the room; stacks persist, newcomers buy in fresh.
    this.seats = roster.map((p) => ({
      id: p.id,
      chips: this.chips.has(p.id) ? this.chips.get(p.id) : this.settings.startingChips,
      cards: [],
      folded: false,
      allIn: false,
      streetBet: 0,
      totalBet: 0,
      acted: false,
      inHand: false,
      result: null,
      chipsBefore: 0,
      best: null,
    }));
    for (const s of this.seats) this.chips.set(s.id, s.chips);
    for (const p of roster) this.names.set(p.id, p.name);
    const alive = this.seats.filter((s) => s.chips > 0);
    if (alive.length <= 1) return this.finishGame();

    // Blinds double every blindUpEvery hands (level 0 = the base blinds).
    const level = this.settings.blindUpEvery > 0
      ? Math.floor((this.hand - 1) / this.settings.blindUpEvery)
      : 0;
    const sbAmt = this.settings.smallBlind * 2 ** level;
    const bbAmt = this.settings.bigBlind * 2 ** level;
    this.sbAmt = sbAmt;
    this.bbAmt = bbAmt;

    // Dealer button: first hand → first alive seat, then the next alive seat
    // clockwise each hand.
    const n = this.seats.length;
    const nextAlive = (idx) => {
      for (let i = 1; i <= n; i++) {
        const j = (idx + i) % n;
        if (this.seats[j].chips > 0) return j;
      }
      return idx;
    };
    let btnIdx;
    if (this.buttonId === null) {
      btnIdx = this.seats.findIndex((s) => s.chips > 0);
    } else {
      const from = this.seats.findIndex((s) => s.id === this.buttonId);
      btnIdx = nextAlive(from === -1 ? n - 1 : from);
    }
    this.buttonId = this.seats[btnIdx].id;

    // Heads-up: the button is the small blind. Otherwise left of the button.
    let sbIdx;
    let bbIdx;
    if (alive.length === 2) {
      sbIdx = btnIdx;
      bbIdx = nextAlive(btnIdx);
    } else {
      sbIdx = nextAlive(btnIdx);
      bbIdx = nextAlive(sbIdx);
    }
    this.sbId = this.seats[sbIdx].id;
    this.bbId = this.seats[bbIdx].id;

    for (const s of alive) {
      s.inHand = true;
      s.chipsBefore = s.chips;
    }

    // Deal two hole cards each. A test-injected deck is reused every hand so
    // multi-hand scenarios stay deterministic.
    this.deck = this.pendingDeck ? [...this.pendingDeck] : shuffle(buildDeck(1), this.rng);
    for (let pass = 0; pass < 2; pass++) {
      for (const s of this.seats) if (s.inHand) s.cards.push(this.draw());
    }

    // Post the blinds (short stacks post all-in for less).
    this.pay(this.seats[sbIdx], sbAmt);
    this.pay(this.seats[bbIdx], bbAmt);

    this.community = [];
    this.phase = 'betting';
    this.street = 'preflop';
    this.currentBet = bbAmt;
    this.minRaise = bbAmt;
    this.reveal = new Set();
    this.pots = [];
    this.beginBetting((bbIdx + 1) % n); // first to act: left of the big blind
  }

  pay(seat, amount) {
    const p = Math.min(amount, seat.chips);
    seat.chips -= p;
    seat.streetBet += p;
    seat.totalBet += p;
    if (seat.chips === 0) seat.allIn = true;
    return p;
  }

  draw() {
    if (this.deck.length === 0) this.deck = shuffle(buildDeck(1), this.rng);
    return this.deck.shift();
  }

  // ---------- betting rounds ----------

  // Open a betting round. `fromIdx` is where the action starts scanning.
  beginBetting(fromIdx) {
    const canAct = this.seats.filter((s) => s.inHand && !s.folded && !s.allIn && s.chips > 0);
    // Fewer than two players can still bet → deal the remaining streets out.
    if (canAct.length === 0) return this.runOut();
    if (canAct.length === 1 && canAct[0].streetBet >= this.currentBet) return this.runOut();
    const n = this.seats.length;
    for (let i = 0; i < n; i++) {
      const idx = (fromIdx + i) % n;
      const s = this.seats[idx];
      if (s.inHand && !s.folded && !s.allIn && s.chips > 0) {
        this.actor = idx;
        this.armTurn();
        return;
      }
    }
    this.runOut(); // unreachable, paranoia
  }

  armTurn() {
    const street = this.street;
    const actor = this.actor;
    this.timer.arm(
      this.decisionMs(),
      () => this.phase === 'betting' && this.street === street && this.actor === actor,
      () => this.turnExpired(),
    );
  }

  decisionMs() {
    const t = this.settings.turnSeconds;
    return t > 0 ? t * 1000 : 0;
  }

  turnExpired() {
    if (this.roomEmpty()) return;
    const seat = this.seats[this.actor];
    if (!seat) return;
    // AFK players check when they can, otherwise fold.
    if (this.currentBet > seat.streetBet) seat.folded = true;
    seat.acted = true;
    this.afterAction(seat);
    this.ctx.sendViews();
  }

  act(player, kind, amount) {
    if (this.phase !== 'betting') return false;
    const seat = this.seats[this.actor];
    if (!seat || seat.id !== player.id) return false;

    switch (kind) {
      case 'fold':
        seat.folded = true;
        break;
      case 'check':
        if (this.currentBet > seat.streetBet) return false;
        break;
      case 'call': {
        const owe = this.currentBet - seat.streetBet;
        if (owe <= 0) return false; // nothing to call — use check
        this.pay(seat, owe);
        break;
      }
      case 'raise': {
        // `amount` is the raise-TO total for this street.
        const maxTo = seat.streetBet + seat.chips; // all-in
        let minTo = this.currentBet + this.minRaise;
        if (minTo > maxTo) minTo = maxTo; // can't make a full raise — all-in is the floor
        const target = clampInt(amount, minTo, maxTo, minTo);
        if (target <= this.currentBet) {
          this.pay(seat, seat.chips); // all-in for less than a call
        } else {
          this.pay(seat, target - seat.streetBet);
          const increment = target - this.currentBet;
          this.currentBet = target;
          if (increment >= this.minRaise && !seat.allIn) {
            // A full raise reopens the action for everyone else.
            this.minRaise = increment;
            for (const s of this.seats) {
              if (s !== seat && s.inHand && !s.allIn) s.acted = false;
            }
          }
        }
        break;
      }
      default:
        return false;
    }
    seat.acted = true;
    this.afterAction(seat);
    return true;
  }

  afterAction(seat) {
    const live = this.seats.filter((s) => s.inHand && !s.folded);
    if (live.length === 1) return this.endHandUncontested(live[0]);

    // Everyone still owing a decision: hasn't acted since the last full raise,
    // or faces a bet they haven't matched.
    const pending = live.filter((s) => !s.allIn && (!s.acted || s.streetBet < this.currentBet));
    if (pending.length === 0) return this.endStreet();

    let next = null;
    if (pending.length === 1) {
      const p = pending[0];
      // One player left to act who has already matched the bet and nobody can
      // respond to a raise anyway → the street is over (all-in run-out).
      const othersCanRespond = live.some((s) => s !== p && !s.allIn);
      if (p.streetBet >= this.currentBet && !othersCanRespond) return this.endStreet();
      next = p;
    } else {
      const from = this.seats.indexOf(seat);
      const n = this.seats.length;
      for (let i = 1; i <= n; i++) {
        const s = this.seats[(from + i) % n];
        if (pending.includes(s)) {
          next = s;
          break;
        }
      }
    }
    if (!next) return this.endStreet();
    this.actor = this.seats.indexOf(next);
    this.armTurn();
  }

  endStreet() {
    this.actor = null;
    if (this.street === 'river') return this.showdown();
    this.street = STREETS[STREETS.indexOf(this.street) + 1];
    const count = this.street === 'flop' ? 3 : 1;
    for (let i = 0; i < count; i++) this.community.push(this.draw());
    this.currentBet = 0;
    this.minRaise = this.bbAmt;
    for (const s of this.seats) {
      s.streetBet = 0;
      s.acted = false;
    }
    const btnIdx = this.seats.findIndex((s) => s.id === this.buttonId);
    this.beginBetting((btnIdx + 1) % this.seats.length); // first to act: left of the button
  }

  // No more betting is possible — deal the remaining streets and show down.
  runOut() {
    this.actor = null;
    while (this.street !== 'river') {
      this.street = STREETS[STREETS.indexOf(this.street) + 1];
      const count = this.street === 'flop' ? 3 : 1;
      for (let i = 0; i < count; i++) this.community.push(this.draw());
    }
    this.showdown();
  }

  // ---------- showdown & settlement ----------

  showdown() {
    const contenders = this.seats.filter((s) => s.inHand && !s.folded);
    for (const s of contenders) {
      s.best = evaluate7([...s.cards, ...this.community]);
      this.reveal.add(s.id);
    }
    this.settlePots(contenders);
  }

  settlePots(contenders) {
    // Side pots: layers of equal contribution. Folded players' money funds
    // pots they can never win; each layer goes to the best hand among the
    // contenders who matched that layer's contribution.
    const contribs = this.seats.filter((s) => s.totalBet > 0);
    const levels = [...new Set(contribs.map((s) => s.totalBet))].sort((a, b) => a - b);
    const pots = [];
    let prev = 0;
    for (const level of levels) {
      let amount = 0;
      for (const s of contribs) amount += Math.max(0, Math.min(s.totalBet, level) - prev);
      prev = level;
      if (amount <= 0) continue;
      const eligible = contenders.filter((s) => s.totalBet >= level);
      if (eligible.length === 0) {
        if (pots.length) pots[pots.length - 1].amount += amount; // dead money
        continue;
      }
      const last = pots[pots.length - 1];
      if (last && last.eligible.length === eligible.length && last.eligible.every((s) => eligible.includes(s))) {
        last.amount += amount; // same claimants as the previous layer → merge
      } else {
        pots.push({ amount, eligible });
      }
    }

    const btnIdx = this.seats.findIndex((s) => s.id === this.buttonId);
    const n = this.seats.length;
    this.pots = [];
    for (const pot of pots) {
      let best = null;
      let winners = [];
      for (const s of pot.eligible) {
        if (!best || s.best.score > best) {
          best = s.best.score;
          winners = [s];
        } else if (s.best.score === best) {
          winners.push(s);
        }
      }
      // Odd chips: first winner left of the button gets the extras.
      winners.sort((a, b) => ((this.seats.indexOf(a) - btnIdx + n - 1) % n) - ((this.seats.indexOf(b) - btnIdx + n - 1) % n));
      const share = Math.floor(pot.amount / winners.length);
      let remainder = pot.amount - share * winners.length;
      const entry = { amount: pot.amount, winners: [] };
      for (const w of winners) {
        const cut = share + (remainder > 0 ? 1 : 0);
        if (remainder > 0) remainder--;
        w.chips += cut;
        entry.winners.push({ id: w.id, share: cut, label: describeHand(w.best) });
      }
      this.pots.push(entry);
    }
    this.finishHand();
  }

  endHandUncontested(winner) {
    const pot = this.seats.reduce((sum, s) => sum + s.totalBet, 0);
    winner.chips += pot;
    this.pots = [{ amount: pot, winners: [{ id: winner.id, share: pot, label: null }] }];
    this.reveal = new Set(); // hole cards stay hidden in an uncontested win
    this.finishHand();
  }

  finishHand() {
    for (const s of this.seats) {
      this.chips.set(s.id, s.chips);
      s.result = { delta: s.chips - s.chipsBefore };
    }
    this.actor = null;
    this.phase = 'handEnd';
    this.timer.arm(
      intermissionMs(this.settings.turnSeconds),
      () => this.phase === 'handEnd',
      () => this.afterHand(),
    );
  }

  afterHand() {
    if (this.roomEmpty()) return;
    const rosterIds = new Set(this.ctx.players().map((p) => p.id));
    const alive = [...this.chips.entries()].filter(([id, c]) => c > 0 && rosterIds.has(id));
    if (alive.length <= 1 || (this.settings.hands > 0 && this.hand >= this.settings.hands)) {
      return this.finishGame();
    }
    this.startHand();
    this.ctx.sendViews();
  }

  finishGame() {
    this.timer.clear();
    const { entries, winners } = computeStandings(this.ctx.players(), (id) => this.chips.get(id) ?? 0);
    this.standings = entries;
    this.winners = winners;
    this.phase = 'over';
    this.ctx.sendViews(); // final views first…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- timers & room ----------

  // Timer chains must not outlive the table: once the room empties the
  // session is dead (the manager has dropped it) and timers just stop.
  roomEmpty() {
    return this.ctx.players().length === 0;
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    // Mid-hand joiners spectate; startHand seats them with a fresh stack.
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.roomEmpty()) {
      return this.ctx.abort("Texas Hold 'em cancelled — everyone left.");
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) {
        this.startHand();
        this.ctx.sendViews();
      }
      return;
    }
    if (this.phase === 'betting') {
      const seat = this.seats.find((s) => s.id === id);
      if (seat && seat.inHand && !seat.folded) {
        seat.folded = true; // leaving the table = folding
        if (this.actor !== null && this.seats[this.actor] === seat) this.afterAction(seat);
        const live = this.seats.filter((s) => s.inHand && !s.folded);
        if (live.length === 1) this.endHandUncontested(live[0]);
      }
    }
    // handEnd: the intermission simply continues without them.
  }

  // ---------- views ----------

  // Per-player view. Hole cards are private: only the recipient's own cards
  // (and showdown reveals) are sent unmasked — everyone else sees [null, null].
  // Re-arm the betting clock / hand intermission a migration froze.
  resume() {
    if (!(this.timer.deadline > Date.now())) return;
    if (this.phase === 'betting') {
      const street = this.street;
      const actor = this.actor;
      this.timer.rearm(() => this.phase === 'betting' && this.street === street && this.actor === actor, () => this.turnExpired());
    } else if (this.phase === 'handEnd') {
      this.timer.rearm(() => this.phase === 'handEnd', () => this.afterHand());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      hand: this.hand,
      totalHands: this.settings.hands,
      settings: { ...this.settings },
      turn: this.phase === 'betting' && this.actor !== null ? this.seats[this.actor].id : null,
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    if (this.phase === 'over') {
      return { ...base, standings: this.standings, winners: this.winners };
    }

    const rosterIds = this.ctx.players().map((p) => p.id);
    const seatIds = new Set(this.seats.map((s) => s.id));
    const revealAll = this.phase === 'handEnd';
    return {
      ...base,
      street: this.street,
      community: [...this.community],
      pot: this.seats.reduce((sum, s) => sum + s.totalBet, 0),
      currentBet: this.phase === 'betting' ? this.currentBet : 0,
      minRaiseTo: this.phase === 'betting' ? this.currentBet + this.minRaise : 0,
      buttonId: this.buttonId,
      sbId: this.sbId,
      bbId: this.bbId,
      seats: this.seats.map((s) => ({
        id: s.id,
        name: this.names.get(s.id) ?? null,
        chips: s.chips,
        bet: s.streetBet,
        totalBet: s.totalBet,
        folded: s.folded,
        allIn: s.allIn,
        inHand: s.inHand,
        cards: s.inHand && (s.id === id || (revealAll && this.reveal.has(s.id)))
          ? [...s.cards]
          : s.inHand ? [null, null] : [],
        result: s.result,
      })),
      pots: this.phase === 'handEnd' ? this.pots : [],
      spectators: rosterIds
        .filter((pid) => !seatIds.has(pid))
        .map((pid) => ({ id: pid, out: this.chips.has(pid) && (this.chips.get(pid) ?? 0) <= 0 })),
      seated: seatIds.has(id),
      deadline: this.timer.deadline || undefined,
    };
  }
}
