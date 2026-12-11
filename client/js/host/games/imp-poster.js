// Imp-poster: "A Fake Artist Goes to New York" on a shared canvas. A random
// word is dealt to everyone EXCEPT the impostor, who is told only that they
// are the impostor. Players take turns drawing a single line (one continuous
// stroke) in their own player color — two passes around the table. Every
// stroke is attributed by color, so the picture itself is the evidence. When
// everyone has gone twice, the table votes: catch the impostor and they get
// one last chance to guess the word and steal the win; miss (or tie) and the
// impostor gets away.
//
// Privacy: the word lives only in this session's memory and is sent in a
// player's view ONLY to crew members. The impostor's view carries no word at
// all; the impostor's identity is sent to no one until the results screen.
// Strokes are enforced to the drawer's own player color (and brush-only), so
// the picture's color attribution can't be faked.
import { drawWordList } from '../data.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import { clampInt, shuffle, sanitizeSecretWord, GameTimer, ReadyGate } from './shared.js';

export const meta = {
  id: 'imp-poster',
  name: 'Imp-poster',
  desc: 'Fake Artist: everyone but the impostor sees the secret word. Draw ONE line each, twice around the table, then vote out the fake.',
  category: 'drawing',
  minPlayers: 3,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  lineSeconds: 30, // per-line turn timer; 0 = off (the line ends the turn)
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.lineSeconds !== undefined) out.lineSeconds = clampInt(patch.lineSeconds, 0, 300, prev.lineSeconds);
  return out;
}

const VOTE_SECONDS = 60; // voting window; abstentions count when it expires
const GUESS_SECONDS = 30; // the caught impostor's last-chance window

// Stroke plumbing — same limits as Free Draw / Art-iculate (see freedraw.js).
const BATCH_POINTS = 32;
const MAX_STROKE_POINTS = 600;
const MAX_TOTAL_POINTS = 5000;
const MAX_GHOST_POINTS = 5000;
const STROKE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/i;

const normalize = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '');

export function create(ctx) {
  const session = new ImpPoster(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class ImpPoster {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | drawing | vote | guess | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = [];          // shuffled roster at round start (fixed)
    this.seated = new Set();  // participants still in the room (voting pool)
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.queue = [];          // turn slots: every player twice
    this.turnPtr = -1;        // index into queue of the current turn
    this.turn = null;         // current drawer
    this.gone = new Map();    // id -> completed turns (0–2)
    this.impostor = null;     // player id; secret until the round is over
    this.word = null;         // secret; crew views only
    this.votes = new Map();   // voter id -> suspect id
    this.accused = null;      // the caught impostor during guess
    this.result = null;
    this.names = new Map();   // id -> last known name (results screen)
    // canvas state (see freedraw.js — strokes only: no fills, no undo)
    this.strokes = [];
    this.byId = new Map();
    this.points = 0;
    this.undoes = 0;
    this.ghostPoints = 0;
    this.lineTimer = new GameTimer();
    this.voteTimer = new GameTimer();
    this.guessTimer = new GameTimer();
    this.wordPool = Array.isArray(ctx.words) && ctx.words.length ? ctx.words : drawWordList();
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'stroke': this.stroke(player, msg); return false;
      case 'endLine': return this.actionEndLine(player);
      case 'vote': return this.actionVote(player, msg);
      case 'guess': return this.actionGuess(player, msg);
      case 'giveUp': return this.actionGiveUp(player);
      case 'resync': return true; // manager resends views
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

  startRound() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    this.order = shuffle(roster.map((p) => p.id), this.rng);
    this.seated = new Set(this.order);
    this.everSeated = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);
    this.impostor = this.order[Math.floor(this.rng() * this.order.length)];
    if (!this.wordPool.length) return this.ctx.abort('Imp-poster cancelled — no words loaded.');
    this.word = this.wordPool[Math.floor(this.rng() * this.wordPool.length)];
    // Everyone draws exactly twice: one pass, then the same order again.
    this.queue = [...this.order, ...this.order];
    this.turnPtr = -1;
    this.turn = null;
    this.gone.clear();
    this.votes.clear();
    this.accused = null;
    this.result = null;
    this.strokes = [];
    this.byId.clear();
    this.points = 0;
    this.undoes = 0;
    this.ghostPoints = 0;
    this.phase = 'drawing';
    this.advanceTurn();
  }

  // ---------- turns ----------

  // Walk the queue to the next slot. Does NOT resend views — callers do (the
  // manager resends after actions and roster changes; timer callbacks do it
  // themselves).
  advanceTurn() {
    this.lineTimer.clear();
    if (this.turn) this.gone.set(this.turn, (this.gone.get(this.turn) || 0) + 1);
    this.turnPtr += 1;
    if (this.turnPtr >= this.queue.length) return this.startVote();
    this.turn = this.queue[this.turnPtr];
    this.armLineTimer();
  }

  // Timer lengths: `noTimer` (tests) keeps every countdown off so tests drive
  // turns by hand; `ctx.lineSeconds`/`voteSeconds`/`guessSeconds` override the
  // defaults for fast timer tests.
  lineSeconds() {
    if (this.ctx.noTimer) return 0;
    return Number.isFinite(this.ctx.lineSeconds) ? this.ctx.lineSeconds : this.settings.lineSeconds;
  }

  voteSeconds() {
    if (this.ctx.noTimer) return 0;
    return Number.isFinite(this.ctx.voteSeconds) ? this.ctx.voteSeconds : VOTE_SECONDS;
  }

  guessSeconds() {
    if (this.ctx.noTimer) return 0;
    return Number.isFinite(this.ctx.guessSeconds) ? this.ctx.guessSeconds : GUESS_SECONDS;
  }

  armLineTimer() {
    const id = this.turn;
    const secs = this.lineSeconds();
    this.lineTimer.arm(
      secs > 0 ? secs * 1000 : 0,
      () => this.phase === 'drawing' && this.turn === id,
      () => {
        // Out of time: the turn passes with no line — a missing stroke is
        // itself evidence.
        this.advanceTurn();
        this.ctx.sendViews();
      },
    );
  }

  // The drawer finished their single line: the stroke batches always arrive
  // before endLine (same ordered channel), so the art is already stored.
  actionEndLine(player) {
    if (this.phase !== 'drawing' || player.id !== this.turn) return false;
    this.advanceTurn();
    return true;
  }

  // ---------- drawing (current drawer only; protocol shared with Free Draw) ----------

  stroke(player, msg) {
    if (this.phase !== 'drawing' || player.id !== this.turn) return;
    const pts = sanitizePoints(msg.points);
    if (!pts) return;
    const id = typeof msg.id === 'string' && STROKE_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) return;

    const existing = this.byId.get(id);
    if (existing) {
      // Appending to the stroke in progress — only its owner may, and only
      // while it is still their turn. Point batches ride without a color
      // (see DrawCanvas.flush): the stroke keeps the color it was created
      // with.
      if (existing.pid !== player.id) return;
      const room = MAX_STROKE_POINTS - existing.pts.length;
      const add = pts.slice(0, Math.max(0, room));
      if (!add.length) return;
      existing.pts.push(...add);
      this.points += add.length;
      this.emit({ type: 'points', id, pts: add });
      this.trim();
      return;
    }

    const color = typeof msg.color === 'string' && COLOR_RE.test(msg.color) ? msg.color.toLowerCase() : null;
    if (!color) return;
    // Every line is drawn in the artist's own player color — that is how the
    // picture attributes its strokes, so the host enforces it.
    const own = typeof player.color === 'string' && COLOR_RE.test(player.color)
      ? player.color.toLowerCase()
      : null;
    if (own && color !== own) return;
    const size = clampSize(msg.size);

    const stroke = { id, pid: player.id, color, size, pts: pts.slice(0, MAX_STROKE_POINTS) };
    if (!stroke.pts.length) return;
    this.strokes.push(stroke);
    this.byId.set(id, stroke);
    this.points += stroke.pts.length;
    this.emit({ type: 'stroke', stroke });
    this.trim();
  }

  // Rolling canvas: past the point cap, oldest strokes ghost out first so
  // the picture stays bounded (see freedraw.js).
  trim() {
    const dropped = [];
    let seq = 0;
    while (this.points > MAX_TOTAL_POINTS) {
      const s = this.strokes.find((x) => !x.ghost);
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

  emit(ev) {
    this.ctx.broadcast({ t: 'gameEvent', game: meta.id, ev });
  }

  // ---------- vote phase ----------

  startVote() {
    this.lineTimer.clear();
    this.turn = null;
    this.phase = 'vote';
    this.votes.clear();
    const secs = this.voteSeconds();
    this.voteTimer.arm(
      secs > 0 ? secs * 1000 : 0,
      () => this.phase === 'vote',
      () => {
        // Non-voters abstain: resolve with whatever is in.
        this.resolveVote();
        this.ctx.sendViews();
      },
    );
  }

  actionVote(player, msg) {
    if (this.phase !== 'vote' || !this.seated.has(player.id)) return false;
    const suspect = msg.suspect;
    if (typeof suspect !== 'string' || !this.seated.has(suspect) || suspect === player.id) return false;
    this.votes.set(player.id, suspect);
    if (this.seated.size > 0 && [...this.seated].every((pid) => this.votes.has(pid))) this.resolveVote();
    return true;
  }

  resolveVote() {
    this.voteTimer.clear();
    const tally = new Map();
    for (const target of this.votes.values()) tally.set(target, (tally.get(target) || 0) + 1);
    let top = null;
    let topN = 0;
    let tie = false;
    for (const [id, n] of tally) {
      if (n > topN) {
        top = id;
        topN = n;
        tie = false;
      } else if (n === topN) tie = true;
    }
    if (!top || tie) {
      return this.finish({ impostorWon: true, impostorCaught: false, reason: 'split' });
    }
    if (top !== this.impostor) {
      return this.finish({ impostorWon: true, impostorCaught: false, reason: 'wrong' });
    }
    // Caught! One last chance to guess the word.
    this.accused = top;
    this.phase = 'guess';
    const secs = this.guessSeconds();
    this.guessTimer.arm(
      secs * 1000,
      () => this.phase === 'guess',
      () => {
        this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong' });
        this.ctx.sendViews();
      },
    );
  }

  // ---------- guess phase ----------

  actionGuess(player, msg) {
    if (this.phase !== 'guess' || player.id !== this.accused) return false;
    const guess = sanitizeSecretWord(msg.word);
    if (!guess) return false;
    if (normalize(guess) === normalize(this.word)) {
      this.finish({ impostorWon: true, impostorCaught: true, reason: 'caught-right', guess });
    } else {
      this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong', guess: guess.slice(0, 40) });
    }
    return true;
  }

  actionGiveUp(player) {
    if (this.phase !== 'guess' || player.id !== this.accused) return false;
    this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong' });
    return true;
  }

  // ---------- end ----------

  finish({ impostorWon, impostorCaught, reason, guess = null }) {
    if (this.phase === 'over') return;
    this.lineTimer.clear();
    this.voteTimer.clear();
    this.guessTimer.clear();
    const winners = impostorWon
      ? [this.impostor]
      : [...this.seated].filter((id) => id !== this.impostor);
    this.result = {
      impostorWon,
      impostorCaught,
      reason,
      guess,
      word: this.word,
      impostor: this.impostor,
      winners,
    };
    this.phase = 'over';
    this.ctx.sendViews(); // final per-player views first (reveal)…
    this.ctx.end();       // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    // A reconnecting seated player gets their seat back (and their remaining
    // turns re-queued); brand-new joiners spectate until the next round.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.seated.add(player.id);
      if (this.phase === 'drawing') {
        const remaining = 2 - (this.gone.get(player.id) || 0);
        for (let i = 0; i < remaining; i++) this.queue.push(player.id);
      }
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Imp-poster cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startRound();
      return;
    }
    this.seated.delete(id);
    this.votes.delete(id);
    for (const [voter, target] of [...this.votes]) {
      if (target === id) this.votes.delete(voter); // can't catch a departed player
    }
    // The impostor leaving ends the round — the crew wins by default.
    if (id === this.impostor) {
      return this.finish({ impostorWon: false, impostorCaught: false, reason: 'fled' });
    }
    // So does the caught impostor fleeing mid-guess.
    if (this.phase === 'guess' && id === this.accused) {
      return this.finish({ impostorWon: false, impostorCaught: false, reason: 'fled' });
    }
    if (this.seated.size < meta.minPlayers) {
      return this.ctx.abort('Imp-poster cancelled — too few players left.');
    }
    if (this.phase === 'drawing') {
      // Remove the leaver's future slots (their consumed ones are history and
      // stay — removing them would shift turnPtr). If it was their turn, the
      // entry now at turnPtr (if any) is the next drawer — no pointer bump.
      this.queue = this.queue.filter((qid, idx) => !(qid === id && idx >= this.turnPtr));
      if (id === this.turn) {
        this.turn = this.turnPtr < this.queue.length ? this.queue[this.turnPtr] : null;
        if (!this.turn) return this.startVote();
        this.armLineTimer();
      }
    } else if (this.phase === 'vote') {
      if (this.seated.size > 0 && [...this.seated].every((pid) => this.votes.has(pid))) this.resolveVote();
    }
  }

  // ---------- per-player view ----------

  // A player is sent ONLY their own role. Crew members get the word; the
  // impostor gets none (they know only that they are the impostor). The
  // impostor's identity is sent to no one until the round is over.
  // Re-arm the timers a migration froze (line timer, vote, final guess).
  resume() {
    if (this.phase === 'drawing' && this.lineTimer.deadline) {
      const id = this.turn;
      this.lineTimer.rearm(() => this.phase === 'drawing' && this.turn === id, () => {
        this.advanceTurn();
        this.ctx.sendViews();
      });
    }
    if (this.phase === 'vote' && this.voteTimer.deadline) {
      this.voteTimer.rearm(() => this.phase === 'vote', () => {
        this.resolveVote();
        this.ctx.sendViews();
      });
    }
    if (this.phase === 'guess' && this.guessTimer.deadline) {
      this.guessTimer.rearm(() => this.phase === 'guess', () => {
        this.finish({ impostorWon: false, impostorCaught: true, reason: 'caught-wrong' });
        this.ctx.sendViews();
      });
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      // One drawer at a time; the accusation vote waits on the whole table;
      // the final guess belongs to the accused.
      turn: this.phase === 'drawing' ? this.turn
        : this.phase === 'vote' ? [...this.seated]
        : this.phase === 'guess' ? [this.accused]
        : null,
      master: null,
    };
    if (this.phase === 'settings') {
      return {
        ...base,
        settings: { ...this.settings },
        ready: this.readyGate.toObject(),
        players: this.ctx.players().length,
      };
    }
    if (this.phase === 'over') {
      return { ...base, result: this.result };
    }
    const isSeated = this.seated.has(id);
    const out = {
      ...base,
      players: [...this.seated].map((pid) => ({ id: pid, name: this.names.get(pid) ?? null })),
      spectators: this.ctx.players().filter((p) => !this.seated.has(p.id)).map((p) => ({ id: p.id })),
      strokes: this.strokes,
      undoes: this.undoes,
      gone: Object.fromEntries(this.gone),
      role: !isSeated ? 'spectator' : id === this.impostor ? 'impostor' : 'crew',
      deadline: 0,
    };
    // Crew members keep seeing the word while they draw, vote and watch the
    // caught impostor guess; the impostor never does.
    if (isSeated && id !== this.impostor) out.word = this.word;
    if (this.phase === 'drawing') {
      out.myTurn = this.turn === id && isSeated;
      out.lineIndex = this.turnPtr + 1;
      out.lineTotal = this.queue.length;
      out.deadline = this.lineTimer.deadline;
    } else if (this.phase === 'vote') {
      out.deadline = this.voteTimer.deadline;
      out.voted = [...this.votes.keys()];
      out.myVote = this.votes.get(id) ?? null;
    } else if (this.phase === 'guess') {
      out.deadline = this.guessTimer.deadline;
      out.accused = this.accused;
    }
    return out;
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
