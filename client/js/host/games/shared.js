// Shared helpers for game modules (server side). Keep game-specific logic in
// the game's own file; only genuinely reusable pieces go here.

// Normalize a secret word/phrase: uppercase A-Z, spaces, hyphens, apostrophes.
// Collapses whitespace, strips everything else. Returns null unless the result
// is 2–24 chars with at least two letters.
export function sanitizeSecretWord(raw) {
  if (typeof raw !== 'string') return null;
  const word = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z '\-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (word.length < 2 || word.length > 24) return null;
  if ((word.match(/[A-Z]/g) || []).length < 2) return null;
  return word;
}

export function pickRandom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

// ---------- numbers & settings ----------

// Parse and clamp to [lo, hi]; non-numbers fall back. Round-numbered settings
// (chips, bets, decks, …) all funnel through here before entering game state.
export function clampInt(v, lo, hi, fallback) {
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
}

// ---------- cards & decks ----------

export const SUITS = ['S', 'H', 'D', 'C'];
export const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

// `decks` full 52-card decks as card codes ('AS', '10H', …).
export function buildDeck(decks = 1) {
  const cards = [];
  for (let d = 0; d < decks; d++) for (const s of SUITS) for (const r of RANKS) cards.push(r + s);
  return cards;
}

// Fisher–Yates, in place; pass a deterministic rng in tests.
export function shuffle(cards, rng = Math.random) {
  for (let i = cards.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [cards[i], cards[j]] = [cards[j], cards[i]];
  }
  return cards;
}

// ---------- timers ----------

// One armed game timer at a time (the current phase's deadline). `samePhase`
// is checked at fire time so a timer that outlives its phase is a no-op.
// Timers never hold the process open (unref) — a dying room must not be kept
// alive by its own countdown.
export class GameTimer {
  constructor() {
    this.deadline = 0; // epoch ms, 0 = nothing armed
    this.handle = null;
  }

  arm(ms, samePhase, fn) {
    this.clear();
    if (ms <= 0) {
      this.deadline = 0;
      return;
    }
    this.deadline = Date.now() + ms;
    this.handle = setTimeout(() => {
      this.handle = null;
      if (samePhase()) fn();
    }, ms);
    this.handle.unref?.();
  }

  clear() {
    if (this.handle) clearTimeout(this.handle);
    this.handle = null;
    this.deadline = 0; // deadline must mean "a timer is armed", not "was armed at some point"
  }

  // Re-arm from a restored snapshot's deadline. The original arm() closures
  // died with the departed host's tab, so the game supplies fresh ones —
  // conditions are phase-based, so a timer whose moment passed while the
  // host was gone fires immediately (delay 0): a deadline that expired
  // mid-migration must still resolve the phase it belongs to, or the game
  // stalls forever (an AFK turn, a round clock that never runs out).
  rearm(samePhase, fn) {
    const deadline = this.deadline; // capture before clear() resets it
    this.clear();
    if (!(deadline > 0) || typeof fn !== 'function') return false;
    this.deadline = deadline;
    this.handle = setTimeout(() => {
      this.handle = null;
      if (samePhase()) fn();
    }, Math.max(0, this.deadline - Date.now()));
    this.handle.unref?.();
    return true;
  }
}

// ---------- settings-phase ready gate ----------

// The "configure the table, then everyone readies up" flow shared by the
// table games. Toggling is the whole API; the game decides what allReady
// triggers (usually the first round/hand).
export class ReadyGate {
  constructor() {
    this.ready = new Map(); // playerId -> true
  }

  toggle(id) {
    if (this.ready.has(id)) this.ready.delete(id);
    else this.ready.set(id, true);
  }

  drop(id) {
    this.ready.delete(id);
  }

  // Reset the gate entirely (a new round's gate starts empty).
  clear() {
    this.ready.clear();
  }

  isReady(id) {
    return this.ready.has(id);
  }

  // Everyone in `ids` must have readied (and there must be someone).
  allReady(ids) {
    return ids.length > 0 && ids.every((id) => this.ready.get(id));
  }

  toObject() {
    return Object.fromEntries(this.ready);
  }
}

// ---------- end-of-game standings ----------

// Sort players by chips and assign 1-based places; ties share a place.
// Winners = everyone holding the top stack, unless that stack is 0 (the
// "everyone busted" case — the house wins, nobody does).
export function computeStandings(players, chipsOf) {
  const entries = players.map((p) => ({ id: p.id, chips: chipsOf(p.id) ?? 0 }));
  entries.sort((a, b) => b.chips - a.chips);
  let place = 0;
  entries.forEach((e, i) => {
    if (i === 0 || e.chips < entries[i - 1].chips) place = i + 1;
    e.place = place;
  });
  const top = entries.length ? entries[0].chips : 0;
  const winners = top > 0 ? entries.filter((e) => e.chips === top).map((e) => e.id) : [];
  return { entries, winners };
}

// Intermission between rounds/hands: a short fixed breather, stretched to at
// least one turn-length when timers are long (people may still be reading).
export function intermissionMs(turnSeconds, base = 7000) {
  if (turnSeconds <= 0) return base;
  return Math.max(2500, Math.min(base, turnSeconds * 1000));
}
