// Art-iculate: skribbl-style drawing & guessing. Players take turns being
// the artist: they pick one of N offered words and draw it on a live canvas
// while everyone else races to guess it. The faster the guess, the more
// points — later correct guessers score less, and the artist earns the
// average of their guessers' points. Everyone draws once per round; most
// points after the configured rounds wins.
//
// Privacy: the secret word lives only in this session's memory. It is sent in
// a player's view ONLY to the artist while they draw (and to guessers who
// already guessed it), and to everyone at the turn reveal. Never broadcast.
// Hints reveal individual letters over time — they ride `gameEvent` broadcasts
// as masked strings; the word itself never does.
//
// Drawing reuses the Free Draw stroke protocol (strokes, fills, undo, ghosts)
// but is artist-only and the canvas wipes every turn. Strokes go out as
// `gameEvent` broadcasts instead of full-view resends; a client that misses an
// event asks for a fresh view with `resync`.
import { drawWordList } from '../data.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import { clampInt, GameTimer, ReadyGate, computeStandings } from './shared.js';

export const meta = {
  id: 'articulate',
  name: 'Art-iculate',
  desc: 'One player draws the secret word — everyone else races to guess it. Fast guesses score most.',
  category: 'drawing',
  minPlayers: 2,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  drawTime: 120, // seconds per picture
  rounds: 3,    // everyone draws once per round
  choices: 5,   // words the artist picks from
  hints: 5,     // letters revealed while the picture is drawn
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.drawTime !== undefined) out.drawTime = clampInt(patch.drawTime, 20, 240, prev.drawTime);
  if (patch.rounds !== undefined) out.rounds = clampInt(patch.rounds, 1, 10, prev.rounds);
  if (patch.choices !== undefined) out.choices = clampInt(patch.choices, 1, 10, prev.choices);
  if (patch.hints !== undefined) out.hints = clampInt(patch.hints, 0, 8, prev.hints);
  return out;
}

// The skribbl.io community word list (github.com/skribbliohints), bundled so
// the game works offline. One word per entry, case preserved ("DNA", "Mr.
// Bean"); guessing compares case-insensitively with punctuation ignored.
// Loaded at host start by host/data.js (tests inject their own via ctx.words).
function words() {
  return drawWordList();
}

const CHOOSE_MS = 20_000;  // to pick one of the offered words
const TURN_END_MS = 5_000; // word reveal + points between turns
const GUESS_MAX = 40;

// Stroke plumbing — same limits as Free Draw (see freedraw.js).
const BATCH_POINTS = 32;
const MAX_STROKE_POINTS = 600;
const MAX_TOTAL_POINTS = 5000;
const MAX_GHOST_POINTS = 5000;
const STROKE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

// Guess comparison: case and punctuation are ignored ("hot dog" == "HotDog",
// "Mr. Bean" == "mr bean").
export function normalizeGuess(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Small Levenshtein distance for the "close!" feedback.
export function guessDistance(a, b) {
  if (a === b) return 0;
  const m = a.length;
  const n = b.length;
  if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function create(ctx) {
  const session = new Articulate(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Articulate {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | choosing | drawing | turnEnd | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.ready = new ReadyGate();
    this.scores = new Map();  // playerId -> points
    this.order = [];          // artist rotation (shuffled player ids)
    this.round = 1;           // 1-based
    this.turnIdx = 0;         // index into order of the current artist
    this.turnId = 0;          // bumps every turn — clients wipe their canvas on change
    this.drawerId = null;
    this.word = null;         // secret; only in artist/correct-guesser/reveal views
    this.choices = [];        // words offered to the artist this turn
    this.maskedRevealed = []; // letter indexes revealed by hints
    this.guessed = new Map(); // guesserId -> points, in correct-guess order
    this.lastGains = {};      // points gained in the turn that just ended
    this.result = null;
    this.usedWords = new Set();
    // canvas state (see freedraw.js)
    this.strokes = [];
    this.byId = new Map();
    this.points = 0;
    this.undoes = 0;
    this.ghostPoints = 0;
    this.timer = new GameTimer();
    this.hintTimers = [];
    this.wordPool = Array.isArray(ctx.words) && ctx.words.length ? ctx.words : words(); // tests inject
  }

  start() {
    this.ctx.sendViews();
  }

  emit(ev) {
    this.ctx.broadcast({ t: 'gameEvent', game: meta.id, ev });
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSetSettings(player, msg);
      case 'ready': return this.actionReady(player);
      case 'pickWord': return this.actionPickWord(player, msg);
      case 'guess': return this.actionGuess(player, msg);
      case 'stroke': this.stroke(player, msg); return false;
      case 'fill': this.fill(player, msg); return false;
      case 'undo': this.undo(player); return false;
      case 'resync': return true; // manager resends views
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSetSettings(player, msg) {
    if (this.phase !== 'settings') return false;
    this.settings = { ...this.settings, ...clampSettings(msg.settings, this.settings) };
    return true;
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.ready.toggle(player.id);
    if (this.readyAll()) this.beginGame();
    return true;
  }

  readyAll() {
    const ids = this.ctx.players().map((p) => p.id);
    return this.ready.allReady(ids);
  }

  beginGame() {
    const players = this.ctx.players();
    this.scores = new Map(players.map((p) => [p.id, 0]));
    this.order = players.map((p) => p.id);
    for (let i = this.order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [this.order[i], this.order[j]] = [this.order[j], this.order[i]];
    }
    this.round = 1;
    this.turnIdx = 0;
    this.usedWords.clear();
    this.startTurn();
  }

  // ---------- turns ----------

  startTurn() {
    if (this.order.length < 2) {
      this.ctx.abort('Art-iculate cancelled — not enough players.');
      return;
    }
    this.turnId += 1;
    this.phase = 'choosing';
    this.drawerId = this.order[this.turnIdx];
    this.word = null;
    this.choices = this.pickChoices();
    this.maskedRevealed = [];
    this.guessed.clear();
    this.lastGains = {};
    this.strokes = [];
    this.byId.clear();
    this.points = 0;
    this.undoes = 0;
    this.ghostPoints = 0;
    this.clearHints();
    if (!this.choices.length) {
      this.choices = [this.wordPool[Math.floor(Math.random() * this.wordPool.length)]];
    }
    if (!this.ctx.noTimer) {
      const tid = this.turnId;
      this.timer.arm(CHOOSE_MS, () => this.phase === 'choosing' && this.turnId === tid,
        () => this.actionPickWord({ id: this.drawerId, name: '' }, { word: this.choices[0] }));
    }
    this.ctx.sendViews();
  }

  // N distinct words nobody has drawn yet this game; the pool recycles only
  // when every word has been used (the bundled list holds 3,691).
  pickChoices() {
    let pool = this.wordPool.filter((w) => !this.usedWords.has(w));
    if (pool.length < this.settings.choices) {
      this.usedWords.clear();
      pool = [...this.wordPool];
    }
    const picked = [];
    const seen = new Set();
    while (picked.length < this.settings.choices && seen.size < pool.length) {
      const w = pool[Math.floor(Math.random() * pool.length)];
      if (!seen.has(w)) {
        seen.add(w);
        picked.push(w);
      }
    }
    return picked;
  }

  actionPickWord(player, msg) {
    if (this.phase !== 'choosing' || player.id !== this.drawerId) return false;
    const word = this.choices.includes(msg.word) ? msg.word : null;
    if (!word) return false;
    this.beginDrawing(word);
    return true;
  }

  beginDrawing(word) {
    this.word = word;
    this.usedWords.add(word);
    this.phase = 'drawing';
    const letters = [...word].filter((ch) => /[A-Za-z]/.test(ch)).length;
    const revealCount = Math.min(this.settings.hints, Math.max(0, letters - 1));
    if (!this.ctx.noTimer) {
      const total = this.settings.drawTime * 1000;
      const tid = this.turnId;
      this.timer.arm(total, () => this.phase === 'drawing' && this.turnId === tid, () => this.endTurn());
      this.clearHints();
      for (let k = 1; k <= revealCount; k++) {
        const h = setTimeout(() => {
          if (this.phase === 'drawing' && this.turnId === tid) this.revealHint();
        }, (total * k) / (revealCount + 1));
        h.unref?.();
        this.hintTimers.push(h);
      }
    }
    this.ctx.sendViews();
  }

  // Reveal one more letter as a hint (letters only — spaces/punctuation stay
  // visible anyway). Capped at the "hints shown" setting and always one letter
  // short of the full word. Broadcast as a masked string; the word never is.
  revealHint() {
    if (this.phase !== 'drawing' || !this.word) return;
    const letters = [...this.word].filter((ch) => /[A-Za-z]/.test(ch)).length;
    const cap = Math.min(this.settings.hints, Math.max(0, letters - 1));
    if (this.maskedRevealed.length >= cap) return;
    const open = [];
    for (let i = 0; i < this.word.length; i++) {
      if (/[A-Za-z]/.test(this.word[i]) && !this.maskedRevealed.includes(i)) open.push(i);
    }
    if (!open.length) return;
    this.maskedRevealed.push(open[Math.floor(Math.random() * open.length)]);
    this.emit({ type: 'hint', masked: this.maskedWord() });
  }

  maskedWord() {
    return [...this.word]
      .map((ch, i) => (/^[A-Za-z]$/.test(ch) ? (this.maskedRevealed.includes(i) ? ch : '_') : ch))
      .join('');
  }

  // ---------- guessing ----------

  actionGuess(player, msg) {
    if (this.phase !== 'drawing' || player.id === this.drawerId) return false;
    if (this.guessed.has(player.id)) return false; // already got it this turn
    const text = typeof msg.text === 'string'
      ? msg.text.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, GUESS_MAX)
      : '';
    const g = normalizeGuess(text);
    if (!g) return false;
    const w = normalizeGuess(this.word);
    if (g === w) {
      const left = this.ctx.noTimer ? 0 : Math.max(0, this.timer.deadline - Date.now());
      const ratio = Math.min(1, left / (this.settings.drawTime * 1000));
      // First correct guesser scores most; each later one 20% less (min 10).
      const pts = Math.max(10, Math.round((50 + 150 * ratio) * 0.8 ** this.guessed.size));
      this.guessed.set(player.id, pts);
      this.emit({ type: 'correct', id: player.id, name: player.name, pts });
      if (this.allGuessed()) this.endTurn();
      return true;
    }
    // Near miss: no text broadcast, just "is close!" — less noise, no leaks.
    const close = guessDistance(g, w) <= (w.length >= 8 ? 2 : 1);
    if (close) this.emit({ type: 'close', id: player.id, name: player.name });
    else this.emit({ type: 'guessed', id: player.id, name: player.name, text });
    return false;
  }

  allGuessed() {
    const others = this.ctx.players().map((p) => p.id).filter((id) => id !== this.drawerId);
    return others.length > 0 && others.every((id) => this.guessed.has(id));
  }

  endTurn() {
    if (this.phase !== 'drawing') return;
    this.timer.clear();
    this.clearHints();
    const gains = {};
    for (const [id, pts] of this.guessed) gains[id] = (gains[id] || 0) + pts;
    if (this.guessed.size) {
      // The artist earns the average of their guessers' points.
      const sum = [...this.guessed.values()].reduce((a, b) => a + b, 0);
      gains[this.drawerId] = (gains[this.drawerId] || 0) + Math.round(sum / this.guessed.size);
    }
    for (const [id, pts] of Object.entries(gains)) {
      this.scores.set(id, (this.scores.get(id) || 0) + pts);
    }
    this.lastGains = gains;
    this.phase = 'turnEnd';
    if (!this.ctx.noTimer) {
      this.timer.arm(TURN_END_MS, () => this.phase === 'turnEnd', () => this.nextTurn());
    }
    this.ctx.sendViews();
  }

  nextTurn() {
    if (this.phase !== 'turnEnd') return;
    this.turnIdx += 1;
    if (this.turnIdx >= this.order.length) {
      this.turnIdx = 0;
      this.round += 1;
    }
    if (this.round > this.settings.rounds) this.finish();
    else this.startTurn();
  }

  finish() {
    this.timer.clear();
    this.clearHints();
    this.phase = 'over';
    this.result = computeStandings(this.ctx.players(), (id) => this.scores.get(id) ?? 0);
    this.ctx.sendViews(); // final per-player views before the results screen
    this.ctx.end();
  }

  // ---------- roster changes ----------

  playerJoined(player) {
    if (this.phase === 'settings' || this.phase === 'over') return;
    // Mid-game joiners get a score and slot in at the end of the rotation;
    // they can start guessing right away.
    if (!this.scores.has(player.id)) this.scores.set(player.id, 0);
    if (!this.order.includes(player.id)) this.order.push(player.id);
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.phase === 'settings') {
      this.ready.drop(id);
      if (this.readyAll()) this.beginGame();
      return;
    }
    this.guessed.delete(id);
    const idx = this.order.indexOf(id);
    const wasDrawer = id === this.drawerId;
    if (idx !== -1) {
      this.order.splice(idx, 1);
      if (wasDrawer) {
        // The successor now sits at the same index; for drawing/turnEnd we
        // want the pending nextTurn() (+1) to land on them.
        if (this.phase !== 'choosing') this.turnIdx = idx - 1;
      } else if (idx < this.turnIdx) {
        this.turnIdx -= 1;
      }
    }
    if (this.order.length < 2) {
      this.ctx.abort('Art-iculate cancelled — not enough players left.');
      return;
    }
    if (wasDrawer) {
      if (this.phase === 'choosing') this.startTurn(); // fresh pick for the next artist
      else if (this.phase === 'drawing') this.endTurn();
      // turnEnd: the reveal timer keeps running and advances to the successor.
    } else if (this.phase === 'drawing' && this.allGuessed()) {
      this.endTurn();
    }
  }

  // ---------- drawing (artist-only; protocol shared with Free Draw) ----------

  stroke(player, msg) {
    if (this.phase !== 'drawing' || player.id !== this.drawerId) return;
    const pts = sanitizePoints(msg.points);
    if (!pts) return;
    const id = typeof msg.id === 'string' && STROKE_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) return;
    const color = typeof msg.color === 'string' && COLOR_RE.test(msg.color) ? msg.color.toLowerCase() : null;
    const size = clampSize(msg.size);
    const mode = msg.mode === 'erase' ? 'erase' : 'draw';

    const existing = this.byId.get(id);
    if (existing) {
      if (existing.pid !== player.id || existing.mode !== mode || existing.ghost) return;
      const room = MAX_STROKE_POINTS - existing.pts.length;
      const add = pts.slice(0, Math.max(0, room));
      if (!add.length) return;
      existing.pts.push(...add);
      this.points += add.length;
      this.emit({ type: 'points', id, pts: add });
      this.trim();
      return;
    }

    const stroke = { id, pid: player.id, color, size, mode, pts: pts.slice(0, MAX_STROKE_POINTS) };
    if (!stroke.pts.length || (mode === 'draw' && !color)) return;
    this.strokes.push(stroke);
    this.byId.set(id, stroke);
    this.points += stroke.pts.length;
    this.emit({ type: 'stroke', stroke });
    this.trim();
  }

  fill(player, msg) {
    if (this.phase !== 'drawing' || player.id !== this.drawerId) return;
    const seed = sanitizePoints([msg.pt]);
    if (!seed) return;
    const id = typeof msg.id === 'string' && STROKE_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) return;
    const color = typeof msg.color === 'string' && COLOR_RE.test(msg.color) ? msg.color.toLowerCase() : null;
    if (!color || this.byId.has(id)) return;
    const stroke = { id, pid: player.id, color, fill: true, pts: seed, undoneSeq: this.undoes };
    this.strokes.push(stroke);
    this.byId.set(id, stroke);
    this.points += 1;
    this.emit({ type: 'stroke', stroke });
    this.trim();
  }

  undo(player) {
    if (this.phase !== 'drawing' || player.id !== this.drawerId) return;
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      if (s.pid !== player.id || s.ghost) continue;
      if (s.fill) {
        this.strokes.splice(i, 1);
        this.byId.delete(s.id);
        this.points -= 1;
        this.emit({ type: 'undo', id: s.id });
      } else {
        s.ghost = true;
        s.undoneSeq = ++this.undoes;
        this.emit({ type: 'undo', id: s.id, seq: s.undoneSeq });
      }
      return;
    }
  }

  // Rolling canvas per turn: past the point cap, oldest strokes fall off
  // first (they ghost out so fills keep their painted shape).
  trim() {
    const dropped = [];
    let seq = 0;
    while (this.points > MAX_TOTAL_POINTS) {
      const s = this.strokes.find((x) => !x.ghost && !x.fill);
      if (!s) break;
      if (!seq) seq = ++this.undoes;
      s.ghost = true;
      s.undoneSeq = seq;
      this.points -= s.pts.length;
      this.ghostPoints += s.pts.length;
      dropped.push(s.id);
    }
    const hardened = [];
    while (this.ghostPoints > MAX_GHOST_POINTS) {
      const g = this.strokes.find((x) => x.ghost);
      if (!g) break;
      this.strokes.splice(this.strokes.indexOf(g), 1);
      this.byId.delete(g.id);
      this.ghostPoints -= g.pts.length;
      hardened.push(g.id);
    }
    if (dropped.length) this.emit({ type: 'drop', ids: dropped, seq });
    if (hardened.length) this.emit({ type: 'gdrop', ids: hardened });
  }

  clearHints() {
    for (const h of this.hintTimers) clearTimeout(h);
    this.hintTimers = [];
  }

  // ---------- per-player view ----------

  // Re-arm the timers a migration froze: drawing clock (+ hint schedule),
  // word-choice window, turn-end intermission. Deadlines came from the
  // snapshot; guards are phase-based, so stale arms refuse to fire.
  resume() {
    if (!this.timer.deadline) return;
    // An expired deadline still fires (delay 0, phase-guarded): a round that
    // ran out mid-migration must not stall forever.
    if (this.phase === 'choosing') {
      this.timer.rearm(() => this.phase === 'choosing',
        () => this.actionPickWord({ id: this.drawerId, name: '' }, { word: this.choices[0] }));
    } else if (this.phase === 'drawing' && !this.ctx.noTimer) {
      const tid = this.turnId;
      this.timer.rearm(() => this.phase === 'drawing' && this.turnId === tid, () => this.endTurn());
      this.clearHints();
      const letters = [...this.word].filter((ch) => /[A-Za-z]/.test(ch)).length;
      const revealCount = Math.min(this.settings.hints, Math.max(0, letters - 1));
      const left = revealCount - this.maskedRevealed.length;
      // Spread the remaining hints over the remaining draw time (measured
      // after rearm() so it matches the clock clients see).
      const remaining = Math.max(0, (this.timer.deadline || Date.now()) - Date.now());
      for (let k = 1; k <= left; k++) {
        const h = setTimeout(() => {
          if (this.phase === 'drawing' && this.turnId === tid) this.revealHint();
        }, (remaining * k) / (left + 1));
        h.unref?.();
        this.hintTimers.push(h);
      }
    } else if (this.phase === 'turnEnd') {
      this.timer.rearm(() => this.phase === 'turnEnd', () => this.nextTurn());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      round: this.round,
      rounds: this.settings.rounds,
      turnId: this.turnId,
      drawer: this.phase === 'settings' ? null : this.drawerId,
      scores: Object.fromEntries(this.scores),
      deadline: this.phase === 'choosing' || this.phase === 'drawing' || this.phase === 'turnEnd'
        ? this.timer.deadline
        : 0,
      // The drawer holds the turn while choosing; once drawing starts every
      // other player guesses at once, so the whole table is on turn.
      turn: this.phase === 'choosing' ? this.drawerId
        : this.phase === 'drawing' ? this.ctx.players().map((p) => p.id)
        : null,
      master: null,
    };
    switch (this.phase) {
      case 'settings':
        return {
          ...base,
          settings: { ...this.settings },
          ready: this.ready.toObject(),
          players: this.ctx.players().length,
        };
      case 'choosing': {
        const v = { ...base, strokes: [], masked: null };
        if (id === this.drawerId) v.choices = [...this.choices];
        return v;
      }
      case 'drawing': {
        const v = {
          ...base,
          strokes: this.strokes,
          masked: this.maskedWord(),
          guessedIds: [...this.guessed.keys()],
        };
        if (id === this.drawerId) {
          v.word = this.word;
          v.masked = null;
        } else if (this.guessed.has(id)) {
          v.word = this.word; // they guessed it — let them see what they won with
        }
        return v;
      }
      case 'turnEnd':
        return {
          ...base,
          strokes: this.strokes,
          word: this.word,
          masked: null,
          gains: this.lastGains,
          guessedIds: [...this.guessed.keys()],
        };
      default: // over
        return { ...base, result: this.result };
    }
  }
}

// [[x, y], …] with finite numbers, clamped to the canvas and rounded to
// 3 decimals (~1px on a 1000px-wide canvas) to keep messages small.
function sanitizePoints(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BATCH_POINTS) return null;
  const pts = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length !== 2) return null;
    const x = quantize(p[0]);
    const y = quantize(p[1]);
    if (x === null || y === null) return null;
    pts.push([x, y]);
  }
  return pts;
}

function quantize(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
}

// Brush width at the 1000px reference canvas, 0.1 precision, 1–48.
function clampSize(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 6;
  return Math.min(48, Math.max(1, Math.round(v * 10) / 10));
}
