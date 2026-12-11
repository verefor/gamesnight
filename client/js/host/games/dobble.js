// Dobble (Spot It!): five real-time symbol-race modes over a generated deck.
//
// The deck is a finite projective plane of order 7: 57 symbols, 57 cards,
// 8 symbols per card, and any two cards share EXACTLY one symbol. Symbols are
// emoji; cards are arrays of symbol ids. The host owns every bit of state —
// clients only send claims (a symbol id plus a mode-specific target) and the
// first valid claim in message order wins. A wrong claim locks the claimer
// out for a second so spam-clicking every symbol is pointless.
//
// Modes (the five official Dobble mini-games):
//   well   — everyone races their top card against the center card; winning
//            dumps your card onto the center pile. First empty pile wins.
//   tower  — winning takes the center card onto your pile (it becomes your
//            new top card). Most cards when the deck runs dry wins.
//   gift   — spot a match between ANOTHER player's card and the center card
//            and the center card is gifted onto their pile. Fewest cards wins.
//   catch  — a reference card plus one face-up card per player; grab matches
//            round after round. Most cards when the deck runs dry wins.
//   potato — everyone sees everyone's cards; matching yours against another
//            player's hands your whole pile to them. The last player holding
//            cards loses the round; fewest losses after N rounds wins.
//
// Leavers: in well/tower/gift their cards are buried back into the shared
// piles (shuffled into the deck) so play continues; in catch/potato the round
// is cancelled and re-dealt (a potato round lost to a leaver records nothing).

import { clampInt, shuffle, GameTimer, ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'dobble',
  name: 'Dobble',
  desc: 'Spot the one symbol two cards share — five modes: Well, Towering Inferno, Hot Potato, Poisoned Gift, Gotta Catch Them All.',
  category: 'action',
  minPlayers: 2,
  maxPlayers: 12,
};

// The 57 deck symbols. Any visually distinct emoji set works — ids matter,
// glyphs are only ever rendered (per-card ordering is shuffled at build time).
export const SYMBOLS = [
  '🐶', '🐱', '🐭', '🐰', '🦊', '🐻', '🐼', '🐨', '🐯', '🦁',
  '🐮', '🐷', '🐸', '🐔', '🐧', '🐦', '🦆', '🦅', '🦉', '🐴',
  '🦄', '🐝', '🐛', '🦋', '🐌', '🐞', '🕷️', '🦂', '🐢', '🐍',
  '🦎', '🐙', '🦀', '🐠', '🐬', '🐳', '🦈', '🐊', '🦓', '🦍',
  '🐘', '🦏', '🐫', '🦒', '🦔', '🦇', '🌵', '🌴', '🎄', '🍄',
  '🌸', '🌻', '🍀', '🍎', '🍌', '🍇', '🌈',
];

export const MODES = {
  well: 'The Well',
  tower: 'The Towering Inferno',
  gift: 'The Poisoned Gift',
  catch: 'Gotta Catch Them All',
  potato: 'Hot Potato',
};

export const DEFAULT_SETTINGS = {
  mode: 'well', // well | tower | gift | catch | potato
  potatoRounds: 3, // Hot Potato only: rounds played, fewest losses wins
};

export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.mode !== undefined && MODES[patch.mode]) out.mode = patch.mode;
  if (patch.potatoRounds !== undefined) out.potatoRounds = clampInt(patch.potatoRounds, 1, 10, prev.potatoRounds);
  return out;
}

// Build the order-7 projective plane: 49 affine points (x, y) mapped to
// symbol x*7+y, plus 8 points at infinity (one per slope, one for verticals).
// Cards are lines: 49 slope lines, 7 verticals and the line at infinity —
// 57 cards of 8 symbols where any two cards share exactly one symbol.
export function buildDobbleDeck(rng = Math.random) {
  const cards = [];
  const INF = 49; // infinity points are symbols 49..56
  for (let m = 0; m < 7; m++) {
    for (let b = 0; b < 7; b++) {
      const card = [];
      for (let x = 0; x < 7; x++) card.push(x * 7 + ((m * x + b) % 7));
      card.push(INF + m);
      cards.push(card);
    }
  }
  for (let c = 0; c < 7; c++) {
    const card = [];
    for (let y = 0; y < 7; y++) card.push(c * 7 + y);
    card.push(INF + 7);
    cards.push(card);
  }
  cards.push([49, 50, 51, 52, 53, 54, 55, 56]); // the line at infinity
  shuffle(cards, rng);
  for (const card of cards) shuffle(card, rng);
  return cards;
}

const LOCK_MS = 1000; // wrong-claim lockout
const INTERROUND_MS = 5000; // breather between catch/potato rounds
const DECK_SIZE = 57;

export function create(ctx) {
  const session = new Dobble(ctx, typeof ctx.rng === 'function' ? ctx.rng : Math.random);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Dobble {
  constructor(ctx, rng) {
    this.ctx = ctx;
    this.rng = rng;
    this.phase = 'settings'; // settings | play | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.mode = DEFAULT_SETTINGS.mode;
    this.seats = new Set(); // players dealt into the current game
    this.deck = [];
    this.piles = new Map(); // well/tower/gift: id -> [cards] (last = top)
    this.centerPile = []; // well: the dump pile (last = center card)
    this.drawPile = []; // tower/gift: undealt cards
    this.center = null; // the shared card every race is against
    this.periph = []; // catch: { owner, card } — one face-up card per seat
    this.taken = new Map(); // catch: id -> cards grabbed
    this.hands = new Map(); // potato: id -> [cards] (all visible)
    this.losses = new Map(); // potato: id -> rounds lost
    this.round = 0;
    this.roundsTotal = 0;
    this.roundsDone = 0;
    this.lockUntil = new Map(); // id -> epoch ms of lockout end
    this.timer = new GameTimer(); // fires the deal when a round breather ends
    this.breakUntil = 0; // epoch ms — between-rounds breather (catch/potato)
    this.lastEvent = '';
    this.names = new Map();
    this.standings = null;
    this.winners = [];
    this.unit = 'cards';
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'claim': return this.actionClaim(player, msg);
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    Object.assign(this.settings, clampSettings(patch, this.settings));
    return true;
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.readyGate.toggle(player.id);
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startGame();
    return true;
  }

  // ---------- deal ----------

  startGame() {
    const roster = this.ctx.players();
    for (const p of roster) this.names.set(p.id, p.name);
    this.seats = new Set(roster.map((p) => p.id));
    this.mode = this.settings.mode;
    this.deck = buildDobbleDeck(this.rng);
    this.piles = new Map();
    this.taken = new Map();
    this.losses = new Map();
    this.lockUntil = new Map();
    this.timer.clear();
    this.breakUntil = 0;
    this.centerPile = [];
    this.drawPile = [];
    this.periph = [];
    this.center = null;
    this.round = 0;
    this.roundsDone = 0;
    this.roundsTotal = clampInt(this.settings.potatoRounds, 1, 10, 3);
    this.lastEvent = '';
    this.phase = 'play';
    if (this.mode === 'well') {
      // The well gets a bottom card first (57 divides evenly by 3, so dealing
      // everything out would leave the center pile empty), then everyone gets
      // an equal stack and the remainder sinks on top.
      this.centerPile = [this.deck.pop()];
      const k = Math.floor(this.deck.length / this.seats.size);
      for (const id of this.seats) this.piles.set(id, this.deck.splice(0, k));
      this.centerPile.push(...this.deck);
      this.deck = [];
      this.center = [...this.centerPile[this.centerPile.length - 1]];
      this.lastEvent = 'Spot the symbol your card shares with the center card!';
    } else if (this.mode === 'tower' || this.mode === 'gift') {
      for (const id of this.seats) this.piles.set(id, [this.deck.pop()]);
      this.center = [...this.deck.pop()];
      this.lastEvent = this.mode === 'tower'
        ? 'Spot the symbol your card shares with the center card!'
        : 'Gift the center card onto an opponent — spot a match with THEIR card!';
    } else if (this.mode === 'catch') {
      this.nextRound();
    } else if (this.mode === 'potato') {
      this.round = 1;
      this.dealPotato();
    }
  }

  // Gotta Catch Them All: the reference card is never taken — at round end it
  // returns to the BOTTOM of the deck (Asmodee rules) and a fresh one is drawn.
  nextRound() {
    if (this.center) this.deck.unshift(this.center);
    this.center = null;
    if (this.deck.length < this.seats.size + 1) {
      return this.finish((id) => this.taken.get(id) ?? 0, { more: true, unit: 'cards' });
    }
    this.center = [...this.deck.pop()];
    // One face-up card per seat, dealt in seat order so each player owns one.
    const dealt = this.deck.splice(-this.seats.size);
    this.periph = [...this.seats].map((pid, i) => ({ owner: pid, card: [...dealt[i]] }));
    this.round += 1;
    this.lastEvent = `Round ${this.round} — grab a table card that matches the reference!`;
  }

  // Hot Potato: fresh shuffle, one card each, everything visible.
  dealPotato() {
    this.deck = buildDobbleDeck(this.rng);
    for (const id of this.seats) this.hands.set(id, [this.deck.pop()]);
    this.lastEvent = `Round ${this.round} — match your card against another player's to hand your pile over!`;
  }

  // ---------- claims ----------

  actionClaim(player, msg) {
    if (this.phase !== 'play') return false;
    if (this.breakUntil > Date.now()) return false; // between-rounds breather
    if (this.lockUntil.get(player.id) && this.lockUntil.get(player.id) > Date.now()) return false;
    const symbol = msg.symbol;
    if (!Number.isInteger(symbol) || symbol < 0 || symbol >= SYMBOLS.length) return false;
    let ok = false;
    switch (this.mode) {
      case 'well': ok = this.claimWell(player, symbol); break;
      case 'tower': ok = this.claimTower(player, symbol); break;
      case 'gift': ok = this.claimGift(player, symbol, msg.target); break;
      case 'catch': ok = this.claimCatch(player, symbol, msg.target); break;
      case 'potato': ok = this.claimPotato(player, symbol, msg.target); break;
    }
    if (ok) {
      this.lockUntil.delete(player.id);
    } else {
      this.lockUntil.set(player.id, Date.now() + LOCK_MS);
      this.lastEvent = `❌ ${this.name(player.id)} — no match there.`;
    }
    return true; // always resend views: the lockout must reach the claimer
  }

  topOf(id) {
    const pile = this.piles.get(id);
    return pile && pile.length ? pile[pile.length - 1] : null;
  }

  claimWell(player, symbol) {
    const pile = this.piles.get(player.id);
    if (!pile || !pile.length || !this.center) return false;
    const mine = pile[pile.length - 1];
    if (!mine.includes(symbol) || !this.center.includes(symbol)) return false;
    const card = pile.pop();
    this.centerPile.push(card);
    this.center = [...card];
    this.lastEvent = `⚡ ${this.name(player.id)} spots it — onto the pile!`;
    if (!pile.length) {
      this.lastEvent = `🌊 ${this.name(player.id)} empties their hand — The Well is won!`;
      this.finish((id) => this.piles.get(id)?.length ?? 0, { more: false, unit: 'cards left' });
    }
    return true;
  }

  claimTower(player, symbol) {
    const pile = this.piles.get(player.id);
    if (!pile || !pile.length || !this.center) return false;
    if (!pile[pile.length - 1].includes(symbol) || !this.center.includes(symbol)) return false;
    pile.push(this.center); // the won card becomes the player's new top card
    this.lastEvent = `🏰 ${this.name(player.id)} takes the center card!`;
    if (this.deck.length) {
      this.center = [...this.deck.pop()];
    } else {
      this.center = null;
      this.lastEvent = `🏰 ${this.name(player.id)} takes the last card — deck is dry!`;
      this.finish((id) => this.piles.get(id)?.length ?? 0, { more: true, unit: 'cards' });
    }
    return true;
  }

  claimGift(player, symbol, target) {
    if (!this.center) return false;
    if (typeof target !== 'string' || target === player.id || !this.seats.has(target)) return false;
    const pile = this.piles.get(target);
    if (!pile || !pile.length) return false;
    if (!pile[pile.length - 1].includes(symbol) || !this.center.includes(symbol)) return false;
    pile.push(this.center); // the gift lands on the target's pile
    this.lastEvent = `🎁 ${this.name(player.id)} gifts a card to ${this.name(target)}!`;
    if (this.deck.length) {
      this.center = [...this.deck.pop()];
    } else {
      this.center = null;
      this.lastEvent = '🎁 The deck is dry — fewest cards wins.';
      this.finish((id) => this.piles.get(id)?.length ?? 0, { more: false, unit: 'cards' });
    }
    return true;
  }

  claimCatch(player, symbol, target) {
    if (!this.center) return false;
    const idx = Math.round(Number(target));
    if (!Number.isInteger(idx) || idx < 0 || idx >= this.periph.length) return false;
    const card = this.periph[idx].card;
    if (!card.includes(symbol) || !this.center.includes(symbol)) return false;
    this.periph.splice(idx, 1);
    this.taken.set(player.id, (this.taken.get(player.id) ?? 0) + 1);
    this.lastEvent = `🧲 ${this.name(player.id)} grabs a card!`;
    if (!this.periph.length) {
      this.lastEvent = `🧲 ${this.name(player.id)} grabs the last card — round ${this.round} done!`;
      this.armBreak();
    }
    return true;
  }

  claimPotato(player, symbol, target) {
    const mine = this.hands.get(player.id);
    if (!mine || !mine.length) return false;
    if (typeof target !== 'string' || target === player.id || !this.seats.has(target)) return false;
    const theirs = this.hands.get(target);
    if (!theirs || !theirs.length) return false;
    if (!mine.some((c) => c.includes(symbol)) || !theirs.some((c) => c.includes(symbol))) return false;
    theirs.push(...mine); // your whole pile goes to them
    this.hands.set(player.id, []);
    this.lastEvent = `🥔 ${this.name(player.id)} hands their pile to ${this.name(target)}!`;
    this.checkPotatoRound();
    return true;
  }

  // A potato round ends when at most one player holds cards — that player
  // loses the round. Nobody loses when the last holder is forced by a leaver.
  checkPotatoRound() {
    const holders = [...this.seats].filter((id) => (this.hands.get(id) ?? []).length > 0);
    if (holders.length > 1) return;
    if (holders.length === 1) {
      this.losses.set(holders[0], (this.losses.get(holders[0]) ?? 0) + 1);
      this.roundsDone += 1;
      this.lastEvent = `🥔 ${this.name(holders[0])} is stuck holding the cards — loses the round!`;
    }
    if (this.roundsDone >= this.roundsTotal) {
      this.finish((id) => this.losses.get(id) ?? 0, { more: false, unit: 'losses' });
    } else {
      this.armBreak(); // the next round number + deal land when the breather ends
    }
  }

  // Between catch/potato rounds: a short breather so the fresh deal doesn't
  // blindside players. Claims are ignored until it ends.
  armBreak() {
    if (this.ctx.noTimer) return this.endBreak(); // tests drive rounds directly
    this.breakUntil = Date.now() + INTERROUND_MS;
    this.timer.arm(INTERROUND_MS, () => this.phase === 'play' && this.breakUntil > 0, () => this.endBreak());
  }

  endBreak() {
    this.breakUntil = 0;
    this.timer.clear();
    if (this.phase !== 'play') return;
    if (this.mode === 'catch') {
      this.nextRound(); // redeal — or finish when the deck is short
    } else if (this.mode === 'potato') {
      this.round += 1;
      this.dealPotato();
    }
    this.ctx.sendViews();
  }

  // Re-arm the breather a host migration froze: the raw timeout died with
  // the old host's tab, the deadline survived the snapshot. An expired
  // deadline fires immediately (delay 0, phase-guarded).
  resume() {
    if (this.phase === 'play' && this.breakUntil > 0) {
      this.timer.rearm(() => this.phase === 'play' && this.breakUntil > 0, () => this.endBreak());
    }
  }

  // ---------- end ----------

  // scoreOf per seat; more=true → highest wins (else lowest). Ties share a
  // place and the win. Entries use `chips` so the shared standings list
  // component renders them unchanged.
  finish(scoreOf, { more, unit }) {
    const entries = [...this.seats].map((id) => ({ id, value: scoreOf(id) ?? 0 }));
    entries.sort((a, b) => (more ? b.value - a.value : a.value - b.value));
    let place = 0;
    entries.forEach((e, i) => {
      if (i === 0 || e.value !== entries[i - 1].value) place = i + 1;
      e.place = place;
    });
    const best = entries.length ? entries[0].value : 0;
    this.standings = entries.map(({ id, value, place }) => ({ id, chips: value, place }));
    this.winners = entries.filter((e) => e.value === best).map((e) => e.id);
    this.unit = unit;
    this.lastEvent = '';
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
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) {
        this.startGame();
        this.ctx.sendViews();
      }
      return;
    }
    this.seats.delete(id);
    this.lockUntil.delete(id);
    if (this.seats.size < 2) return this.ctx.abort('Dobble cancelled — not enough players.');
    if (this.mode === 'well') {
      const pile = this.piles.get(id);
      if (pile && pile.length) this.centerPile.unshift(...pile); // sink to the bottom of the well
      this.piles.delete(id);
      this.lastEvent = `${this.name(id)} left — their cards sink to the bottom of the well.`;
    } else if (this.mode === 'tower' || this.mode === 'gift') {
      const pile = this.piles.get(id);
      if (pile && pile.length) {
        this.deck.unshift(...pile);
        shuffle(this.deck, this.rng);
      }
      this.piles.delete(id);
      this.lastEvent = `${this.name(id)} left — their cards return to the deck.`;
    } else if (this.mode === 'catch') {
      // Cancel the round: table cards go back into the deck and it re-deals
      // (nextRound recycles the reference card itself). Mid-breather, the
      // breather's end does the redeal — dealing here too would double-deal.
      if (this.periph.length) this.deck.push(...this.periph.map((p) => p.card));
      this.periph = [];
      shuffle(this.deck, this.rng);
      if (!this.breakUntil) this.nextRound();
    } else if (this.mode === 'potato') {
      this.hands.delete(id); // their cards leave play; the round re-deals
      if (!this.breakUntil) this.dealPotato(); // mid-breather: the end re-deals
    }
  }

  // ---------- views ----------

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      mode: this.mode,
      settings: { ...this.settings },
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    if (this.phase === 'over') {
      return { ...base, standings: this.standings, winners: this.winners, unit: this.unit };
    }
    const showTops = this.mode === 'well' || this.mode === 'tower' || this.mode === 'gift';
    return {
      ...base,
      symbols: [...SYMBOLS],
      deck: this.mode === 'well' ? this.centerPile.length : this.deck.length,
      lastEvent: this.lastEvent,
      lockedMs: Math.max(0, (this.lockUntil.get(id) ?? 0) - Date.now()),
      breakMs: Math.max(0, this.breakUntil - Date.now()),
      center: this.center ? [...this.center] : null,
      periph: this.mode === 'catch' ? this.periph.map((p) => ({ owner: p.owner, card: [...p.card] })) : undefined,
      round: this.round || undefined,
      roundsTotal: this.mode === 'potato' ? this.roundsTotal : undefined,
      players: [...this.seats].map((pid) => ({
        id: pid,
        cards: this.mode === 'catch' ? (this.taken.get(pid) ?? 0)
          : this.mode === 'potato' ? (this.hands.get(pid)?.length ?? 0)
          : (this.piles.get(pid)?.length ?? 0),
        top: showTops && this.topOf(pid) ? [...this.topOf(pid)] : undefined,
        hand: this.mode === 'potato' ? (this.hands.get(pid) ?? []).map((c) => [...c]) : undefined,
        taken: this.mode === 'catch' ? (this.taken.get(pid) ?? 0) : undefined,
        losses: this.mode === 'potato' ? (this.losses.get(pid) ?? 0) : undefined,
      })),
      spectators: [...this.ctx.players()].filter((p) => !this.seats.has(p.id)).map((p) => ({ id: p.id })),
      // Every seated player races at once while the round is live.
      turn: this.phase === 'play' ? [...this.seats] : null,
    };
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }
}
