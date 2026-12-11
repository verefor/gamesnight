// Hangman: rounds where every player gets a turn at setting a secret word
// (private!). The non-masters take turns guessing letters; a correct guess
// lets you keep going, six wrong guesses hang the guessers and the master
// scores. Each player sets one word per game; most points after the last
// word wins.
//
// Privacy: the secret word lives only in this session's memory. It is included
// in a player's view ONLY for the round's master while the round runs, and for
// everyone once the round is over (reveal via lastRound). Never broadcast.
import { sanitizeSecretWord, computeStandings } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'hangman',
  name: 'Hangman',
  desc: 'Every player sets a secret word in turn; the others guess it letter by letter. Most points wins.',
  category: 'word',
  minPlayers: 2,
  maxPlayers: 12,
};

const MAX_MISSES = 6;

// Session lifecycle contract (see games/manager.js):
//   create(ctx) -> session with start(), action(player, msg), view(playerId),
//                  playerJoined(player), playerLeft(id)
//   ctx: { players(), sendTo(id, obj), broadcast(obj), sendViews(), end(), abort(text) }
//   start() must deliver the initial per-player views itself (ctx.sendViews()).
//   action() returns false when the input was invalid/ignored (no view resend);
//   playerJoined/playerLeft mutate state and the manager re-sends views after,
//   unless the session ended itself (end/abort) mid-call.
export function create(ctx) {
  const session = new Hangman(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

function maskWord(word, guessed) {
  let out = '';
  for (const ch of word) {
    if (/[A-Z]/.test(ch)) out += guessed.includes(ch) ? ch : '_';
    else out += ch;
  }
  return out;
}

class Hangman {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'setup'; // setup | guess | over
    this.turnOrder = []; // every player sets one word, in this order
    this.turnIdx = 0; // index into turnOrder of the current master
    this.guessOrder = []; // guesser rotation for the current word
    this.guessIdx = 0;
    this.masterId = null; // word master of the current round
    this.word = null; // secret; never leaked into guesser views
    this.guessed = []; // letters in guess order (for display)
    this.misses = 0;
    this.scores = new Map(); // playerId -> points
    this.lastRound = null; // { round, word, win, winners, gains } for the round that just ended
    this.result = null;
  }

  start() {
    const players = this.ctx.players();
    this.scores = new Map(players.map((p) => [p.id, 0]));
    // Roster order: each player sets exactly one word, then the game ends.
    this.turnOrder = players.map((p) => p.id);
    this.turnIdx = 0;
    this.lastRound = null;
    this.startTurn();
  }

  get round() {
    return this.turnIdx + 1; // 1-based
  }

  startTurn() {
    this.masterId = this.turnOrder[this.turnIdx] ?? null;
    this.word = null;
    this.guessed = [];
    this.misses = 0;
    this.guessOrder = this.turnOrder.filter((id) => id !== this.masterId);
    this.guessIdx = 0;
    this.phase = 'setup';
    this.ctx.sendViews();
  }

  currentGuesserId() {
    return this.guessOrder[this.guessIdx] ?? null;
  }

  action(player, msg) {
    if (this.phase === 'over') return false;
    switch (msg.action) {
      case 'setWord': return this.actionSetWord(player, msg);
      case 'guessLetter': return this.actionGuessLetter(player, msg);
      case 'guessWord': return this.actionGuessWord(player, msg);
      default: return false;
    }
  }

  actionSetWord(player, msg) {
    if (this.phase !== 'setup' || player.id !== this.masterId) return false;
    const word = sanitizeSecretWord(msg.word);
    if (!word) {
      this.ctx.sendTo(player.id, {
        t: 'warn',
        message: 'Words need 2–24 letters (spaces, hyphens and apostrophes are fine).',
      });
      return false;
    }
    this.word = word;
    this.phase = 'guess';
    this.ctx.broadcast({ t: 'system', text: 'The word is set — start guessing!' });
    return true;
  }

  actionGuessLetter(player, msg) {
    if (this.phase !== 'guess' || this.currentGuesserId() !== player.id) return false;
    const letter = typeof msg.letter === 'string' ? msg.letter.trim().toUpperCase() : '';
    if (!/^[A-Z]$/.test(letter) || this.guessed.includes(letter)) return false;
    this.guessed.push(letter);
    if (this.word.includes(letter)) {
      if (this.allRevealed()) this.finishRound(true);
      // correct guess: same player continues
    } else {
      this.misses += 1;
      if (this.misses >= MAX_MISSES) this.finishRound(false);
      else this.nextGuesser();
    }
    return true;
  }

  actionGuessWord(player, msg) {
    if (this.phase !== 'guess' || this.currentGuesserId() !== player.id) return false;
    const guess = sanitizeSecretWord(msg.word);
    if (!guess) return false;
    if (guess === this.word) {
      this.finishRound(true);
      return true;
    }
    this.misses += 1;
    if (this.misses >= MAX_MISSES) this.finishRound(false);
    else this.nextGuesser();
    return true;
  }

  allRevealed() {
    for (const ch of this.word) {
      if (/[A-Z]/.test(ch) && !this.guessed.includes(ch)) return false;
    }
    return true;
  }

  nextGuesser() {
    if (this.guessOrder.length > 0) this.guessIdx = (this.guessIdx + 1) % this.guessOrder.length;
  }

  // Round over: win=true the guessers got it (+1 each), win=false the word
  // hung (+1 for the master), win=null the round was abandoned (no points).
  // Then the next master takes the stage — every player sets one word.
  finishRound(win) {
    const gains = {};
    if (win === true) {
      for (const id of this.guessOrder) gains[id] = 1;
    } else if (win === false) {
      gains[this.masterId] = 1;
    }
    for (const [id, pts] of Object.entries(gains)) {
      this.scores.set(id, (this.scores.get(id) || 0) + pts);
    }
    this.lastRound = {
      round: this.round,
      word: this.word,
      win,
      winners: Object.keys(gains),
      gains,
    };
    this.turnIdx += 1;
    if (this.turnIdx >= this.turnOrder.length) this.finishGame();
    else this.startTurn();
  }

  // The current round died with its master (they left mid-round): no points,
  // straight to the next master.
  abandonRound() {
    this.lastRound = {
      round: this.round,
      word: this.word,
      win: null,
      winners: [],
      gains: {},
    };
    if (this.turnIdx >= this.turnOrder.length) this.turnIdx = 0;
    this.startTurn();
  }

  finishGame() {
    this.phase = 'over';
    this.result = computeStandings(this.ctx.players(), (id) => this.scores.get(id) ?? 0);
    this.ctx.sendViews(); // final per-player views before the results screen
    this.ctx.end();
  }

  playerJoined(player) {
    if (this.phase === 'over') return;
    // Mid-game joiners get a score and slot in at the end of the rotation;
    // they will set their own word when their turn comes around. During a
    // guess they may join in on the current word too.
    if (!this.scores.has(player.id)) this.scores.set(player.id, 0);
    if (!this.turnOrder.includes(player.id)) this.turnOrder.push(player.id);
    if (this.phase === 'guess' && !this.guessOrder.includes(player.id)) this.guessOrder.push(player.id);
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    this.scores.delete(id);

    const tIdx = this.turnOrder.indexOf(id);
    const wasMaster = id === this.masterId;
    if (tIdx !== -1) {
      this.turnOrder.splice(tIdx, 1);
      if (tIdx < this.turnIdx) this.turnIdx -= 1; // a finished master dropped out
      if (this.turnOrder.length < 2) {
        this.ctx.abort('Hangman cancelled — not enough players left.');
        return;
      }
    }

    if (wasMaster && this.phase !== 'over') {
      // The word dies with them. During setup the round simply never was;
      // during a guess it is abandoned without points. Either way the next
      // master (already sitting at this.turnIdx after the splice) takes over.
      if (this.turnIdx >= this.turnOrder.length) this.turnIdx = 0; // leaver was last
      if (this.phase === 'guess') this.abandonRound();
      else this.startTurn();
      return;
    }

    const gIdx = this.guessOrder.indexOf(id);
    if (gIdx !== -1) {
      this.guessOrder.splice(gIdx, 1);
      if (gIdx < this.guessIdx) this.guessIdx -= 1;
      if (this.guessIdx >= this.guessOrder.length) this.guessIdx = 0;
      if (this.guessOrder.length === 0 && this.phase === 'guess') this.abandonRound();
    }
  }

  // Per-player view. `id` is the receiving player: role, turn flags and the
  // secret word (only for the round's master / on reveal) are tailored per
  // recipient.
  view(id) {
    const isMaster = id === this.masterId;
    const base = {
      game: meta.id,
      phase: this.phase,
      role: isMaster ? 'master' : 'guesser',
      master: this.masterId,
      // The master owes the secret word during setup; the current guesser
      // holds the turn once guessing starts.
      turn: this.phase === 'guess' ? this.currentGuesserId()
        : this.phase === 'setup' ? this.masterId
        : null,
      round: this.round,
      totalRounds: this.turnOrder.length,
      scores: Object.fromEntries(this.scores),
      lastRound: this.lastRound,
      misses: this.misses,
      maxMisses: MAX_MISSES,
      guessed: [...this.guessed],
    };
    if (this.phase === 'setup') return base; // no word in anyone's view yet
    if (this.phase === 'guess') {
      const view = {
        ...base,
        masked: maskWord(this.word, this.guessed),
        isTurn: this.currentGuesserId() === id,
      };
      if (isMaster) view.word = this.word; // master already knows it
      return view;
    }
    // over: reveal the last word and the final standings to everyone
    return { ...base, masked: maskWord(this.word, this.guessed), word: this.word, result: this.result };
  }
}
