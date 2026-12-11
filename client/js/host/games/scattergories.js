// Scattergories: everyone races the same clock to fill a sheet of categories
// with answers that all start with the rolled letter — then the answers are
// revealed and compared. An answer scores 1 point, but only if no other
// player wrote the same thing (classic Scattergories: matching answers score
// nothing, so "obvious" picks are traps). Most points after the configured
// rounds wins.
//
// Validation is server-side and mechanical: an answer must start with the
// letter (after normalization), must not repeat one of your own answers on
// the same sheet, and — with the strict word list on — every word of a
// multi-word answer must be in the built-in dictionary (data/dictionary.txt).
// With the strict list off (the default) answers play by the classic honor
// system: proper nouns and phrases are fair game, and the table argues about
// them in chat like the board game intends. Answers can be re-submitted until
// the timer ends the round — later submissions replace earlier ones.
import { dictionarySet } from '../data.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import { clampInt, shuffle, GameTimer, ReadyGate, computeStandings } from './shared.js';

export const meta = {
  id: 'scattergories',
  name: 'Scattergories',
  desc: 'Roll a letter, race the clock: fill every category with an answer starting with it. Shared answers score nothing.',
  category: 'word',
  minPlayers: 2,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  rounds: 3,          // category sheets per game
  answerSeconds: 90,  // per round; 0 = off (round ends when everyone submits)
  categories: 6,      // categories per sheet
  strictWords: false, // on: every word of an answer must be in the dictionary
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.rounds !== undefined) out.rounds = clampInt(patch.rounds, 1, 5, prev.rounds);
  if (patch.answerSeconds !== undefined) out.answerSeconds = clampInt(patch.answerSeconds, 0, 240, prev.answerSeconds);
  if (patch.categories !== undefined) out.categories = clampInt(patch.categories, 4, 12, prev.categories);
  if (patch.strictWords !== undefined) {
    out.strictWords = patch.strictWords === true || patch.strictWords === 'yes'
      ? true
      : patch.strictWords === false || patch.strictWords === 'no' ? false : prev.strictWords;
  }
  return out;
}

// The classic letter die: the six hardest letters (Q, U, V, X, Y, Z) are left
// out, leaving these twenty.
export const LETTERS = 'ABCDEFGHIJKLMNOPRSTW'.split('');

// The category pool — shuffled sheets draw from here. Categories repeat only
// once the pool runs dry.
export const CATEGORY_POOL = [
  'Animal', 'Bird', 'Fish or sea creature', 'Insect', 'Pet',
  "Boy's name", "Girl's name", 'City', 'Country', 'Capital city',
  'River or lake', 'Mountain', 'Food & drink', 'Fruit', 'Vegetable',
  'Dessert', 'Snack food', 'Pizza topping', 'Ice cream flavor', 'Soft drink',
  'Alcoholic drink', 'Kitchen utensil', 'Thing in the fridge', 'Movie title', 'TV show',
  'Song title', 'Band or musician', 'Book title', 'Famous person', 'Historical figure',
  'Fictional character', 'Superhero', 'Cartoon character', 'Mythical creature', 'Occupation',
  'School subject', 'Sport', 'Sports team', 'Olympic event', 'Type of dance',
  'Board game', 'Card game', 'Video game', 'Toy', 'Musical instrument',
  'Piece of furniture', 'Thing in this room', 'Clothing item', 'Piece of jewelry', 'Body part',
  'Vehicle', 'Website or app', 'Color', 'Tree or plant', 'Flower',
  'Weather word', 'Holiday', 'Currency', 'Language', 'Emotion',
  'Thing at the beach', 'Thing in a park', 'Thing at a wedding', 'Thing at a birthday party', 'Halloween costume',
  'Thing in a toolbox', 'Thing in a first-aid kit', 'Thing on a map', 'Type of house', 'Room in a house',
  'Weapon', 'Unit of measurement', 'Excuse for being late', 'Reason to call in sick', 'Weekend activity',
];

const ANSWER_MAX = 40;

// Loose compare key: case, spaces and punctuation are ignored ("hot dog" ==
// "HotDog"). Duplicates are detected on this key.
export function normalizeAnswer(text) {
  return String(text).toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Clean a raw client answer: strip control characters, uppercase, keep only
// A–Z, spaces, hyphens and apostrophes (same character policy as the rest of
// the codebase's word inputs), collapse whitespace, cap length.
export function sanitizeAnswer(raw, max = ANSWER_MAX) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z '\-]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

// Strict mode: every word of a multi-word answer (apostrophes dropped —
// "Bug's" checks as BUGS) must be in the dictionary. One-letter fragments are
// skipped so articles like "A" never fail a title.
export function answerWordsInDictionary(answer) {
  const dict = dictionarySet();
  return answer
    .replace(/'/g, '')
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter((t) => t.length >= 2)
    .every((t) => dict.has(t));
}

export function create(ctx) {
  const session = new Scattergories(ctx, typeof ctx.rng === 'function' ? ctx.rng : Math.random);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Scattergories {
  constructor(ctx, rng) {
    this.ctx = ctx;
    this.rng = rng;
    this.phase = 'settings'; // settings | play | roundEnd | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();   // settings phase
    this.roundReady = new ReadyGate();  // roundEnd "next round" gate
    this.timer = new GameTimer();
    this.round = 0;            // 1-based once the first round begins
    this.letter = null;
    this.categories = [];      // this round's sheet
    this.answers = new Map();  // playerId -> string[] (null until submitted)
    this.drafts = new Map();   // playerId -> unsent sheet (taken at the buzzer)
    this.vetoes = new Map();   // 'ownerId|category' -> Set of vetoer player ids
    this.totals = new Map();   // playerId -> points across rounds
    this.roundResult = null;   // per-round reveal entries
    this.history = [];         // every played round: letter, categories, answers
    this.result = null;        // final standings (over)
    this.winners = [];
    this.usedLetters = new Set();
    this.usedCategories = new Set();
  }

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSetSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'submit': return this.actionSubmit(player, msg);
      case 'draft': return this.actionDraft(player, msg);
      case 'veto': return this.actionVeto(player, msg);
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSetSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    this.settings = { ...this.settings, ...clampSettings(patch, this.settings) };
    return true; // manager re-sends views to everyone
  }

  actionReady(player) {
    if (this.phase === 'settings') {
      this.readyGate.toggle(player.id);
      if (this.readyAll()) this.beginGame();
      return true;
    }
    if (this.phase === 'roundEnd') {
      this.roundReady.toggle(player.id);
      if (this.roundReadyAll()) this.nextRound();
      return true;
    }
    return false;
  }

  readyAll() {
    const ids = this.ctx.players().map((p) => p.id);
    return ids.length >= meta.minPlayers && this.readyGate.allReady(ids);
  }

  roundReadyAll() {
    const ids = this.ctx.players().map((p) => p.id);
    return ids.length > 0 && this.roundReady.allReady(ids);
  }

  beginGame() {
    this.totals = new Map(this.ctx.players().map((p) => [p.id, 0]));
    this.history = [];
    this.beginRound();
  }

  // ---------- rounds ----------

  beginRound() {
    this.round += 1;
    this.phase = 'play';
    this.letter = this.pickLetter();
    this.categories = this.pickCategories();
    this.answers = new Map(this.ctx.players().map((p) => [p.id, null])); // null = sheet not in yet
    this.drafts = new Map(); // unsent sheets, kept fresh while players type
    this.vetoes = new Map(); // per-round veto votes
    this.roundReady.clear();
    if (!this.ctx.noTimer) {
      this.timer.arm(this.settings.answerSeconds * 1000, () => this.phase === 'play', () => this.endRound());
    }
    this.ctx.sendViews();
  }

  pickLetter() {
    let pool = LETTERS.filter((l) => !this.usedLetters.has(l));
    if (pool.length === 0) {
      this.usedLetters.clear();
      pool = [...LETTERS];
    }
    const letter = pool[Math.floor(this.rng() * pool.length)];
    this.usedLetters.add(letter);
    return letter;
  }

  pickCategories() {
    let pool = CATEGORY_POOL.filter((c) => !this.usedCategories.has(c));
    if (pool.length < this.settings.categories) {
      this.usedCategories.clear();
      pool = [...CATEGORY_POOL];
    }
    shuffle(pool, this.rng);
    const picked = pool.slice(0, this.settings.categories);
    for (const c of picked) this.usedCategories.add(c);
    return picked;
  }

  // Submit (or re-submit) the whole sheet. The submission is all-or-nothing:
  // any bad answer warns and keeps the player's previous sheet.
  actionSubmit(player, msg) {
    if (this.phase !== 'play') return false;
    if (!this.answers.has(player.id)) return false;
    const raw = Array.isArray(msg.answers) ? msg.answers : [];
    if (raw.length > this.categories.length) return false;
    const clean = [];
    const seen = new Map(); // normalized answer -> category index
    for (let i = 0; i < raw.length; i++) {
      const text = sanitizeAnswer(raw[i]);
      if (!text) {
        clean.push('');
        continue; // a blank line just skips the category
      }
      const norm = normalizeAnswer(text);
      if (norm[0] !== this.letter.toLowerCase()) {
        this.ctx.sendTo(player.id, {
          t: 'warn',
          message: `${text} doesn't start with ${this.letter} (${this.categories[i]}).`,
        });
        return false;
      }
      if (norm.length < 2) {
        this.ctx.sendTo(player.id, {
          t: 'warn',
          message: `${text} is too short to be an answer.`,
        });
        return false;
      }
      if (seen.has(norm)) {
        this.ctx.sendTo(player.id, {
          t: 'warn',
          message: `You can't use ${text} twice — it's already on ${this.categories[seen.get(norm)]}.`,
        });
        return false;
      }
      seen.set(norm, i);
      if (this.settings.strictWords && !answerWordsInDictionary(text)) {
        this.ctx.sendTo(player.id, {
          t: 'warn',
          message: `${text} is not in the word list.`,
        });
        return false;
      }
      clean.push(text);
    }
    this.answers.set(player.id, clean);
    if (this.allSubmitted()) this.endRound();
    return true;
  }

  // Autosaved sheet while typing (sent debounced by the client). Silent: no
  // validation warnings, no view resend — the draft is only a safety net for
  // the buzzer. A submitted sheet always supersedes it.
  actionDraft(player, msg) {
    if (this.phase !== 'play') return false;
    if (!this.answers.has(player.id)) return false;
    const raw = Array.isArray(msg.answers) ? msg.answers : [];
    if (raw.length > this.categories.length) return false;
    this.drafts.set(player.id, raw.slice(0, this.categories.length).map((a) => sanitizeAnswer(a)));
    return false;
  }

  // roundEnd: cast (or take back) a veto against another player's answer.
  // Any veto marks the word as not fitting — it scores nothing for its owner.
  actionVeto(player, msg) {
    if (this.phase !== 'roundEnd') return false;
    const target = typeof msg.target === 'string' ? msg.target : null;
    const cat = msg.category;
    if (!target || target === player.id) return false; // no vetoes on your own words
    if (!Number.isInteger(cat) || cat < 0 || cat >= this.categories.length) return false;
    if (!this.answers.has(target)) return false;
    const sheet = this.answers.get(target);
    if (!sheet || !normalizeAnswer(sheet[cat] || '')) return false; // nothing written there
    // Answers already disqualified by the duplicate rule score nothing with
    // or without a veto — no veto needed (the UI hides their ✕ too).
    const entry = this.roundResult?.find((e) => e.id === target);
    if (entry?.answers[cat]?.dup) return false;
    const key = `${target}|${cat}`;
    const voters = this.vetoes.get(key) || new Set();
    if (voters.has(player.id)) voters.delete(player.id);
    else voters.add(player.id);
    if (voters.size === 0) this.vetoes.delete(key);
    else this.vetoes.set(key, voters);
    this.refreshRoundResult();
    return true;
  }

  vetoCount(ownerId, cat) {
    const voters = this.vetoes.get(`${ownerId}|${cat}`);
    return voters ? voters.size : 0;
  }

  vetoedBy(ownerId, cat, voterId) {
    const voters = this.vetoes.get(`${ownerId}|${cat}`);
    return !!voters && voters.has(voterId);
  }

  // Re-score the current round after a veto change and rebuild the totals
  // from the round history (the live round's scores live in the last entry).
  refreshRoundResult() {
    this.roundResult = this.scoreRound();
    const last = this.history[this.history.length - 1];
    if (last && last.round === this.round) {
      last.entries = this.roundResult.map((e) => ({ id: e.id, score: e.score, answers: e.answers }));
    }
    this.recomputeTotals();
  }

  recomputeTotals() {
    const totals = new Map(this.ctx.players().map((p) => [p.id, 0]));
    for (const h of this.history) {
      for (const e of h.entries) {
        if (totals.has(e.id)) totals.set(e.id, (totals.get(e.id) || 0) + e.score);
      }
    }
    this.totals = totals;
  }

  allSubmitted() {
    return this.answers.size > 0 && [...this.answers.values()].every((a) => a !== null);
  }

  // ---------- scoring & reveal ----------

  endRound() {
    if (this.phase !== 'play') return;
    this.timer.clear();
    // The buzzer takes every player's written words even if they never hit
    // submit — an unsent draft becomes their sheet (answers that don't fit
    // simply score nothing at the reveal).
    for (const [id, draft] of this.drafts) {
      if (this.answers.get(id) === null && draft) this.answers.set(id, draft);
    }
    this.drafts.clear();
    this.roundResult = this.scoreRound();
    this.history.push({
      round: this.round,
      letter: this.letter,
      categories: [...this.categories],
      entries: this.roundResult.map((e) => ({ id: e.id, score: e.score, answers: e.answers })),
    });
    this.recomputeTotals();
    this.phase = 'roundEnd';
    this.roundReady.clear();
    // No reveal timer: the table votes to continue (everybody readies up).
    this.ctx.sendViews();
  }

  // 1 point per category whose answer is valid, that nobody else also wrote
  // (on the same category) and that nobody vetoed. "Valid" = starts with the
  // letter, at least two characters, not a repeat of one of your own answers
  // on the same sheet and — with the strict word list on — in the dictionary.
  // Invalid answers (e.g. taken from an unfinished sheet at the buzzer) just
  // score nothing; matching answers score nothing for everyone.
  scoreRound() {
    const letterLc = this.letter.toLowerCase();
    const strict = this.settings.strictWords;
    const valid = new Map(); // 'id|cat' -> boolean
    for (const [id, sheet] of this.answers) {
      if (!sheet) continue;
      const own = new Map(); // normalized answer -> times on this sheet
      for (const text of sheet) {
        const norm = normalizeAnswer(text || '');
        if (norm) own.set(norm, (own.get(norm) || 0) + 1);
      }
      for (let i = 0; i < this.categories.length; i++) {
        const norm = normalizeAnswer(sheet[i] || '');
        const ok = !!norm
          && norm[0] === letterLc
          && norm.length >= 2
          && own.get(norm) === 1
          && (!strict || answerWordsInDictionary(sheet[i]));
        valid.set(`${id}|${i}`, ok);
      }
    }
    const tally = this.categories.map(() => new Map());
    for (const [id, sheet] of this.answers) {
      if (!sheet) continue;
      for (let i = 0; i < sheet.length; i++) {
        if (!valid.get(`${id}|${i}`)) continue;
        const norm = normalizeAnswer(sheet[i]);
        tally[i].set(norm, (tally[i].get(norm) || 0) + 1);
      }
    }
    // Columns follow the player list (roster order) — scores don't reshuffle
    // the table; the standings list handles ranking.
    const entries = this.ctx.players().map((p) => {
      const sheet = this.answers.get(p.id);
      let score = 0;
      const answers = this.categories.map((_, i) => {
        const text = (sheet || [])[i] || '';
        const norm = normalizeAnswer(text);
        if (!norm) return { text: '', pts: 0, dup: false, vetoed: false, vetoes: 0 };
        const vetoes = this.vetoCount(p.id, i);
        const n = tally[i].get(norm) || 0;
        const pts = valid.get(`${p.id}|${i}`) && n === 1 && vetoes === 0 ? 1 : 0;
        score += pts;
        return { text, pts, dup: n > 1, vetoed: vetoes > 0, vetoes };
      });
      return { id: p.id, score, answers };
    });
    return entries;
  }

  nextRound() {
    if (this.phase !== 'roundEnd') return;
    this.timer.clear();
    if (this.round >= this.settings.rounds) this.finish();
    else this.beginRound();
  }

  finish() {
    this.timer.clear();
    this.phase = 'over';
    this.result = computeStandings(this.ctx.players(), (id) => this.totals.get(id) ?? 0);
    this.winners = this.result.winners;
    this.ctx.sendViews(); // final per-player views before the results screen
    this.ctx.end();
  }

  // ---------- roster changes ----------

  playerJoined(player) {
    if (this.phase === 'over') return;
    if (this.phase === 'settings') return; // newcomers must ready up themselves
    // Mid-round joiners join the CURRENT round with a blank sheet.
    if (!this.answers.has(player.id)) this.answers.set(player.id, null);
    if (!this.totals.has(player.id)) this.totals.set(player.id, 0);
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Scattergories cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    this.answers.delete(id); // their sheet leaves with them
    this.drafts.delete(id);
    this.totals.delete(id);
    this.roundReady.drop(id);
    // Their vetoes die with them; vetoes ON their words lose their target.
    for (const key of [...this.vetoes.keys()]) {
      const [owner] = key.split('|');
      if (owner === id) {
        this.vetoes.delete(key);
        continue;
      }
      const voters = this.vetoes.get(key);
      if (voters.delete(id) && voters.size === 0) this.vetoes.delete(key);
    }
    if (this.phase === 'roundEnd') this.refreshRoundResult();
    if (this.ctx.players().length < meta.minPlayers) {
      return this.ctx.abort('Scattergories cancelled — too few players left.');
    }
    if (this.phase === 'play' && this.allSubmitted()) this.endRound();
    if (this.phase === 'roundEnd' && this.roundReadyAll()) this.nextRound();
  }

  // ---------- per-player view ----------

  // Re-arm the answer clock a migration froze.
  resume() {
    if (this.phase === 'play' && this.timer.deadline) {
      this.timer.rearm(() => this.phase === 'play', () => this.endRound());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      // The sheet-writing round is everyone's turn; at round end the table
      // waits on whoever has not readied up yet.
      turn: this.phase === 'play' ? [...this.answers.keys()]
        : this.phase === 'roundEnd' ? [...this.answers.keys()].filter((pid) => !this.roundReady.isReady(pid))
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
    const common = {
      ...base,
      round: this.round,
      rounds: this.settings.rounds,
      letter: this.letter,
      categories: [...this.categories],
      scores: Object.fromEntries(this.totals),
    };
    if (this.phase === 'play') {
      return {
        ...common,
        answers: this.answers.get(id) ?? this.drafts.get(id) ?? null, // my sheet (draft until submitted)
        submitted: [...this.answers.entries()].filter(([, a]) => a !== null).map(([pid]) => pid),
        deadline: this.timer.deadline,
      };
    }
    if (this.phase === 'roundEnd') {
      const results = this.roundResult.map((e) => ({
        ...e,
        answers: e.answers.map((a, i) => ({ ...a, mine: this.vetoedBy(e.id, i, id) })),
      }));
      return {
        ...common,
        results,
        standings: computeStandings(this.ctx.players(), (pid) => this.totals.get(pid) ?? 0).entries,
        ready: this.roundReady.toObject(),
        deadline: 0, // no reveal timer — the continue vote runs the reveal
      };
    }
    return { ...common, result: this.result, history: this.history };
  }
}
