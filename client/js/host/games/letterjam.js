// Letter Jam — cooperative word deduction, adapted from the Czech Games
// Edition game by Ondra Skoupý (rules: czechgames.com). Every player holds a
// secret word of letter cards they can never see; everyone else can. Each
// round the table picks one cluegiver, who spells a word using ONLY letters
// they can see — other players' current letters, the nonplayer stands, earned
// bonus letters and the wildcard. The clue is placed as numbered tokens on the
// stands (never spoken!), so every player writes it down with a "?" wherever
// their own letter was used — and deduces what it must be.
//
// Privacy: a player's own letters (their row, their stand) live only in this
// session's memory and are NEVER included in their own view — not before the
// final reveal. Clue records are reconstructed per viewer: own positions come
// out as "?". Snapshots: a clue's letters are frozen when it is given, so
// later stand changes (move-ons, bonus guesses, discards) never rewrite what
// a clue said.
//
// Adaptation notes (physical → online): the host deals random dictionary
// words (the official setup app does the same); proposals are compared by
// metadata only — length, how many players/extra stands/bonus letters they use
// and whether the wildcard appears — never the word itself (the table votes
// with the same information the physical "announce your clue's shape" rule
// allows); clue tokens follow the official economy (red for a player's first
// clue(s), green afterwards; the center green unlocks when the reds are gone;
// an emptied nonplayer stack earns a green); move-ons are strictly
// left-to-right and require a clue for that position; a finished player feeds
// the team's bonus-letter pool by publicly guessing the letters drawn to their
// stand. The final round is the blind reveal: everyone arranges their cards
// face down (plus bonus letters/wildcard), and only then are the letters
// turned over — guessed-right letters and misspellings both score exactly like
// the physical score sheet. The single wildcard card can be used by one player
// in the final round; bonus letters are individual cards and equally
// exclusive. Letter Jam is licensed by Czech Games Edition; this adaptation
// credits the original.
import { dictionarySet, drawWordList } from '../data.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import { clampInt, shuffle, ReadyGate } from './shared.js';

export const meta = {
  id: 'letterjam',
  name: 'Letter Jam',
  desc: 'Co-op deduction: spell clue words from letters everyone can see except their own.',
  category: 'word',
  minPlayers: 2,
  maxPlayers: 6,
};

export const DEFAULT_SETTINGS = {
  wordLength: 5,     // letters per secret word (the classic game is 5)
  greenTokens: 9,    // green clue tokens in the box (red = one per player)
  strictWords: true, // final words must be real dictionary words
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.wordLength !== undefined) out.wordLength = clampInt(patch.wordLength, 3, 7, prev.wordLength);
  if (patch.greenTokens !== undefined) out.greenTokens = clampInt(patch.greenTokens, 4, 15, prev.greenTokens);
  if (patch.strictWords !== undefined) {
    out.strictWords = patch.strictWords === true || patch.strictWords === 'yes'
      ? true
      : patch.strictWords === false || patch.strictWords === 'no' ? false : prev.strictWords;
  }
  return out;
}

export function create(ctx) {
  const session = new LetterJam(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

// ---------- the letter deck ----------
// 64 letter cards. The physical deck has no J, Q, V, X or Z (they are grayed
// out on the official guessing sheet) — spell those with the wildcard.
export const DECK_DIST = {
  A: 5, B: 2, C: 3, D: 3, E: 6, F: 2, G: 2, H: 2, I: 5, K: 1, L: 3,
  M: 2, N: 4, O: 4, P: 2, R: 4, S: 4, T: 5, U: 3, W: 1, Y: 1,
};
const DECK_LETTERS = new Set(Object.keys(DECK_DIST));
export const DECK_SIZE = Object.values(DECK_DIST).reduce((a, b) => a + b, 0); // 64

const STANDS = 6;         // the game always plays with six stands
const STACK_SIZE = 8;     // cards dealt to each nonplayer stand (adaptation)
const redsPerPlayer = (p) => (p <= 2 ? 3 : p === 3 ? 2 : 1);

const RATING_BANDS = [
  [80, 'supersweet 🍭'], [64, 'delicious 🍰'], [48, 'yummy 🍪'],
  [32, 'tasty 🍯'], [16, 'edible 🥄'], [0, 'half-baked 🥴'],
];

function buildDeck() {
  const cards = [];
  for (const [letter, n] of Object.entries(DECK_DIST)) {
    for (let i = 0; i < n; i++) cards.push(letter);
  }
  return cards;
}

// Secret words: common words first (the drawing-word pack), dictionary fill
// behind it — both filtered to the deck's letters, so no J/Q/V/X/Z ever lands
// in a row and no player needs the wildcard for their own word.
function wordCandidates(length) {
  const dict = dictionarySet();
  const fits = (w) => w.length === length && /^[A-Z]+$/.test(w) && [...w].every((c) => DECK_LETTERS.has(c));
  const common = drawWordList().map((w) => w.toUpperCase()).filter(fits).filter((w) => dict.has(w));
  const pool = common.length >= 8 ? common : [...dict].filter(fits);
  return pool;
}

const LETTER_RE = /^[A-Z]$/;

class LetterJam {
  constructor(ctx) {
    this.ctx = ctx;
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.phase = 'settings'; // settings | clue | mark | final | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.order = [];        // seated player ids, in stand order (players first)
    this.everSeated = new Set();
    this.names = new Map(); // id -> last known name
    // Per-player private state — keyed by id so reconnects restore everything.
    this.row = new Map();     // id -> [letters] (never leaves this class for its owner)
    this.word = new Map();    // id -> the dealt word (host memory only; tests & reveal)
    this.pointer = new Map(); // id -> index of the current letter
    this.sheet = new Map();   // id -> [{ clues: [text], guess: letter|null }]
    this.given = new Map();   // id -> red-token clues already given
    this.done = new Set();    // ids through their whole row (bonus-letter stage)
    this.stand = new Map();   // id -> stand index (kept forever, for rejoin)
    this.rpp = 1;             // red clues per player, fixed at the deal
    // Table state.
    this.stands = [];       // 6 × { kind, label, playerId?, letter, stack?, stackEmpty? }
    this.bonus = [];        // team bonus letters (instances)
    this.drawPile = [];
    this.greensLocked = 0;  // under nonplayer stacks + the center flower
    this.greensAvailable = 0;
    this.centerUnlocked = false;
    this.centerUnlockN = 1; // fixed at the deal (2–3 player tables get three)
    this.round = 0;
    // Clue-choice phase.
    this.proposals = new Map(); // authorId -> { id, sources }
    this.nextProposalId = 1;
    this.votes = new Map();     // voterId -> proposal id | 'skip'
    // Mark phase.
    this.clue = null;         // { round, giver, sources, letters }
    this.involved = new Set();  // not-done players whose letter was used
    this.bonusAsked = new Set(); // done players whose stand letter was used
    this.decisions = new Map(); // id -> 'move' | 'stay' (public as they land)
    this.submitted = new Set();
    // End-early vote (unanimous → skip to the final reveal).
    this.endVotes = new Set();
    // Final phase.
    this.attempts = new Map();      // id -> { slots, extras }
    this.reservedBonus = new Map(); // bonus index -> playerId
    this.reservedWild = null;       // playerId (one wildcard card)
    this.history = [];      // every clue ever given: { round, giver, sources, letters }
    this.log = [];
    this.result = null;
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'propose': return this.actionPropose(player, msg);
      case 'vote': return this.actionVote(player, msg);
      case 'mark': return this.actionMark(player, msg);
      case 'moveOn': return this.actionMoveOn(player, msg);
      case 'bonusGuess': return this.actionBonusGuess(player, msg);
      case 'recordGuess': return this.actionRecordGuess(player, msg);
      case 'endGame': return this.actionEndGame(player);
      case 'finalWord': return this.actionFinalWord(player, msg);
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

  startGame() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    const length = this.settings.wordLength;
    const candidates = wordCandidates(length);
    if (candidates.length < roster.length) {
      return this.ctx.abort('Letter Jam cancelled — the word list failed to load.');
    }
    this.order = roster.map((p) => p.id);
    this.everSeated = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);
    this.stand = new Map(this.order.map((id, i) => [id, i]));
    // Red-token allowance per player is fixed by the table size at deal time
    // (a leaver must not resize the economy mid-game).
    this.rpp = redsPerPlayer(roster.length);

    // Deal: one random word per player, letters shuffled into their row.
    const picks = shuffle([...candidates], this.rng).slice(0, roster.length);
    this.row = new Map();
    this.word = new Map();
    this.pointer = new Map();
    this.sheet = new Map();
    this.given = new Map();
    this.done = new Set();
    const used = [];
    this.order.forEach((id, i) => {
      const letters = shuffle([...picks[i]], this.rng);
      this.row.set(id, letters);
      this.word.set(id, picks[i]);
      this.pointer.set(id, 0);
      this.sheet.set(id, letters.map(() => ({ clues: [], guess: null })));
      this.given.set(id, 0);
      used.push(...letters);
    });

    // The deck: every card not dealt into a word, shuffled; nonplayer stacks
    // come off the top, the rest is the draw pile (bonus letters, refills).
    const deck = shuffle(buildDeck().filter((c) => {
      const i = used.indexOf(c);
      if (i === -1) return true;
      used.splice(i, 1);
      return false;
    }), this.rng);
    this.stands = [];
    this.order.forEach((id, i) => {
      this.stands.push({ kind: 'player', label: this.names.get(id), playerId: id, letter: this.row.get(id)[0] });
    });
    for (let s = this.order.length; s < STANDS; s++) {
      const stack = deck.splice(0, STACK_SIZE);
      this.stands.push({
        kind: 'nonplayer', label: `Extra ${s - this.order.length + 1}`,
        letter: stack.pop(), stack, stackEmpty: false,
      });
    }
    this.drawPile = deck;
    this.bonus = [];

    // Clue tokens: red = one per player (two in 3-player games, three with
    // two); greens sit on the setup card — locked under the nonplayer stacks
    // and in the center flower until earned.
    const locked = 1 + (STANDS - this.order.length);
    this.greensLocked = Math.min(this.settings.greenTokens, locked);
    this.greensAvailable = Math.max(0, this.settings.greenTokens - this.greensLocked);
    this.centerUnlocked = false;
    this.centerUnlockN = roster.length <= 3 ? 3 : 1; // greens when the reds run dry
    this.round = 1;
    this.proposals.clear();
    this.votes.clear();
    this.clue = null;
    this.involved.clear();
    this.bonusAsked.clear();
    this.decisions.clear();
    this.submitted.clear();
    this.endVotes.clear();
    this.attempts.clear();
    this.reservedBonus.clear();
    this.reservedWild = null;
    this.history = [];
    this.result = null;
    this.phase = 'clue';
    this.addLog(`Words are dealt — ${length} letters each, face down. Find words built from the letters you can see and discuss clues in chat.`);
    this.addLog('You never see your own letters. The cluegiver spells with tokens — write the clue down with ? in your own spots.');
  }

  // ---------- helpers ----------

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  name(id) {
    return this.names.get(id) ?? 'Someone';
  }

  redAllowance(id) {
    return Math.max(0, this.rpp - (this.given.get(id) ?? 0));
  }

  redsLeft() {
    return this.order.reduce((sum, id) => sum + this.redAllowance(id), 0);
  }

  drawLetter() {
    if (this.drawPile.length === 0) this.drawPile = shuffle(buildDeck(), this.rng);
    return this.drawPile.pop();
  }

  // A clue proposal: an ordered list of sources — { s: standIndex },
  // { b: bonusIndex } or { w: true }. Returns an error string or null.
  proposalError(authorId, sources) {
    if (!Array.isArray(sources) || sources.length < 2 || sources.length > 16) {
      return 'A clue needs 2–16 letters.';
    }
    const myStand = this.stand.get(authorId);
    for (const src of sources) {
      if (!src || typeof src !== 'object') return 'Broken clue.';
      if (src.s !== undefined) {
        const stand = this.stands[src.s];
        if (!stand) return 'No such stand.';
        if (src.s === myStand) return 'You cannot use your own letter — nobody can see it.';
        if (!stand.letter) return 'That stand has no letter.';
      } else if (src.b !== undefined) {
        if (!this.bonus[src.b]) return 'No such bonus letter.';
      } else if (!src.w) {
        return 'Broken clue.';
      }
    }
    // Token economy: giving a clue needs a token — a red one if the giver
    // still has their allowance, otherwise a green from the table.
    if (this.redAllowance(authorId) === 0 && this.greensAvailable === 0) {
      return 'No clue tokens left for you — let someone with a red token give this one.';
    }
    return null;
  }

  proposalMeta(sources) {
    const players = new Set();
    const extras = new Set();
    let bonus = 0;
    let wild = false;
    for (const src of sources) {
      if (src.s !== undefined) {
        const stand = this.stands[src.s];
        if (stand.kind === 'player') players.add(src.s);
        else extras.add(src.s);
      } else if (src.b !== undefined) bonus += 1;
      else wild = true;
    }
    return { len: sources.length, players: players.size, extras: extras.size, bonus, wild };
  }

  // ---------- clue-choice phase ----------

  actionPropose(player, msg) {
    if (this.phase !== 'clue' || !this.order.includes(player.id)) return false;
    const err = this.proposalError(player.id, msg.sources);
    if (err) {
      this.ctx.sendTo(player.id, { t: 'warn', message: err });
      return false;
    }
    const prior = this.proposals.get(player.id);
    if (prior) {
      // Replacing a proposal strands its votes — the voters choose again.
      for (const [voter, choice] of this.votes) {
        if (choice === prior.id) this.votes.delete(voter);
      }
    }
    this.proposals.set(player.id, { id: this.nextProposalId++, sources: msg.sources.map((s) => ({ ...s })) });
    return true;
  }

  actionVote(player, msg) {
    if (this.phase !== 'clue' || !this.order.includes(player.id)) return false;
    const choice = msg.choice;
    if (choice !== 'skip') {
      const proposal = [...this.proposals.values()].find((p) => p.id === choice);
      if (!proposal) return false;
    }
    if (this.votes.get(player.id) === choice) this.votes.delete(player.id);
    else this.votes.set(player.id, choice);
    if (this.order.every((id) => this.votes.has(id))) this.resolveVotes();
    return true;
  }

  resolveVotes() {
    const tally = new Map();
    for (const choice of this.votes.values()) tally.set(choice, (tally.get(choice) || 0) + 1);
    const sorted = [...tally.entries()].sort((a, b) => b[1] - a[1]);
    const top = sorted.filter(([, n]) => n === sorted[0][1]).map(([c]) => c);
    const winner = top[Math.floor(this.rng() * top.length)];
    this.votes.clear();
    if (winner === 'skip') {
      this.addLog(`Round ${this.round}: the table gives no clue.`);
      return this.endRound();
    }
    const giver = [...this.proposals.entries()].find(([, p]) => p.id === winner)?.[0];
    const proposal = giver ? this.proposals.get(giver) : null;
    this.proposals.clear();
    if (!proposal || !giver) return this.endRound(); // proposal vanished between casting and resolution
    // Tokens: red allowance first, green afterwards (the official order).
    let token;
    if (this.redAllowance(giver) > 0) {
      this.given.set(giver, (this.given.get(giver) ?? 0) + 1);
      token = 'red';
    } else if (this.greensAvailable > 0) {
      this.greensAvailable -= 1;
      token = 'green';
    } else {
      return this.endRound(); // token economy drained mid-round — endRound decides continue vs final reveal
    }
    this.giveClue(giver, proposal.sources, token);
  }

  // Freeze the clue: the letters it referenced are snapshotted NOW, so later
  // stand changes never rewrite the record. Per-viewer reconstructions hide
  // the viewer's own letter behind a "?".
  giveClue(giver, sources, token) {
    const letters = sources.map((src) => {
      if (src.s !== undefined) return this.stands[src.s].letter;
      if (src.b !== undefined) return this.bonus[src.b];
      return null; // wildcard — its letter is the giver's secret
    });
    this.clue = { round: this.round, giver, sources, letters };
    this.history.push({ round: this.round, giver, sources, letters });
    this.involved.clear();
    this.bonusAsked.clear();
    this.submitted.clear();
    this.decisions.clear();
    for (const src of sources) {
      if (src.s === undefined) continue;
      const stand = this.stands[src.s];
      if (stand.kind !== 'player' || !stand.playerId) continue;
      const id = stand.playerId;
      if (this.done.has(id)) this.bonusAsked.add(id);
      else {
        this.involved.add(id);
        // Their guessing sheet gains the clue with ? in their own spots.
        const pos = this.sheet.get(id)[this.pointer.get(id)];
        pos.clues.push(this.reconstruct(id, sources, letters));
      }
    }
    this.phase = 'mark';
    this.addLog(`Round ${this.round}: ${this.name(giver)} gives a ${sources.length}-letter clue (${token} token).`);
    if (this.involved.size === 0 && this.bonusAsked.size === 0) this.endRound(); // nobody's letter was used
  }

  // The clue as ONE player sees it: their own stand's letters become "?".
  reconstruct(id, sources, letters) {
    const myStand = this.stand.get(id);
    return sources.map((src, i) => {
      if (src.s !== undefined) return src.s === myStand ? '?' : letters[i];
      if (src.b !== undefined) return letters[i];
      return '*';
    }).join('');
  }

  // ---------- mark phase ----------

  actionMark(player, msg) {
    if (this.phase !== 'mark' || !this.involved.has(player.id)) return false;
    if (this.submitted.has(player.id)) return false;
    const guess = typeof msg.guess === 'string' ? msg.guess.trim().toUpperCase() : null;
    if (guess !== null && !LETTER_RE.test(guess)) return false;
    const moveOn = msg.moveOn === true;
    const pos = this.sheet.get(player.id)[this.pointer.get(player.id)];
    if (guess) pos.guess = guess;
    this.decisions.set(player.id, moveOn ? 'move' : 'stay');
    this.submitted.add(player.id);
    this.checkMarkDone();
    return true;
  }

  // Uninvolved players can still move on (they were clued in an earlier
  // round) — the toggle can be made any time between round ends.
  actionMoveOn(player, msg) {
    if ((this.phase !== 'mark' && this.phase !== 'clue') || !this.order.includes(player.id)) return false;
    if (this.done.has(player.id) || this.involved.has(player.id)) return false;
    const pos = this.sheet.get(player.id)[this.pointer.get(player.id)];
    if (pos.clues.length === 0) {
      this.ctx.sendTo(player.id, { t: 'warn', message: 'You need a clue for this letter before you can move on.' });
      return false;
    }
    if (this.decisions.get(player.id) === 'move') this.decisions.delete(player.id);
    else this.decisions.set(player.id, 'move');
    return true;
  }

  // Editing the sheet's ??? column: sets or clears the recorded guess for
  // one letter of the player's word. Every clue row for that card shows the
  // same guess, so one edit updates all of them — the guess boxes below the
  // grid mirror it too. The mark action still drives the round flow
  // (stay / move on) — this only maintains the record.
  actionRecordGuess(player, msg) {
    if (this.phase !== 'clue' && this.phase !== 'mark' && this.phase !== 'final') return false;
    if (!this.order.includes(player.id)) return false;
    const position = Number(msg.position);
    const row = this.row.get(player.id);
    if (!Number.isInteger(position) || position < 0 || position >= row.length) return false;
    const letter = typeof msg.letter === 'string' ? msg.letter.trim().toUpperCase() : '';
    if (letter && !LETTER_RE.test(letter)) return false;
    this.sheet.get(player.id)[position].guess = letter || null;
    return true;
  }

  // A finished player publicly guesses the letter drawn to their stand.
  actionBonusGuess(player, msg) {
    if (this.phase !== 'mark' || !this.bonusAsked.has(player.id)) return false;
    if (this.submitted.has(player.id)) return false;
    const stand = this.stands[this.stand.get(player.id)];
    const letter = stand.letter;
    const guess = typeof msg.guess === 'string' ? msg.guess.toUpperCase() : '';
    if (guess === 'PASS') {
      this.submitted.add(player.id);
      this.addLog(`${this.name(player.id)} keeps their letter to themselves.`);
    } else if (LETTER_RE.test(guess)) {
      if (guess === letter) {
        this.bonus.push(letter);
        this.addLog(`${this.name(player.id)} guesses ${guess} — correct! It joins the bonus letters.`);
      } else {
        this.addLog(`${this.name(player.id)} guesses ${guess} — wrong, the ${letter} is discarded.`);
      }
      stand.letter = this.drawLetter();
      this.submitted.add(player.id);
    } else {
      return false;
    }
    this.checkMarkDone();
    return true;
  }

  checkMarkDone() {
    for (const id of this.involved) if (!this.submitted.has(id)) return;
    for (const id of this.bonusAsked) if (!this.submitted.has(id)) return;
    this.endRound();
  }

  // ---------- round end ----------

  endRound() {
    if (this.order.length === 0) return this.ctx.abort('Letter Jam cancelled — everyone left.');
    const movers = this.order.filter((id) => !this.done.has(id) && this.decisions.get(id) === 'move');
    for (const id of movers) {
      const pointer = this.pointer.get(id) + 1;
      this.pointer.set(id, pointer);
      const stand = this.stands[this.stand.get(id)];
      if (pointer >= this.row.get(id).length) {
        this.done.add(id);
        stand.letter = this.drawLetter();
        this.addLog(`${this.name(id)} finished their word — new letters they draw can become bonus letters.`);
      } else {
        stand.letter = this.row.get(id)[pointer]; // the stand slides to the next card
      }
    }
    if (movers.length) this.addLog(`${movers.map((id) => this.name(id)).join(' and ')} moved on.`);

    // Stands used in the clue: nonplayers discard and draw; ghost stands
    // (players who left) simply lose their letter. Bonus letters used in the
    // clue are discarded — they were spent. (A skipped round has no clue.)
    if (this.clue) {
      for (const src of this.clue.sources) {
        if (src.s === undefined) continue;
        const stand = this.stands[src.s];
        if (stand.kind === 'nonplayer') {
          if (stand.stack.length > 0) stand.letter = stand.stack.pop();
          else stand.letter = this.drawLetter();
          if (stand.stack.length === 0 && !stand.stackEmpty) {
            stand.stackEmpty = true;
            this.greensLocked -= 1;
            this.greensAvailable += 1;
            this.addLog(`${stand.label}'s stack ran dry — the team earns a green clue token.`);
          }
        } else if (stand.kind === 'ghost') {
          stand.letter = null;
        }
      }
      const spentBonus = [...new Set(this.clue.sources.filter((s) => s.b !== undefined).map((s) => s.b))];
      for (const i of spentBonus.sort((a, b) => b - a)) this.bonus.splice(i, 1);
    }

    // All reds spent → the center green(s) unlock.
    if (!this.centerUnlocked && this.redsLeft() === 0) {
      this.centerUnlocked = true;
      const n = Math.min(this.centerUnlockN, this.greensLocked);
      this.greensLocked -= n;
      this.greensAvailable += n;
      this.addLog(`All red tokens spent — ${n} green token${n === 1 ? '' : 's'} unlocked.`);
    }

    // Out of clues, or nothing left to deduce: on to the final reveal.
    if (this.order.every((id) => this.done.has(id))) {
      this.addLog('Everyone is through their word — time to spell!');
      return this.toFinal();
    }
    if (this.redsLeft() === 0 && this.greensAvailable === 0) {
      this.addLog('The clue tokens are gone — time to spell!');
      return this.toFinal();
    }

    this.round += 1;
    this.clue = null;
    this.involved.clear();
    this.bonusAsked.clear();
    this.decisions.clear();
    this.submitted.clear();
    this.proposals.clear();
    this.votes.clear();
    this.endVotes.clear();
    this.phase = 'clue';
  }

  // ---------- end-early vote ----------

  actionEndGame(player) {
    if ((this.phase !== 'clue' && this.phase !== 'mark') || !this.order.includes(player.id)) return false;
    if (this.endVotes.has(player.id)) this.endVotes.delete(player.id);
    else this.endVotes.add(player.id);
    if (this.endVotes.size >= this.order.length) {
      this.addLog('The table agrees — time to spell!');
      this.endVotes.clear();
      this.toFinal();
    }
    return true;
  }

  toFinal() {
    this.phase = 'final';
    this.clue = null;
    this.attempts.clear();
    this.reservedBonus.clear();
    this.reservedWild = null;
    this.addLog('Arrange your letters (plus bonus letters or the wildcard) into a word — cards stay face down until everyone is in.');
  }

  // ---------- final phase ----------

  actionFinalWord(player, msg) {
    if (this.phase !== 'final' || !this.order.includes(player.id)) return false;
    const err = this.finalError(player.id, msg);
    if (err) {
      this.ctx.sendTo(player.id, { t: 'warn', message: err });
      return false;
    }
    // Reserve the shared cards for this player (a resubmit releases old ones).
    for (const [b, holder] of [...this.reservedBonus]) {
      if (holder === player.id) this.reservedBonus.delete(b);
    }
    if (this.reservedWild === player.id) this.reservedWild = null;
    for (const used of this.finalBonusUses(msg)) {
      this.reservedBonus.set(used, player.id);
    }
    if (this.finalUsesWild(msg)) this.reservedWild = player.id;
    this.attempts.set(player.id, { slots: msg.slots, extras: msg.extras });
    if (this.order.every((id) => this.attempts.has(id))) this.resolveFinal();
    return true;
  }

  // Bonus-letter instances a final-word payload touches (covers + extras).
  finalBonusUses(msg) {
    const uses = [];
    for (const slot of msg.slots) {
      if (slot.cover?.b !== undefined) uses.push(slot.cover.b);
    }
    for (const ex of msg.extras) {
      if (ex.b !== undefined) uses.push(ex.b);
    }
    return uses;
  }

  finalUsesWild(msg) {
    return msg.slots.some((slot) => slot.cover?.w !== undefined) || msg.extras.some((ex) => ex.w !== undefined);
  }

  // Structural validation only — letter BELIEFS are free (that is the game);
  // every card must be placed exactly once, and shared cards (bonus letters,
  // the single wildcard) can serve one player only.
  finalError(id, msg) {
    const row = this.row.get(id);
    const slots = msg?.slots;
    const extras = msg?.extras;
    if (!Array.isArray(slots) || slots.length !== row.length) {
      return `Place all ${row.length} of your letters.`;
    }
    if (!Array.isArray(extras)) return 'Broken word.';
    const cards = new Set();
    const usedBonus = new Set();
    let wild = 0;
    for (const slot of slots) {
      if (!slot || typeof slot !== 'object') return 'Broken word.';
      const card = slot.card;
      if (!Number.isInteger(card) || card < 0 || card >= row.length) return 'Broken word.';
      if (cards.has(card)) return 'Each letter card can only be used once.';
      cards.add(card);
      if (slot.cover) {
        if (slot.cover.b !== undefined) {
          if (!Number.isInteger(slot.cover.b) || !this.bonus[slot.cover.b]) return 'No such bonus letter.';
          if (usedBonus.has(slot.cover.b)) return 'That bonus letter is used twice.';
          usedBonus.add(slot.cover.b);
        } else if (slot.cover.w !== undefined) {
          if (!LETTER_RE.test(slot.cover.w)) return 'The wildcard needs a letter.';
          wild += 1;
        } else return 'Broken word.';
      } else if (!LETTER_RE.test(slot.letter ?? '')) {
        return 'Every placed card needs your best-guess letter.';
      }
    }
    for (const ex of extras) {
      if (!ex || typeof ex !== 'object') return 'Broken word.';
      if (ex.b !== undefined) {
        if (!Number.isInteger(ex.b) || !this.bonus[ex.b]) return 'No such bonus letter.';
        if (usedBonus.has(ex.b)) return 'That bonus letter is used twice.';
        usedBonus.add(ex.b);
      } else if (ex.w !== undefined) {
        if (!LETTER_RE.test(ex.w)) return 'The wildcard needs a letter.';
        wild += 1;
      } else return 'Broken word.';
    }
    if (wild > 1) return 'One wildcard only.';
    for (const b of usedBonus) {
      const holder = this.reservedBonus.get(b);
      if (holder !== undefined && holder !== id) return `${this.name(holder)} already used the ${this.bonus[b]}.`;
    }
    if (wild > 0 && this.reservedWild !== null && this.reservedWild !== id) {
      return `${this.name(this.reservedWild)} already used the wildcard.`;
    }
    return null;
  }

  resolveFinal() {
    const dict = dictionarySet();
    const attempts = [];
    let total = 0;
    let allCorrect = true;
    for (const id of this.order) {
      const attempt = this.attempts.get(id);
      const row = this.row.get(id);
      if (!attempt) {
        allCorrect = false;
        attempts.push({ id, name: this.name(id), intended: '', actual: '', correct: false, score: 0, correctGuesses: 0, letters: row });
        continue;
      }
      let intended = '';
      let actual = '';
      let correctGuesses = 0;
      for (const slot of attempt.slots) {
        if (slot.cover) {
          const L = slot.cover.b !== undefined ? this.bonus[slot.cover.b] : slot.cover.w;
          intended += L;
          actual += L;
        } else {
          intended += slot.letter;
          const real = row[slot.card];
          actual += real;
          if (real === slot.letter) correctGuesses += 1;
        }
      }
      for (const ex of attempt.extras) {
        const L = ex.b !== undefined ? this.bonus[ex.b] : ex.w;
        intended += L;
        actual += L;
      }
      const correct = intended === actual && (!this.settings.strictWords || dict.has(actual));
      const score = correct
        ? 3 * row.length + attempt.extras.length + this.greensAvailable
        : correctGuesses;
      total += score;
      if (!correct) allCorrect = false;
      attempts.push({
        id, name: this.name(id), intended, actual, correct, score, correctGuesses, letters: row,
      });
    }
    const band = RATING_BANDS.find(([min]) => total >= min)?.[1] ?? RATING_BANDS[RATING_BANDS.length - 1][1];
    this.result = {
      attempts,
      total,
      band,
      greensLeft: this.greensAvailable,
      strictWords: this.settings.strictWords,
      clues: this.history.map((h) => ({
        round: h.round,
        giver: h.giver,
        giverName: this.name(h.giver),
        text: h.sources.map((src, i) => {
          if (src.s !== undefined) return h.letters[i] ?? '*';
          if (src.b !== undefined) return h.letters[i] ?? '*';
          return '*';
        }).join(''),
      })),
      rows: this.order.map((id) => ({ id, name: this.name(id), letters: this.row.get(id) })),
      winners: allCorrect ? [...this.order] : [],
      reason: allCorrect ? 'all-spelled' : 'incomplete',
    };
    this.phase = 'over';
    this.addLog(allCorrect
      ? `Every word spelled! ${total} points — ${band}.`
      : `${total} points — ${band}.`);
    this.ctx.sendViews(); // final views first (everything revealed)…
    this.ctx.end();       // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id);
      return;
    }
    if (this.phase === 'over') return;
    if (this.everSeated.has(player.id) && !this.order.includes(player.id)) {
      // Reconnecting player: their stand, row, sheet and progress are intact.
      this.order.push(player.id);
      this.stands[this.stand.get(player.id)].kind = 'player';
      this.addLog(`${player.name} is back.`);
      if (this.phase === 'mark') {
        // Re-check whether the current clue involves them.
        for (const src of this.clue.sources) {
          if (src.s !== undefined && this.stands[src.s].playerId === player.id) {
            if (this.done.has(player.id)) this.bonusAsked.add(player.id);
            else this.involved.add(player.id);
          }
        }
      }
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Letter Jam cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      const stand = this.stands[this.stand.get(id)];
      if (stand) {
        stand.kind = 'ghost';
        stand.label = `${this.name(id)} (left)`;
      }
      this.addLog(`${this.name(id)} left — their stand stays for its letter, then goes dark.`);
    }
    this.proposals.delete(id);
    const live = new Set([...this.proposals.values()].map((p) => p.id));
    for (const [voter, choice] of [...this.votes]) {
      // The leaver's own vote dies, and so do votes on a proposal that just
      // lost its author — those voters choose again.
      if (voter === id || (choice !== 'skip' && !live.has(choice))) this.votes.delete(voter);
    }
    this.involved.delete(id);
    this.bonusAsked.delete(id);
    this.submitted.delete(id);
    this.decisions.delete(id);
    this.endVotes.delete(id);
    if (this.reservedWild === id) this.reservedWild = null;
    for (const [b, holder] of [...this.reservedBonus]) {
      if (holder === id) this.reservedBonus.delete(b);
    }
    this.attempts.delete(id);
    if (this.phase === 'clue' && this.order.length > 0 && this.order.every((p) => this.votes.has(p))) {
      this.resolveVotes();
    }
    if (this.phase === 'mark') this.checkMarkDone();
    if (this.phase === 'final' && this.order.length > 0 && this.order.every((p) => this.attempts.has(p))) {
      this.resolveFinal();
    }
    if (this.phase !== 'over') this.ctx.sendViews();
  }

  // ---------- views ----------

  // Clue sources for one viewer: their own stand's letter is erased (they
  // must never learn it from a view).
  sourcesFor(id, sources, letters) {
    const myStand = this.stand.get(id);
    return sources.map((src, i) => ({
      ...src,
      letter: src.s !== undefined && src.s === myStand ? null : letters?.[i] ?? null,
    }));
  }

  standView(stand, myId) {
    const mine = stand.kind === 'player' && stand.playerId === myId;
    return {
      kind: stand.kind,
      label: stand.label,
      playerId: stand.playerId ?? null,
      letter: mine ? null : stand.letter ?? null,
      stack: stand.kind === 'nonplayer' ? stand.stack.length : null,
      mine,
    };
  }

  // The roster's turn badges: every player who still owes the table an
  // action. The clue round is everyone's turn until they have voted; in the
  // mark phase a clue can touch several players' letters at once; in the
  // final phase everyone still owes their blind word.
  pendingActors() {
    if (this.phase === 'clue') {
      return this.order.filter((id) => !this.votes.has(id));
    }
    if (this.phase === 'mark') {
      return this.order.filter((id) => (this.involved.has(id) || this.bonusAsked.has(id)) && !this.submitted.has(id));
    }
    if (this.phase === 'final') {
      return this.order.filter((id) => !this.attempts.has(id));
    }
    return null;
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      round: this.round,
      settings: { ...this.settings },
      bonus: [...this.bonus],
      tokens: { reds: this.redsLeft(), greens: this.greensAvailable, locked: this.greensLocked },
      log: this.log.slice(-12),
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    const seated = this.order.includes(id);
    const common = {
      ...base,
      seated,
      stands: this.stands.map((st) => this.standView(st, id)),
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        stand: this.stand.get(pid),
        pointer: this.pointer.get(pid),
        rowLen: this.row.get(pid)?.length ?? 0,
        done: this.done.has(pid),
        decision: this.decisions.get(pid) ?? null,
        submitted: this.submitted.has(pid),
      })),
      turn: this.pendingActors(),
    };
    if (this.phase === 'over') {
      return { ...common, result: this.result };
    }

    const me = seated ? {
      stand: this.stand.get(id),
      pointer: this.pointer.get(id),
      rowLen: this.row.get(id).length,
      done: this.done.has(id),
      // Private guessing sheet: clue texts (with ?) and recorded guesses.
      positions: this.sheet.get(id).map((p) => ({ clues: [...p.clues], guess: p.guess })),
    } : null;

    const history = this.history.map((h) => ({
      round: h.round,
      giver: h.giver,
      giverName: this.names.get(h.giver) ?? '?',
      sources: this.sourcesFor(id, h.sources, h.letters),
    }));
    if (this.phase === 'clue') {
      const proposals = [...this.proposals.entries()].map(([author, p]) => ({
        id: p.id,
        author,
        mine: author === id,
        sources: author === id ? p.sources : null,
        meta: this.proposalMeta(p.sources),
      }));
      return {
        ...common, me, history,
        proposals,
        votes: Object.fromEntries(this.votes),
        endVotes: [...this.endVotes],
      };
    }
    if (this.phase === 'mark') {
      return {
        ...common, me, history,
        clue: this.clue ? {
          round: this.clue.round,
          giver: this.clue.giver,
          sources: this.sourcesFor(id, this.clue.sources, this.clue.letters),
        } : null,
        involved: [...this.involved],
        bonusAsked: [...this.bonusAsked],
        myInvolved: this.involved.has(id),
        myBonusAsked: this.bonusAsked.has(id),
        mySubmitted: this.submitted.has(id),
        decisions: Object.fromEntries(this.decisions),
        endVotes: [...this.endVotes],
      };
    }
    // final
    return {
      ...common, me, history,
      attempts: [...this.attempts.keys()],
      myAttempt: this.attempts.has(id),
      reservedBonus: [...this.reservedBonus.entries()].filter(([b, holder]) => holder !== id).map(([b]) => b),
      reservedWild: this.reservedWild !== null && this.reservedWild !== id,
      endVotes: [],
    };
  }

}
