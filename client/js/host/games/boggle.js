// Boggle: everyone hunts words on the same shared 4×4 letter grid. Click
// adjacent tiles to spell a word and submit it before the timer runs out —
// longer words score more, and any word found by two or more players scores
// nothing for anyone (classic Boggle rules).
//
// The server validates that the submitted path really walks the grid
// (adjacent cells, no tile reuse, ≥3 letters) and derives the word from the
// path itself — clients never send the word, only the tiles. The word must
// also exist in the built-in dictionary (Oxford 3000, data/dictionary.txt);
// misses get a warn message and are not scored.
import { dictionarySet } from '../data.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import { shuffle, GameTimer } from './shared.js';

export const meta = {
  id: 'boggle',
  name: 'Boggle',
  desc: 'Race the clock to find words on a shared 4×4 letter grid — adjacent tiles only.',
  category: 'word',
  minPlayers: 2,
  maxPlayers: 12,
};

const SIZE = 4;
const CELLS = SIZE * SIZE;
const ROUND_MS = 3 * 60 * 1000;

// The classic 1976 English dice. One face is 'Qu' — it plays as two letters.
const DICE = [
  ['A', 'A', 'E', 'E', 'G', 'N'], ['A', 'B', 'B', 'J', 'O', 'O'],
  ['A', 'C', 'H', 'O', 'P', 'S'], ['A', 'F', 'F', 'K', 'P', 'S'],
  ['A', 'O', 'O', 'T', 'T', 'W'], ['C', 'I', 'M', 'O', 'T', 'U'],
  ['D', 'E', 'I', 'L', 'R', 'X'], ['D', 'E', 'L', 'R', 'V', 'Y'],
  ['D', 'I', 'S', 'T', 'T', 'Y'], ['E', 'E', 'G', 'H', 'N', 'W'],
  ['E', 'E', 'I', 'N', 'S', 'U'], ['E', 'H', 'R', 'T', 'V', 'W'],
  ['E', 'I', 'O', 'S', 'S', 'T'], ['E', 'L', 'R', 'T', 'T', 'Y'],
  ['H', 'I', 'M', 'N', 'U', 'Qu'], ['H', 'L', 'N', 'N', 'R', 'Z'],
];

// Points per word by letter count (Qu counts as two letters). Classic table:
// 3–4 → 1, 5 → 2, 6 → 3, 7 → 5, 8+ → 11.
export function wordScore(word) {
  if (word.length <= 4) return 1;
  if (word.length === 5) return 2;
  if (word.length === 6) return 3;
  if (word.length === 7) return 5;
  return 11;
}

// Static word list: a compiled English dictionary — the Oxford 3000
// (American English) merged with the Google top-10k word list and the dwyl
// english-words list — filtered to pure A–Z words of 3+ letters, one per
// line, UPPERCASE (see client/data/dictionary.txt). Loaded at host start by
// host/data.js; submissions are checked against it verbatim.
export function isValidWord(word) {
  return dictionarySet().has(word);
}

export function create(ctx) {
  const session = new Boggle(ctx, typeof ctx.rng === 'function' ? ctx.rng : Math.random);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

function adjacent(a, b) {
  const ax = a % SIZE;
  const ay = Math.floor(a / SIZE);
  const bx = b % SIZE;
  const by = Math.floor(b / SIZE);
  return a !== b && Math.abs(ax - bx) <= 1 && Math.abs(ay - by) <= 1;
}

class Boggle {
  constructor(ctx, rng) {
    this.ctx = ctx;
    this.rng = rng;
    this.phase = 'play';
    this.grid = [];          // 16 cells, row-major; 'QU' is one cell
    this.found = new Map();  // playerId -> Set of words (a player's list is unique)
    this.timer = new GameTimer();
    this.result = null;
  }

  start() {
    // Roll the dice: a random permutation of the 16 dice, one random face each.
    const dice = shuffle(DICE.map((_, i) => i), this.rng);
    this.grid = dice.map((d) => {
      const faces = DICE[d];
      return faces[Math.floor(this.rng() * faces.length)].toUpperCase(); // 'Qu' → 'QU'
    });
    for (const p of this.ctx.players()) this.found.set(p.id, new Set());
    if (!this.ctx.noTimer) {
      this.timer.arm(ROUND_MS, () => this.phase === 'play', () => this.finish());
    }
    this.ctx.sendViews();
  }

  action(player, msg) {
    if (msg.action !== 'submit') return false;
    return this.actionSubmit(player, msg);
  }

  actionSubmit(player, msg) {
    if (this.phase !== 'play') return false;
    const mine = this.found.get(player.id);
    if (!mine) return false;
    const path = Array.isArray(msg.path) ? msg.path : [];
    if (path.length < 2 || path.length > CELLS) return false;
    const seen = new Set();
    for (let i = 0; i < path.length; i++) {
      const cell = path[i];
      if (!Number.isInteger(cell) || cell < 0 || cell >= CELLS) return false;
      if (seen.has(cell)) return false;
      if (i > 0 && !adjacent(path[i - 1], cell)) return false;
      seen.add(cell);
    }
    // The word is read off the grid along the path — never taken from the client.
    const word = path.map((i) => this.grid[i] || '').join('');
    if (word.length < 3) return false;
    if (!dictionarySet().has(word)) {
      this.ctx.sendTo(player.id, {
        t: 'warn',
        message: `${word} is not in the word list.`,
      });
      return false;
    }
    if (mine.has(word)) return false; // same player, same word: a no-op
    mine.add(word);
    return true;
  }

  finish() {
    if (this.phase !== 'play') return;
    this.phase = 'over';
    this.timer.clear();
    // Classic rule: a word found by more than one player scores 0 for everyone.
    const totals = new Map();
    for (const words of this.found.values()) {
      for (const w of words) totals.set(w, (totals.get(w) || 0) + 1);
    }
    const entries = [...this.found.entries()].map(([id, words]) => {
      let score = 0;
      const scored = [...words].sort().map((w) => {
        const dup = (totals.get(w) || 0) > 1;
        const pts = dup ? 0 : wordScore(w);
        score += pts;
        return { word: w, score: pts, dup };
      });
      return { id, score, words: scored };
    });
    entries.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    let place = 0;
    entries.forEach((e, i) => {
      if (i === 0 || e.score < entries[i - 1].score) place = i + 1;
      e.place = place;
    });
    const top = entries.length ? entries[0].score : 0;
    this.result = {
      entries,
      winners: top > 0 ? entries.filter((e) => e.score === top).map((e) => e.id) : [],
    };
    this.ctx.sendViews(); // final views (results included) before ending
    this.ctx.end();
  }

  playerJoined(player) {
    if (this.phase === 'over') return;
    // Mid-round joiners can start hunting right away.
    if (!this.found.has(player.id)) this.found.set(player.id, new Set());
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    this.found.delete(id); // their words leave with them
    if (this.found.size === 0) {
      this.timer.clear();
      this.ctx.abort('Boggle cancelled — everyone left.');
    }
  }

  // Per-player view: the shared grid plus the receiver's own word list; other
  // players appear only as word counts until the reveal.
  // Re-arm the round clock a migration froze.
  resume() {
    if (this.phase === 'play' && this.timer.deadline) {
      this.timer.rearm(() => this.phase === 'play', () => this.finish());
    }
  }

  view(id) {
    const mine = this.found.get(id);
    const base = {
      game: meta.id,
      phase: this.phase,
      size: SIZE,
      grid: [...this.grid],
      deadline: this.phase === 'play' ? this.timer.deadline : 0,
      // The whole table plays at once — everyone holds the turn while the
      // round is live.
      turn: this.phase === 'play' ? this.ctx.players().map((p) => p.id) : null,
      master: null,
      counts: [...this.found.entries()]
        .map(([pid, words]) => ({ id: pid, n: words.size }))
        .sort((a, b) => b.n - a.n || a.id.localeCompare(b.id)),
      found: mine ? [...mine].sort() : [],
    };
    if (this.phase === 'play') return base;
    return { ...base, result: this.result };
  }
}
