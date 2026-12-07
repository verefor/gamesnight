// Blackjack: everyone at the table plays their own hand against the dealer
// with chips. On launch there is a settings page (phase 'settings') where any
// player can configure the table — starting chips, bet limits, decks, dealer
// rule, blackjack payout, round count and the turn timer. When everyone is
// ready the first round deals.
//
// Privacy: players' cards are public and the only hidden card is the dealer's
// hole card, which is masked (null) in every view until the dealer plays.
//
// Round flow: settings → bet → play (seat order, hit/stand/double/split) →
// dealer → settle → roundEnd (brief results intermission) → next round …
// After the configured number of rounds (or when everyone is bust) the game
// ends and the richest player wins.
//
// Tests can inject a fixed shoe via `create(ctx)` with `ctx.shoe` (array of
// card codes, dealt as-is) and `ctx.rng` (shuffle source) — the manager never
// sets either, so live games are fully random.
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import {
  clampInt, buildDeck, shuffle, GameTimer, ReadyGate, computeStandings, intermissionMs,
} from './shared.js';

export const meta = {
  id: 'blackjack',
  name: 'Blackjack',
  desc: 'Bet chips against the dealer — hit, stand, double and split. Most chips after the final round wins.',
  category: 'card',
  minPlayers: 1,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  startingChips: 500, // chips every player starts (and late joiners) with
  minBet: 5,
  maxBet: 0, // 0 = no table max
  decks: 6,
  dealerHitsSoft17: false, // S17 (stands on soft 17) by default
  blackjackPays: '3:2', // or '6:5'
  rounds: 10,
  turnSeconds: 30, // per-decision timer; 0 = off
};

// Validate a partial settings patch (never trust the client); only sane fields
// come back, cross-field rules (min <= chips, min <= max) enforced here.
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.startingChips !== undefined) out.startingChips = clampInt(patch.startingChips, 10, 100000, prev.startingChips);
  if (patch.minBet !== undefined) out.minBet = clampInt(patch.minBet, 1, 1000, prev.minBet);
  if (patch.maxBet !== undefined) out.maxBet = clampInt(patch.maxBet, 0, 100000, prev.maxBet);
  if (patch.decks !== undefined) out.decks = clampInt(patch.decks, 1, 8, prev.decks);
  if (patch.dealerHitsSoft17 !== undefined) out.dealerHitsSoft17 = Boolean(patch.dealerHitsSoft17);
  if (patch.blackjackPays !== undefined) out.blackjackPays = patch.blackjackPays === '6:5' ? '6:5' : '3:2';
  if (patch.rounds !== undefined) out.rounds = clampInt(patch.rounds, 1, 50, prev.rounds);
  if (patch.turnSeconds !== undefined) out.turnSeconds = clampInt(patch.turnSeconds, 0, 300, prev.turnSeconds);

  // Cross-field rules: bets can never exceed the stack; min <= table max.
  const chips = out.startingChips ?? prev.startingChips;
  const minBet = Math.min(out.minBet ?? prev.minBet, chips);
  const maxBet = out.maxBet ?? prev.maxBet;
  const clampedMin = maxBet !== 0 ? Math.min(minBet, maxBet) : minBet; // min <= table max
  if (out.minBet !== undefined || out.startingChips !== undefined || clampedMin !== prev.minBet) {
    out.minBet = clampedMin;
  }
  return out;
}

// ---------- cards ----------

// '10H' → 10, 'AS' → 11, 'KD' → 10, '7C' → 7
export function cardValue(code) {
  if (code[0] === 'A') return 11;
  if (code[0] === '1' || code[0] === 'J' || code[0] === 'Q' || code[0] === 'K') return 10;
  return Number(code[0]);
}

// Best total with aces demoted as needed; `soft` = an ace still counts as 11.
export function handValue(codes) {
  let total = 0;
  let aces = 0;
  for (const c of codes) {
    total += cardValue(c);
    if (c[0] === 'A') aces++;
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces--;
  }
  return { total, soft: total <= 21 && aces > 0 };
}

export function create(ctx) {
  const session = new Blackjack(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Blackjack {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | bet | play | dealer | roundEnd | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.chips = new Map(); // playerId -> chip stack; persists across rounds
    this.seats = []; // this round: { id, chips, bet, hands, results, out }
    this.round = 0;
    this.shoe = [];
    this.pendingShoe = Array.isArray(ctx.shoe) ? [...ctx.shoe] : null; // tests
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.dealer = { cards: [] };
    this.turn = null; // player id whose decision it is (drives roster badge)
    this.turnHand = null; // index of the active hand within that player's hands
    this.cursor = -1; // index into the flattened hand list
    this.timer = new GameTimer();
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
      case 'bet': return this.actionBet(player, msg);
      case 'hit': return this.act(player, 'hit');
      case 'stand': return this.act(player, 'stand');
      case 'double': return this.act(player, 'double');
      case 'split': return this.act(player, 'split');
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
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startRound();
    return true;
  }

  // ---------- rounds ----------

  startRound() {
    this.round += 1;
    const rosterIds = this.ctx.players().map((p) => p.id);
    for (const id of rosterIds) {
      if (!this.chips.has(id)) this.chips.set(id, this.settings.startingChips);
    }
    this.seats = rosterIds.map((id) => {
      const chips = this.chips.get(id) ?? 0;
      return { id, chips, bet: null, hands: [], results: null, out: chips <= 0 };
    });
    this.dealer = { cards: [] };
    this.turn = null;
    this.turnHand = null;
    this.cursor = -1;
    if (this.pendingShoe) {
      this.shoe = this.pendingShoe;
      this.pendingShoe = null;
    } else if (this.shoe.length < this.settings.decks * 52 * 0.25) {
      this.newShoe(); // reshuffle between rounds when the shoe runs low
    }
    this.phase = 'bet';
    this.armDeadline(this.decisionMs(), () => this.betExpired());
  }

  // Arm the game timer against the current phase (a stale timer is a no-op).
  armDeadline(ms, fn) {
    const phase = this.phase;
    this.timer.arm(ms, () => this.phase === phase, fn);
  }

  everyBetPlaced() {
    return this.seats.filter((s) => !s.out).every((s) => s.bet !== null);
  }

  actionBet(player, msg) {
    if (this.phase !== 'bet') return false;
    const seat = this.seats.find((s) => s.id === player.id);
    if (!seat || seat.out) return false;
    let amt = Math.round(Number(msg.amount));
    if (!Number.isFinite(amt)) return false;
    if (amt !== 0) {
      // 0 = sit out; otherwise clamp to [min bet, min(chips, table max)],
      // letting a short-stacked player go all-in below the minimum.
      const hi = Math.min(seat.chips, this.settings.maxBet > 0 ? this.settings.maxBet : seat.chips);
      const lo = Math.min(this.settings.minBet, seat.chips);
      amt = Math.min(hi, Math.max(lo, amt));
    }
    seat.bet = amt;
    if (this.everyBetPlaced()) this.deal();
    return true;
  }

  betExpired() {
    if (this.roomEmpty()) return;
    // Auto-bet the minimum (all-in for short stacks) for anyone still deciding.
    for (const s of this.seats) {
      if (!s.out && s.bet === null) s.bet = Math.min(this.settings.minBet, s.chips);
    }
    this.deal();
    this.ctx.sendViews();
  }

  deal() {
    this.timer.clear();
    const betting = this.seats.filter((s) => !s.out && s.bet > 0);
    if (betting.length === 0) {
      // Nobody played this round — straight to the results intermission.
      this.phase = 'roundEnd';
      this.armDeadline(this.roundEndMs(), () => this.afterRound());
      return;
    }
    this.phase = 'play';
    for (const s of betting) {
      s.chips -= s.bet; // the wager leaves the stack immediately
      s.hands = [{ cards: [], bet: s.bet, done: false, doubled: false, split: false, blackjack: false, busted: false }];
    }
    for (let pass = 0; pass < 2; pass++) {
      for (const s of betting) s.hands[0].cards.push(this.draw());
    }
    this.dealer.cards = [this.draw(), this.draw()];

    // Player naturals stand immediately (paid after the dealer plays).
    for (const s of betting) {
      const h = s.hands[0];
      if (handValue(h.cards).total === 21) {
        h.done = true;
        h.blackjack = true;
      }
    }

    // Dealer peeks with an ace or ten up: a dealer blackjack ends the round
    // before anyone doubles or splits into it.
    if (handValue(this.dealer.cards).total === 21) {
      this.settle();
      return;
    }
    this.beginTurn(0);
  }

  // ---------- play phase ----------

  flatHands() {
    const list = [];
    for (const s of this.seats) {
      for (let hi = 0; hi < s.hands.length; hi++) list.push({ seat: s, hand: s.hands[hi], hi });
    }
    return list;
  }

  currentHand() {
    return this.flatHands()[this.cursor] ?? null;
  }

  beginTurn(fromIdx) {
    const list = this.flatHands();
    let idx = fromIdx;
    while (idx < list.length && list[idx].hand.done) idx++;
    if (idx >= list.length) return this.dealerPlay();
    this.cursor = idx;
    this.turn = list[idx].seat.id;
    this.turnHand = list[idx].hi;
    this.armDeadline(this.decisionMs(), () => this.turnExpired());
  }

  advanceTurn() {
    this.beginTurn(this.cursor + 1);
  }

  turnExpired() {
    if (this.roomEmpty()) return;
    const cur = this.currentHand();
    if (!cur) return;
    cur.hand.done = true; // afk players stand, they don't bust
    this.advanceTurn();
    this.ctx.sendViews();
  }

  act(player, kind) {
    if (this.phase !== 'play' || this.turn !== player.id) return false;
    const cur = this.currentHand();
    if (!cur || cur.seat.id !== player.id || cur.hand.done) return false;
    const { seat, hand } = cur;

    if (kind === 'hit') {
      hand.cards.push(this.draw());
      const { total } = handValue(hand.cards);
      if (total >= 21) {
        hand.done = true;
        hand.busted = total > 21;
        this.advanceTurn();
      } else {
        this.armDeadline(this.decisionMs(), () => this.turnExpired()); // fresh timer per decision
      }
      return true;
    }
    if (kind === 'stand') {
      hand.done = true;
      this.advanceTurn();
      return true;
    }
    if (kind === 'double') {
      if (hand.cards.length !== 2 || seat.chips < hand.bet) return false;
      seat.chips -= hand.bet;
      hand.bet *= 2;
      hand.doubled = true;
      hand.cards.push(this.draw());
      hand.done = true;
      hand.busted = handValue(hand.cards).total > 21;
      this.advanceTurn();
      return true;
    }
    if (kind === 'split') {
      const [a, b] = hand.cards;
      if (
        hand.cards.length !== 2 || seat.hands.length !== 1 ||
        seat.chips < hand.bet || cardValue(a) !== cardValue(b)
      ) return false;
      seat.chips -= hand.bet;
      const second = { cards: [b], bet: hand.bet, done: false, doubled: false, split: true, blackjack: false, busted: false };
      hand.cards = [a];
      hand.split = true;
      seat.hands.splice(seat.hands.indexOf(hand) + 1, 0, second);
      // One card to each hand; split aces get exactly one card each (done).
      const aces = cardValue(a) === 11;
      hand.cards.push(this.draw());
      second.cards.push(this.draw());
      if (aces) {
        hand.done = true;
        second.done = true;
      } else {
        // 21 or a bust right after the split card ends that hand.
        const { total } = handValue(hand.cards);
        if (total >= 21) {
          hand.done = true;
          hand.busted = total > 21;
        }
      }
      if (hand.done) this.advanceTurn();
      else this.armDeadline(this.decisionMs(), () => this.turnExpired()); // play continues on hand 1
      return true;
    }
    return false;
  }

  // ---------- dealer & settlement ----------

  dealerPlay() {
    this.turn = null;
    this.turnHand = null;
    this.cursor = -1;
    this.phase = 'dealer';
    const dealerMustHit = () => {
      const { total, soft } = handValue(this.dealer.cards);
      return total < 17 || (total === 17 && soft && this.settings.dealerHitsSoft17);
    };
    while (dealerMustHit()) this.dealer.cards.push(this.draw());
    this.settle();
  }

  settle() {
    const dTotal = handValue(this.dealer.cards).total;
    const dealerBJ = this.dealer.cards.length === 2 && dTotal === 21;
    const payout = this.settings.blackjackPays === '6:5' ? 1.2 : 1.5;
    for (const s of this.seats) {
      s.results = [];
      for (const h of s.hands) {
        if (!h.bet) continue; // sat out
        const pTotal = handValue(h.cards).total;
        // Natural = two cards making 21 on an unsplit hand.
        const pBJ = !h.split && h.cards.length === 2 && pTotal === 21;
        let outcome;
        let back = 0;
        if (h.busted) outcome = 'bust';
        else if (dealerBJ && !pBJ) outcome = 'lose';
        else if (pBJ && dealerBJ) { outcome = 'push'; back = h.bet; }
        else if (pBJ) { outcome = 'blackjack'; back = h.bet + Math.floor(h.bet * payout); }
        else if (dTotal > 21 || pTotal > dTotal) { outcome = 'win'; back = h.bet * 2; }
        else if (pTotal < dTotal) outcome = 'lose';
        else { outcome = 'push'; back = h.bet; }
        s.chips += back;
        s.results.push({ outcome, delta: back - h.bet });
      }
      this.chips.set(s.id, s.chips);
    }
    this.phase = 'roundEnd';
    this.turn = null;
    this.turnHand = null;
    this.cursor = -1;
    this.armDeadline(intermissionMs(this.settings.turnSeconds), () => this.afterRound());
  }

  afterRound() {
    if (this.roomEmpty()) return;
    const alive = this.ctx.players().filter((p) => (this.chips.get(p.id) ?? 0) > 0);
    if (this.round >= this.settings.rounds || alive.length === 0) return this.finishGame();
    this.startRound();
    this.ctx.sendViews();
  }

  finishGame() {
    this.timer.clear();
    const { entries, winners } = computeStandings(this.ctx.players(), (id) => this.chips.get(id));
    this.winners = winners;
    this.standings = entries;
    this.phase = 'over';
    this.ctx.sendViews(); // final views first…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- timers ----------

  decisionMs() {
    const t = this.settings.turnSeconds;
    return t > 0 ? t * 1000 : 0;
  }

  // Timer chains must not outlive the table: once the room empties the
  // session is dead (the manager has dropped it) and timers just stop.
  roomEmpty() {
    return this.ctx.players().length === 0;
  }

  // ---------- shoe ----------

  newShoe() {
    this.shoe = shuffle(buildDeck(this.settings.decks), this.rng);
  }

  draw() {
    if (this.shoe.length === 0) this.newShoe();
    return this.shoe.shift(); // deal from the top
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    if (this.phase === 'bet') {
      // Seat them straight away so they can bet this round.
      if (!this.chips.has(player.id)) this.chips.set(player.id, this.settings.startingChips);
      const chips = this.chips.get(player.id) ?? 0;
      if (chips > 0 && !this.seats.some((s) => s.id === player.id)) {
        this.seats.push({ id: player.id, chips, bet: null, hands: [], results: null, out: false });
      }
    }
    // play/dealer/roundEnd: they spectate and get a seat next round.
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Blackjack cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) {
        this.startRound();
        this.ctx.sendViews();
      }
      return;
    }
    if (this.phase === 'bet') {
      // No money in play yet — free the seat (they get it back on rejoin).
      this.seats = this.seats.filter((s) => s.id !== id);
      if (this.everyBetPlaced()) {
        this.deal();
        this.ctx.sendViews();
      }
      return;
    }
    // Cards are in play: the seat stays, their hands stand.
    const seat = this.seats.find((s) => s.id === id);
    if (seat) for (const h of seat.hands) h.done = true;
    if (this.phase === 'play' && this.turn === id) this.advanceTurn();
  }

  // ---------- views ----------

  // Per-player view. Players' cards are public; only the dealer's hole card
  // is masked (null) until the dealer plays. Recipient-specific bits: whether
  // they hold a seat this round.
  // Re-arm the decision/round timers a migration froze (see armDeadline).
  resume() {
    if (!(this.timer.deadline > Date.now())) return;
    if (this.phase === 'bet') this.timer.rearm(() => this.phase === 'bet', () => this.betExpired());
    else if (this.phase === 'play') this.timer.rearm(() => this.phase === 'play', () => this.turnExpired());
    else if (this.phase === 'roundEnd') this.timer.rearm(() => this.phase === 'roundEnd', () => this.afterRound());
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      round: this.round,
      totalRounds: this.settings.rounds,
      settings: { ...this.settings },
      turn: this.phase === 'play' ? this.turn : null,
      turnHand: this.phase === 'play' ? this.turnHand : null,
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    if (this.phase === 'over') {
      return { ...base, standings: this.standings, winners: this.winners };
    }

    const rosterIds = this.ctx.players().map((p) => p.id);
    const seatIds = new Set(this.seats.map((s) => s.id));
    const hideHole = this.phase === 'bet' || this.phase === 'play';
    const dealerCards = hideHole && this.dealer.cards.length
      ? [this.dealer.cards[0], null]
      : [...this.dealer.cards];
    return {
      ...base,
      seats: this.seats.map((s) => ({
        id: s.id,
        chips: s.chips,
        bet: s.bet,
        out: s.out,
        hands: s.hands.map((h) => ({
          cards: [...h.cards],
          bet: h.bet,
          total: h.cards.length ? handValue(h.cards).total : 0,
          soft: h.cards.length ? handValue(h.cards).soft : false,
          done: h.done,
          doubled: h.doubled,
          split: h.split,
          busted: h.busted,
          blackjack: h.blackjack,
        })),
        results: s.results,
      })),
      dealer: {
        cards: dealerCards,
        total: hideHole || this.dealer.cards.length === 0 ? null : handValue(this.dealer.cards).total,
      },
      spectators: rosterIds
        .filter((pid) => !seatIds.has(pid))
        .map((pid) => ({ id: pid, out: (this.chips.get(pid) ?? 0) <= 0 })),
      seated: seatIds.has(id),
      deadline: this.timer.deadline || undefined,
    };
  }
}
