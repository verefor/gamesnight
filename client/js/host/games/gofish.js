// Go Fish: the classic ask-and-draw game. Everyone gets a hand; on your turn
// you ask one opponent for one rank you already hold — if they have any cards
// of that rank they must hand over all of them and you go again; otherwise you
// "go fish", drawing from the deck. Collecting bookSize cards of a rank lays
// a book (public). Most books when play ends wins.
//
// On launch there is a settings page (phase 'settings') where any player can
// configure the table — book size (four-of-a-kind or pairs), hand size and the
// turn timer. When everyone is ready the cards are dealt.
//
// Privacy: hands are private. A player's view contains their own cards only;
// everyone else shows a card count. Books and the deck size are public, and a
// laid book's cards go out face up.
//
// Play flow: settings → play (turns rotate; successful asks and fished cards
// keep the turn) → over. The game ends when every book is made, or when the
// deck is dry and a full round of asks moves no cards (stall guard). Leavers'
// cards return to the deck so every book can still be completed.
//
// Tests can inject a fixed deck via `create(ctx)` with `ctx.deck` (the draw
// pile, dealt as-is: one card per player per pass) and `ctx.rng` (also drives
// the AFK auto-ask).

import { snapshotSession, restoreSession } from '../session-snapshot.js';
import {
  RANKS, clampInt, buildDeck, shuffle, GameTimer, ReadyGate, computeStandings,
} from './shared.js';

export const meta = {
  id: 'gofish',
  name: 'Go Fish',
  desc: 'Ask opponents for ranks to complete books. Most books when the deck runs dry wins.',
  category: 'card',
  minPlayers: 2,
  maxPlayers: 6,
};

export const DEFAULT_SETTINGS = {
  bookSize: 4, // cards of a rank that make a book: 4 (classic) or 2 (pairs)
  handSize: 7, // cards dealt to each player at the start
  turnSeconds: 30, // per-turn timer; 0 = off
};

// Validate a partial settings patch (never trust the client); only sane
// fields come back. bookSize is restricted to the two real rule variants.
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.bookSize !== undefined) {
    const n = Math.round(Number(patch.bookSize));
    out.bookSize = n === 2 || n === 4 ? n : prev.bookSize;
  }
  if (patch.handSize !== undefined) out.handSize = clampInt(patch.handSize, 3, 10, prev.handSize);
  if (patch.turnSeconds !== undefined) out.turnSeconds = clampInt(patch.turnSeconds, 0, 300, prev.turnSeconds);
  return out;
}

// '10H' → '10', 'AS' → 'A'
export function rankOf(code) {
  return code.slice(0, -1);
}

const SINGULAR = {
  A: 'Ace', 2: 'Two', 3: 'Three', 4: 'Four', 5: 'Five', 6: 'Six', 7: 'Seven',
  8: 'Eight', 9: 'Nine', 10: 'Ten', J: 'Jack', Q: 'Queen', K: 'King',
};
const PLURAL = {
  A: 'Aces', 2: 'Twos', 3: 'Threes', 4: 'Fours', 5: 'Fives', 6: 'Sixes', 7: 'Sevens',
  8: 'Eights', 9: 'Nines', 10: 'Tens', J: 'Jacks', Q: 'Queens', K: 'Kings',
};

export function rankName(rank) {
  return PLURAL[rank] || `${rank}s`;
}

// "2 Sevens" / "1 Ace" for log lines.
export function rankLabel(rank, n) {
  return `${n} ${n === 1 ? SINGULAR[rank] || rank : rankName(rank)}`;
}

// Sort for display: rank order first, then suit.
function handSort(a, b) {
  const ra = RANKS.indexOf(rankOf(a));
  const rb = RANKS.indexOf(rankOf(b));
  return ra - rb || a.slice(-1).localeCompare(b.slice(-1));
}

export function create(ctx) {
  const session = new GoFish(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class GoFish {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | play | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.pendingDeck = Array.isArray(ctx.deck) ? [...ctx.deck] : null; // tests
    this.deck = []; // the draw pile
    this.order = []; // seating order (player ids at deal time)
    this.hands = new Map(); // playerId -> [card codes]
    this.books = new Map(); // playerId -> laid books, each an array of card codes
    this.drawn = new Map(); // playerId -> codes just drawn (raised in their hand)
    this.done = new Set(); // players out of cards with nothing left to draw
    this.turnIdx = -1; // index into order of the player deciding
    this.turn = null; // player id whose turn it is (drives roster badge)
    this.quietTurns = 0; // dry-deck asks in a row with no card moving (stall guard)
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for leavers' log lines)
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
      case 'ask': return this.actionAsk(player, msg);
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

  // ---------- deal ----------

  startGame() {
    const roster = this.ctx.players();
    const n = roster.length;
    this.log = [];
    this.order = roster.map((p) => p.id);
    this.done = new Set();
    this.hands = new Map();
    this.books = new Map();
    for (const p of roster) {
      this.names.set(p.id, p.name);
      this.hands.set(p.id, []);
      this.books.set(p.id, []);
    }
    this.drawn = new Map();
    this.deck = this.pendingDeck ? [...this.pendingDeck] : shuffle(buildDeck(1), this.rng);
    // Large tables deal fewer cards so the deck never runs bone dry at the deal.
    const per = Math.min(this.settings.handSize, Math.floor(52 / n));
    for (let i = 0; i < per; i++) {
      for (const id of this.order) this.hands.get(id).push(this.draw());
    }
    for (const id of this.order) this.layBooks(id); // books dealt complete go down at once
    this.quietTurns = 0;
    this.addLog(`Cards dealt — ${this.deck.length} left in the deck. ${this.name(this.order[0])} goes first.`);
    this.phase = 'play';
    this.turnIdx = n - 1;
    this.turn = null;
    this.nextTurn(n - 1); // seats the first player
  }

  draw() {
    return this.deck.length ? this.deck.shift() : null;
  }

  // ---------- turns ----------

  // Seat the turn at the next player (scanning after fromIdx) who can act;
  // restock empty hands on the way. Nobody left able to act → game over.
  nextTurn(fromIdx) {
    if (this.phase !== 'play') return; // a book may just have ended the game
    const n = this.order.length;
    for (let i = 1; i <= n; i++) {
      const idx = (fromIdx + i) % n;
      const pid = this.order[idx];
      if (this.done.has(pid)) continue;
      if (!this.ensureHand(pid)) continue; // just went out — keep scanning
      this.turnIdx = idx;
      this.turn = pid;
      this.armTimer();
      return;
    }
    this.endGame();
  }

  // A player with no cards draws one from the deck; with a dry deck they
  // are done. Returns false when the player is out of the game.
  ensureHand(id) {
    if ((this.hands.get(id) ?? []).length > 0) return true;
    if (this.deck.length === 0) {
      this.done.add(id);
      this.addLog(`${this.name(id)} is out of cards.`);
      return false;
    }
    const card = this.draw();
    this.hands.get(id).push(card);
    this.drawn.set(id, [card]); // raised in their hand until they next act
    this.addLog(`${this.name(id)} restocks from the deck.`);
    return true;
  }

  // The same player goes again (a successful ask or a fished card).
  keepTurn() {
    if (this.phase !== 'play') return;
    const pid = this.turn;
    if (!this.ensureHand(pid)) return this.nextTurn(this.turnIdx);
    this.armTimer();
  }

  actionAsk(player, msg) {
    if (this.phase !== 'play' || this.turn !== player.id) return false;
    const rank = typeof msg.rank === 'string' ? msg.rank.toUpperCase() : null;
    if (!rank || !RANKS.includes(rank)) return false;
    const hand = this.hands.get(player.id) ?? [];
    if (!hand.some((c) => rankOf(c) === rank)) return false; // you can only ask for ranks you hold
    const targetId = msg.player;
    if (
      typeof targetId !== 'string' || targetId === player.id ||
      !this.order.includes(targetId) || this.done.has(targetId)
    ) return false;
    this.performAsk(player.id, targetId, rank);
    return true;
  }

  performAsk(askerId, targetId, rank) {
    this.drawn.delete(askerId); // their last draw has been seen and acted on
    const hand = this.hands.get(askerId);
    const target = this.hands.get(targetId) ?? [];
    const caught = target.filter((c) => rankOf(c) === rank);
    if (caught.length > 0) {
      this.hands.set(targetId, target.filter((c) => rankOf(c) !== rank));
      hand.push(...caught);
      this.quietTurns = 0;
      this.addLog(`${this.name(askerId)} took ${rankLabel(rank, caught.length)} from ${this.name(targetId)}.`);
      this.layBooks(askerId);
      return this.keepTurn(); // a hit goes again
    }
    this.addLog(`${this.name(askerId)} asked ${this.name(targetId)} for ${rankName(rank)} — go fish!`);
    const card = this.draw();
    if (card) {
      hand.push(card);
      this.drawn.set(askerId, [card]); // raised until their next ask
    }
    if (card && rankOf(card) === rank) {
      this.quietTurns = 0;
      this.addLog(`${this.name(askerId)} fished the card they asked for — go again!`);
      this.layBooks(askerId);
      return this.keepTurn();
    }
    if (card) {
      this.quietTurns = 0; // fresh card, fresh information
      this.addLog(`${this.name(askerId)} drew from the deck.`);
      this.layBooks(askerId); // the draw itself may complete a book
    } else {
      // Dry deck: nothing moves — a full round of empty asks ends the game.
      this.quietTurns += 1;
      this.addLog('The deck is empty.');
      if (this.quietTurns >= this.activeCount()) return this.endGame();
    }
    this.nextTurn(this.turnIdx);
  }

  // Lay down every complete book in a hand (called after every acquisition;
  // dealt books come down in startGame).
  layBooks(id) {
    const size = this.settings.bookSize;
    for (;;) {
      const hand = this.hands.get(id);
      const counts = new Map();
      for (const c of hand) {
        const r = rankOf(c);
        counts.set(r, (counts.get(r) || 0) + 1);
      }
      const rank = [...counts.entries()].find(([, n]) => n >= size)?.[0];
      if (rank === undefined) break;
      let need = size;
      const book = [];
      for (let i = hand.length - 1; i >= 0 && need > 0; i--) {
        if (rankOf(hand[i]) === rank) {
          book.unshift(hand[i]);
          hand.splice(i, 1);
          need -= 1;
        }
      }
      const laid = this.books.get(id);
      if (Array.isArray(laid)) laid.push(book);
      else this.books.set(id, [book]);
      this.addLog(`${this.name(id)} completed a book of ${rankName(rank)}.`);
    }
    // A drawn card that just booked away is no longer new in the hand.
    const drawn = this.drawn.get(id);
    if (drawn) {
      const keep = drawn.filter((c) => this.hands.get(id).includes(c));
      if (keep.length) this.drawn.set(id, keep);
      else this.drawn.delete(id);
    }
    if (this.totalBooks() >= 52 / this.settings.bookSize) this.endGame();
  }

  activeCount() {
    return this.order.filter((pid) => !this.done.has(pid)).length;
  }

  totalBooks() {
    let sum = 0;
    for (const laid of this.books.values()) sum += laid.length;
    return sum;
  }

  // ---------- timers ----------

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

  // AFK players auto-ask: a random rank they hold from a random opponent.
  turnExpired() {
    if (this.roomEmpty() || this.phase !== 'play') return;
    const id = this.turn;
    if (id === null || !this.order.includes(id)) return;
    if ((this.hands.get(id) ?? []).length === 0) {
      if (!this.ensureHand(id)) return this.nextTurn(this.turnIdx); // may end the game
      if (this.phase !== 'play') return;
    }
    const targets = this.order.filter((pid) => pid !== id && !this.done.has(pid));
    if (targets.length === 0) return this.endGame();
    const hand = this.hands.get(id);
    const rank = rankOf(hand[Math.floor(this.rng() * hand.length)]);
    const target = targets[Math.floor(this.rng() * targets.length)];
    this.performAsk(id, target, rank);
    this.ctx.sendViews();
  }

  roomEmpty() {
    return this.ctx.players().length === 0;
  }

  // ---------- end ----------

  endGame() {
    if (this.phase === 'over') return;
    this.timer.clear();
    this.turn = null;
    const { entries, winners } = computeStandings(this.ctx.players(), (pid) => (this.books.get(pid) ?? []).length);
    this.standings = entries;
    this.winners = winners;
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
      return this.ctx.abort('Go Fish cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) {
        this.startGame();
        this.ctx.sendViews();
      }
      return;
    }
    // Their cards return to the deck (shuffled in) so books stay completable.
    const hand = this.hands.get(id);
    if (hand && hand.length) {
      this.deck.push(...hand);
      shuffle(this.deck, this.rng);
      this.hands.set(id, []);
    }
    this.drawn.delete(id);
    this.done.add(id);
    if (this.turn === id) {
      this.timer.clear();
      this.turn = null;
      this.nextTurn(this.turnIdx);
      this.ctx.sendViews();
    }
  }

  // ---------- views ----------

  // Per-player view. Hands are private: only the recipient's own cards are
  // sent — everyone else appears as a card count. The deck stays a count;
  // laid books are public and go out face up, as does the last drawn card.
  // Re-arm the turn timer a migration froze.
  resume() {
    if (this.phase === 'play' && this.timer.deadline > Date.now()) {
      const id = this.turn;
      this.timer.rearm(() => this.phase === 'play' && this.turn === id, () => this.turnExpired());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
      turn: this.phase === 'play' ? this.turn : null,
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    if (this.phase === 'over') {
      return { ...base, standings: this.standings, winners: this.winners };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const inGame = new Set(this.order);
    const hand = [...(this.hands.get(id) ?? [])].sort(handSort);
    return {
      ...base,
      deck: this.deck.length,
      totalBooks: 52 / this.settings.bookSize,
      booksMade: this.totalBooks(),
      hand,
      drawn: (this.drawn.get(id) ?? []).filter((c) => hand.includes(c)),
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        cards: this.hands.get(pid)?.length ?? 0,
        books: (this.books.get(pid) ?? []).length,
        bookCards: this.books.get(pid) ?? [],
        out: this.done.has(pid),
      })),
      log: this.log.slice(-8),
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
