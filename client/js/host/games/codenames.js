// Codenames: two teams, two spymasters, one 5×5 word board. Each round the
// active team's spymaster gives a one-word clue and a number; their guessers
// try to touch all of their team's words on the board without hitting the
// other team's words, the neutral cards or — game over — the assassin. First
// team to uncover all of its words wins.
//
// Privacy: the key card (which word is which color) lives only in this
// session's memory and is sent ONLY in spymaster views while the round runs —
// guessers get the bare word list. Teams and spymaster identities are public
// (they are in the real game too). The key is revealed to everyone on the
// results screen.
//
// Adaptation notes (physical → online): teams are dealt automatically (one
// spymaster per team), the first team gets 9 words and the second 8 (classic
// key-card split), clues are validated host-side (a clue may not be or
// contain a board word — in either direction), and optional timers auto-pass
// a stalled clue or stall a guessing team. Guessers don't reveal tiles
// directly: each votes on as many tiles as they like (an indicator of what
// they're considering — touch to add, touch again to remove), and when every
// guesser votes to lock in, EVERY word that all of them voted for is revealed
// in board order — the first miss, bystander or assassin ends the turn (or
// the game) and stops the batch. The clue's number is a hint only; a turn
// runs until a miss, the assassin, an "End turn" or a timer. The board words
// come from the official app's core word list
// (client/data/codenames-words.txt, loaded by data.js — CC BY-SA 4.0, see
// README), including multi-word entries and proper nouns.
import { clampInt, shuffle, GameTimer, ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';
import { codenamesWordList } from '../data.js';

export const meta = {
  id: 'codenames',
  name: 'Codenames',
  desc: 'Two teams, two spymasters. One-word clues — touch your words, dodge the assassin.',
  category: 'word',
  minPlayers: 4,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  clueSeconds: 60, // spymaster thinking window; 0 = wait forever
  guessSeconds: 90, // guessing window per turn; 0 = wait forever
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.clueSeconds !== undefined) out.clueSeconds = clampInt(patch.clueSeconds, 0, 300, prev.clueSeconds);
  if (patch.guessSeconds !== undefined) out.guessSeconds = clampInt(patch.guessSeconds, 0, 300, prev.guessSeconds);
  return out;
}

export function create(ctx) {
  const session = new Codenames(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

const OTHER = { red: 'blue', blue: 'red' };
const CLUE_RE = /^[A-Z]{2,20}$/;

class Codenames {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | clue | guess | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = []; // seated player ids
    this.seated = new Set();
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.everTeams = new Map(); // id -> team color at deal time (reconnects)
    this.teams = new Map(); // id -> 'red' | 'blue'
    this.spymaster = new Map(); // color -> player id
    this.firstTeam = null; // the team with 9 words; also opens the game
    this.board = []; // 25 words, board order (5×5)
    this.key = new Map(); // word -> 'red' | 'blue' | 'neutral' | 'assassin'
    this.revealed = new Set();
    this.activeTeam = null;
    this.clue = null; // { word, count } — the count is a hint, never a cap
    this.turnGuesses = []; // words guessed so far this turn
    this.tileVotes = new Map(); // guesser id -> Set of words they're considering
    this.locks = new Set(); // guesser ids who voted to lock in
    this.history = []; // { team, clue, guesses, outcome }
    this.result = null;
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for log lines)
    this.clueTimer = new GameTimer();
    this.guessTimer = new GameTimer();
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'clue': return this.actionClue(player, msg);
      case 'voteTile': return this.actionVoteTile(player, msg);
      case 'lockIn': return this.actionLockIn(player);
      case 'endTurn': return this.actionEndTurn(player);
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

  startGame() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    this.order = roster.map((p) => p.id);
    this.seated = new Set(this.order);
    this.everSeated = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);

    // Deal teams: shuffled roster, the first half red, the rest blue — then a
    // random spymaster per team.
    const shuffled = shuffle([...this.order], this.rng);
    const half = Math.ceil(shuffled.length / 2);
    this.teams = new Map();
    for (const id of shuffled.slice(0, half)) this.teams.set(id, 'red');
    for (const id of shuffled.slice(half)) this.teams.set(id, 'blue');
    this.everTeams = new Map(this.teams);
    this.spymaster = new Map([
      ['red', this.randomMember('red')],
      ['blue', this.randomMember('blue')],
    ]);

    // Board: 25 words drawn from the loaded core list, with a shuffled key.
    // The full pack is Fisher–Yates-shuffled first, so the 25 drawn words are
    // a random selection IN a random arrangement — never a file-order prefix.
    // The color key itself is shuffled BEFORE it is laid over the board
    // positions — shuffling the finished word→color map would be a no-op
    // (a map is looked up by word, so permuting its entries changes nothing).
    // The opening team gets 9 words, the other 8 — the classic key-card split.
    const pack = codenamesWordList();
    if (pack.length < 25) {
      return this.ctx.abort('Codenames cancelled — the word list failed to load.');
    }
    this.firstTeam = Math.floor(this.rng() * 2) === 0 ? 'red' : 'blue';
    this.board = shuffle([...pack], this.rng).slice(0, 25);
    const colors = [
      ...Array(9).fill(this.firstTeam),
      ...Array(8).fill(OTHER[this.firstTeam]),
      ...Array(7).fill('neutral'),
      'assassin',
    ];
    const laid = shuffle(colors, this.rng); // fresh array literal — safe to mutate
    this.key = new Map(this.board.map((word, i) => [word, laid[i]]));
    this.revealed = new Set();

    this.activeTeam = this.firstTeam;
    this.clue = null;
    this.turnGuesses = [];
    this.tileVotes.clear();
    this.locks.clear();
    this.history = [];
    this.result = null;
    this.log = [];
    this.phase = 'clue';
    this.addLog(`The key is dealt — ${this.firstTeam === 'red' ? '🔴 Red' : '🔵 Blue'} goes first with 9 words. Spymasters, give your clues in the board, talk in chat.`);
    this.armClueTimer();
  }

  // ---------- helpers ----------

  membersOf(color) {
    return this.order.filter((id) => this.teams.get(id) === color);
  }

  randomMember(color) {
    const members = this.membersOf(color);
    return members[Math.floor(this.rng() * members.length)];
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }

  remainingOf(color) {
    let n = 0;
    for (const word of this.board) {
      if (this.key.get(word) === color && !this.revealed.has(word)) n += 1;
    }
    return n;
  }

  // A clue may not be (or contain, or be contained in) any board word — the
  // classic "not even as part of a larger word" rule, enforced in both
  // directions so CATCH is out when CAT is on the board and CAT is out when
  // CATCH is there. Both sides are compared letter-only, so BIG BANG blocks
  // BIGBANG too. (Clues arrive letter-only after sanitization; board words
  // may contain spaces, apostrophes, hyphens or a period.)
  clueIsLegal(clue) {
    if (!CLUE_RE.test(clue)) return false;
    for (const word of this.board) {
      const letters = word.replace(/[^A-Z]/g, '');
      if (clue.includes(letters) || letters.includes(clue)) return false;
    }
    return true;
  }

  // Optional timers (tests inject raw seconds via ctx.clueSeconds/guessSeconds).
  armClueTimer() {
    const secs = Number.isFinite(this.ctx.clueSeconds) ? this.ctx.clueSeconds : this.settings.clueSeconds;
    this.clueTimer.arm(secs > 0 ? secs * 1000 : 0, () => this.phase === 'clue', () => {
      this.addLog(`${this.name(this.spymaster.get(this.activeTeam))} ran out of time — the turn passes.`);
      this.endTurn('timeout');
    });
  }

  armGuessTimer() {
    const secs = Number.isFinite(this.ctx.guessSeconds) ? this.ctx.guessSeconds : this.settings.guessSeconds;
    this.guessTimer.arm(secs > 0 ? secs * 1000 : 0, () => this.phase === 'guess', () => {
      this.addLog(`${this.activeTeam === 'red' ? '🔴 Red' : '🔵 Blue'} ran out of time — the turn passes.`);
      this.endTurn('timeout');
    });
  }

  // ---------- clue phase ----------

  actionClue(player, msg) {
    if (this.phase !== 'clue' || player.id !== this.spymaster.get(this.activeTeam)) return false;
    const word = typeof msg.word === 'string' ? msg.word.toUpperCase().replace(/[^A-Z]/g, '') : '';
    if (!this.clueIsLegal(word)) return false;
    const count = Math.round(Number(msg.count));
    if (!Number.isFinite(count) || count < 0 || count > 8) return false;
    this.clueTimer.clear();
    this.clue = { word, count };
    this.turnGuesses = [];
    this.phase = 'guess';
    this.addLog(`${this.name(player.id)}: “${word}” · ${count === 0 ? '∞' : count}`);
    this.armGuessTimer();
    return true;
  }

  // ---------- guess phase: tile votes + lock-in ----------

  // Guessers are the non-spymaster members of the active team. Each holds one
  // vote on the board; when every guesser has locked in, the most-voted word
  // is revealed (a split vote reveals nothing and the locks reset).
  guessersOf(color) {
    const spy = this.spymaster.get(color);
    return this.membersOf(color).filter((id) => id !== spy);
  }

  allLocked() {
    const guessers = this.guessersOf(this.activeTeam);
    return guessers.length > 0 && guessers.every((id) => this.locks.has(id));
  }

  actionVoteTile(player, msg) {
    if (this.phase !== 'guess') return false;
    if (this.teams.get(player.id) !== this.activeTeam) return false;
    if (player.id === this.spymaster.get(this.activeTeam)) return false;
    const word = msg.word;
    if (typeof word !== 'string' || !this.board.includes(word) || this.revealed.has(word)) return false;
    // A guesser votes on as many tiles as they like — the votes are an
    // indicator to teammates of everything they're considering.
    let votes = this.tileVotes.get(player.id);
    if (!votes) {
      votes = new Set();
      this.tileVotes.set(player.id, votes);
    }
    if (votes.has(word)) votes.delete(word);
    else votes.add(word);
    return true;
  }

  actionLockIn(player) {
    if (this.phase !== 'guess') return false;
    if (this.teams.get(player.id) !== this.activeTeam) return false;
    if (player.id === this.spymaster.get(this.activeTeam)) return false;
    if (this.locks.has(player.id)) this.locks.delete(player.id);
    else this.locks.add(player.id);
    if (this.allLocked()) this.resolveLocks();
    return true;
  }

  // Every guesser locked in: reveal EVERY word that all of them voted for,
  // in board order. A hit keeps the remaining reveals coming; the first
  // miss, bystander or assassin ends the turn (or the game) and stops the
  // batch. Words without unanimous votes stay unrevealed.
  resolveLocks() {
    const guessers = this.guessersOf(this.activeTeam);
    const unanimous = guessers.length > 0
      ? this.board.filter((word) => !this.revealed.has(word)
        && guessers.every((id) => this.tileVotes.get(id)?.has(word)))
      : [];
    this.locks.clear();
    if (unanimous.length === 0) {
      // Nothing agreed on — the votes stay on the board so the team can
      // adjust; only the locks reset.
      this.addLog('The team locked in without agreeing on a word — every word needs a vote from all guessers.');
      return;
    }
    this.tileVotes.clear();
    for (const word of unanimous) {
      const color = this.key.get(word);
      this.revealed.add(word);
      this.turnGuesses.push(word);
      if (color === this.activeTeam) {
        this.addLog(`The team touched ${word} — ${color === 'red' ? '🔴' : '🔵'} ${this.remainingOf(color)} left.`);
        if (this.remainingOf(color) === 0) return this.finish(color, 'all-found');
      } else if (color === 'assassin') {
        this.addLog(`💥 ${word} was the ASSASSIN.`);
        return this.finish(OTHER[this.activeTeam], 'assassin');
      } else {
        this.addLog(color === 'neutral'
          ? `The team touched ${word} — a bystander. Turn over.`
          : `The team touched ${word} — that belongs to the ${OTHER[this.activeTeam]} team!`);
        return this.endTurn(color === 'neutral' ? 'neutral' : 'miss');
      }
    }
    // every unanimous word was a hit — the turn keeps going
  }

  actionEndTurn(player) {
    if (this.phase !== 'guess' || this.teams.get(player.id) !== this.activeTeam) return false;
    this.guessTimer.clear();
    this.endTurn('pass');
    return true;
  }

  // Close the current turn and hand the board to the other team.
  endTurn(outcome) {
    this.history.push({
      team: this.activeTeam,
      clue: this.clue ? { ...this.clue } : null,
      guesses: [...this.turnGuesses],
      outcome,
    });
    this.activeTeam = OTHER[this.activeTeam];
    this.clue = null;
    this.turnGuesses = [];
    this.tileVotes.clear();
    this.locks.clear();
    this.clueTimer.clear();
    this.guessTimer.clear();
    if (this.phase !== 'over') {
      this.phase = 'clue';
      this.armClueTimer();
    }
  }

  // ---------- end ----------

  finish(winner, reason) {
    if (this.phase === 'over') return;
    this.clueTimer.clear();
    this.guessTimer.clear();
    // Record the final turn if it was still open.
    if (this.clue || this.turnGuesses.length) {
      this.history.push({
        team: this.activeTeam,
        clue: this.clue ? { ...this.clue } : null,
        guesses: [...this.turnGuesses],
        outcome: reason,
      });
    }
    const winners = this.membersOf(winner);
    this.result = {
      winner,
      reason, // 'all-found' | 'assassin' | 'fled'
      firstTeam: this.firstTeam,
      teams: Object.fromEntries(this.teams),
      spymasters: Object.fromEntries(this.spymaster),
      board: [...this.board],
      key: Object.fromEntries(this.key),
      revealed: [...this.revealed],
      history: [...this.history],
      winners,
    };
    this.phase = 'over';
    if (reason === 'all-found') {
      this.addLog(`${winner === 'red' ? '🔴 Red' : '🔵 Blue'} found all of their words — they win!`);
    } else if (reason === 'assassin') {
      this.addLog(`💥 The assassin! ${winner === 'red' ? '🔴 Red' : '🔵 Blue'} wins.`);
    } else {
      this.addLog(`${winner === 'red' ? '🔴 Red' : '🔵 Blue'} wins — the other team can't go on.`);
    }
    this.ctx.sendViews(); // final views first (key revealed)…
    this.ctx.end(); // …then the results screen takes over
    return true;
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    // A reconnecting seated player gets their seat (and team) back; brand-new
    // joiners spectate until the next game.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.order.push(player.id);
      this.seated.add(player.id);
      const team = this.everTeams.get(player.id);
      if (team && !this.teams.has(player.id)) this.teams.set(player.id, team);
      this.addLog(`${player.name} is back.`);
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Codenames cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    const team = this.teams.get(id); // undefined for spectators — they just leave
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      this.seated.delete(id);
    }
    this.teams.delete(id);
    if (!team) return this.ctx.sendViews();

    // A team that loses every player can't play on.
    const members = this.membersOf(team);
    if (members.length === 0) return this.finish(OTHER[team], 'fled');
    // The spymaster seat moves to a remaining teammate.
    if (this.spymaster.get(team) === id) {
      this.spymaster.set(team, members[Math.floor(this.rng() * members.length)]);
      this.addLog(`${this.name(this.spymaster.get(team))} takes over as ${team} spymaster.`);
    }
    // A team left with only its spymaster has nobody to guess.
    if (!members.some((pid) => pid !== this.spymaster.get(team))) {
      return this.finish(OTHER[team], 'fled');
    }
    // Drop the leaver's vote and lock; if the active team's remaining guessers
    // are all locked in, their choice resolves without them.
    this.tileVotes.delete(id);
    this.locks.delete(id);
    if (this.phase === 'guess' && team === this.activeTeam && this.allLocked()) {
      this.resolveLocks();
    }
    // (A table below the minimum always trips one of the fled checks above —
    // two teams of spymaster+guesser are exactly the four-player minimum.)
    this.ctx.sendViews(); // roster changed
  }

  // ---------- views ----------

  // Per-player view. The key card (word colors) is included ONLY for
  // spymasters while the round runs; guessers get the bare words. Everything
  // else — teams, spymaster identities, the clue, revealed cards, history —
  // is public. Spectators see the guesser's board.
  // Re-arm whichever phase timer a migration froze.
  resume() {
    if (this.phase === 'clue' && this.clueTimer.deadline) {
      this.clueTimer.rearm(() => this.phase === 'clue', () => {
        this.addLog(`${this.name(this.spymaster.get(this.activeTeam))} ran out of time — the turn passes.`);
        this.endTurn('timeout');
      });
    } else if (this.phase === 'guess' && this.guessTimer.deadline) {
      this.guessTimer.rearm(() => this.phase === 'guess', () => {
        this.addLog(`${this.activeTeam === 'red' ? '🔴 Red' : '🔵 Blue'} ran out of time — the turn passes.`);
        this.endTurn('timeout');
      });
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const common = {
      ...base,
      firstTeam: this.firstTeam,
      activeTeam: this.activeTeam,
      // Clue phase: the active spymaster holds the turn. Guess phase: every
      // operative of the active team owes guesses.
      turn: this.phase === 'clue'
        ? this.spymaster.get(this.activeTeam) ?? null
        : this.phase === 'guess'
          ? this.order.filter((pid) => this.seated.has(pid)
            && this.teams.get(pid) === this.activeTeam
            && this.spymaster.get(this.activeTeam) !== pid)
          : null,
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        team: this.teams.get(pid) ?? null,
        spymaster: this.spymaster.get(this.teams.get(pid)) === pid,
      })),
      spectators: rosterIds.filter((pid) => !this.seated.has(pid)).map((pid) => ({ id: pid })),
      revealed: [...this.revealed],
      revealedColors: Object.fromEntries([...this.revealed].map((w) => [w, this.key.get(w)])),
      history: [...this.history],
      remaining: {
        red: this.remainingOf('red'),
        blue: this.remainingOf('blue'),
        neutral: this.remainingOf('neutral'),
        assassin: this.board.some((w) => this.key.get(w) === 'assassin' && !this.revealed.has(w)) ? 1 : 0,
      },
      log: this.log.slice(-12),
    };
    if (this.phase === 'over') {
      return { ...common, result: this.result };
    }

    const isSeated = this.seated.has(id);
    const myTeam = isSeated ? this.teams.get(id) ?? null : null;
    const isSpymaster = myTeam !== null && this.spymaster.get(myTeam) === id;
    const out = {
      ...common,
      role: !isSeated ? 'spectator' : isSpymaster ? 'spymaster' : 'guesser',
      myTeam,
      board: this.board.map((word) => ({ word, revealed: this.revealed.has(word) })),
      clue: this.clue ? { ...this.clue } : null,
    };
    // The key card lives only in spymaster views (and the final reveal).
    if (isSpymaster) out.key = this.board.map((word) => this.key.get(word));
    if (this.phase === 'clue') {
      out.deadline = this.clueTimer.deadline || undefined;
      out.canClue = isSpymaster && myTeam === this.activeTeam;
      if (out.canClue) out.myPending = true;
    }
    if (this.phase === 'guess') {
      out.deadline = this.guessTimer.deadline || undefined;
      const onActive = myTeam === this.activeTeam;
      out.canVote = onActive && !isSpymaster;
      out.canLock = onActive && !isSpymaster;
      out.canEndTurn = onActive;
      if (onActive) {
        // Tile votes and locks are team-internal: the other team never sees
        // them (and neither do spectators).
        const tileVotes = {};
        for (const [voter, words] of this.tileVotes) {
          for (const word of words) (tileVotes[word] = tileVotes[word] || []).push(voter);
        }
        out.tileVotes = tileVotes;
        out.locks = [...this.locks];
        out.myVotes = [...(this.tileVotes.get(id) ?? [])];
        out.myLock = this.locks.has(id);
        out.guesserCount = this.guessersOf(this.activeTeam).length;
      }
    }
    return out;
  }
}
