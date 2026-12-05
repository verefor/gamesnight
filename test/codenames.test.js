import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as createCodenames, clampSettings, meta } from '../client/js/host/games/codenames.js';
import { loadAll, codenamesWordList } from '../client/js/host/data.js';
import { makeRoom, join, waitFor, lastView, waitForView, choice, send, shutdown } from './helpers.js';

// The word list lives in client/data/codenames-words.txt and is loaded by
// data.js (fs fallback under Node) — await it once before any session starts.
await loadAll();
const WORDS = codenamesWordList();

// ---------- direct session tests (deterministic rng injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });

function makeSession(players, { settings, rng } = {}) {
  let ended = false;
  let aborted = null;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    ...(rng ? { rng } : {}),
  };
  const s = createCodenames(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const readyAll = (s, ids) => { for (const id of ids) ready(s, id); };

// With rng () => 0 the deal is deterministic: red takes [p2, p3, p4] at six
// players (its first member in roster order becomes the spymaster) and blue
// the rest. All team/spy/word lookups below stay view-driven so the tests
// never hardcode more than they must.
const teamOf = (s, id) => s.view('p1').players.find((p) => p.id === id)?.team ?? null;
const spymasterOf = (s, color) => {
  const v = s.view('p1');
  return v.players.find((p) => p.team === color && p.spymaster)?.id ?? null;
};
const firstTeam = (s) => s.view('p1').firstTeam;
const otherTeam = (s) => (firstTeam(s) === 'red' ? 'blue' : 'red');
// Words of a color, straight from a spymaster's private key view.
const wordsOf = (s, color) => {
  const v = s.view(spymasterOf(s, color));
  return v.board.map((t, i) => ({ word: t.word, color: v.key[i] }))
    .filter((t) => t.color === color).map((t) => t.word);
};
const wordsOfColor = (s, color) => {
  const v = s.view(spymasterOf(s, firstTeam(s)));
  return v.board.map((t, i) => ({ word: t.word, color: v.key[i] }))
    .filter((t) => t.color === color).map((t) => t.word);
};
const guesserOf = (s, color) => {
  const spy = spymasterOf(s, color);
  return s.view('p1').players.find((p) => p.team === color && !p.spymaster)?.id
    ?? ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'].find((id) => teamOf(s, id) === color && id !== spy);
};
const giveClue = (s, word, count) => {
  const spymaster = spymasterOf(s, s.view('p1').activeTeam);
  return s.action(P(spymaster), { action: 'clue', word, count });
};
const voteTile = (s, id, word) => s.action(P(id), { action: 'voteTile', word });
const lockIn = (s, id) => s.action(P(id), { action: 'lockIn' });
// Vote + lock: with a single-guesser team the lock reveals immediately.
const voteLock = (s, id, word) => {
  assert.equal(voteTile(s, id, word), true, `${id} votes ${word}`);
  assert.equal(lockIn(s, id), true, `${id} locks in`);
};

test('clampSettings: timers clamped, junk dropped', () => {
  assert.deepEqual(clampSettings({ clueSeconds: -5 }), { clueSeconds: 0 });
  assert.deepEqual(clampSettings({ clueSeconds: 9999 }), { clueSeconds: 300 });
  assert.deepEqual(clampSettings({ guessSeconds: 120 }), { guessSeconds: 120 });
  assert.deepEqual(clampSettings({ guessSeconds: 'bogus' }), { guessSeconds: 90 }, 'non-numbers fall back');
  assert.deepEqual(clampSettings({ nonsense: 1 }), {});
});

test('word pack: 700+ unique core words from the data file', () => {
  assert.ok(WORDS.length >= 700, `got ${WORDS.length} words`);
  const seen = new Set();
  for (const w of WORDS) {
    assert.match(w, /^[A-Z][A-Z .'-]{1,23}$/, `bad word: ${w}`);
    assert.equal(seen.has(w), false, `duplicate word: ${w}`);
    seen.add(w);
  }
  // The official list includes multi-word entries — they must survive the load.
  assert.ok(WORDS.some((w) => w.includes(' ')), 'multi-word entries expected');
});

test('meta: word-category game for 4-12 players', () => {
  assert.equal(meta.id, 'codenames');
  assert.equal(meta.category, 'word');
  assert.equal(meta.minPlayers, 4);
  assert.equal(meta.maxPlayers, 12);
});

test('board: tiles are a shuffled selection, never a file-order prefix', () => {
  // Ten deals, each with its own rng constant: no board may equal the first
  // 25 words of the data file, boards must not repeat, and two deals with
  // different rng must differ in arrangement. (Real rooms shuffle with
  // Math.random — the statistical uniformity was verified separately.)
  const deals = [];
  for (let k = 0; k < 10; k++) {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => (k + 1) / 11 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    deals.push(s.view('p1').board.map((t) => t.word));
  }
  const prefix = WORDS.slice(0, 25);
  for (const board of deals) {
    assert.notDeepEqual(board, prefix, 'board must not be a file-order prefix');
    assert.equal(new Set(board).size, 25, 'no repeats within a board');
  }
  assert.notDeepEqual(deals[0], deals[1], 'different rng, different arrangement');
});

test('key: colors are shuffled across the board, never bundled', () => {
  // Regression: the color key used to be laid over the board in bundle order
  // (9 opener, 8 other, 7 neutral, assassin last) because shuffling the
  // finished word→color Map was a no-op. Two deals with different rng: the
  // layout must not be the bundle pattern, and the assassin must not sit at
  // the same position twice.
  const assassinAt = [];
  for (const seed of [0.5, 0.9]) {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => seed });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    const ft = firstTeam(s);
    const v = s.view(spymasterOf(s, ft));
    const bundled = JSON.stringify(v.key) === JSON.stringify([
      ...Array(9).fill(ft),
      ...Array(8).fill(otherTeam(s)),
      ...Array(7).fill('neutral'),
      'assassin',
    ]);
    assert.equal(bundled, false, 'colors must not be dealt in bundle order');
    assert.equal(v.key.filter((c) => c === ft).length, 9, 'opener still has 9 words');
    assassinAt.push(v.key.indexOf('assassin'));
  }
  assert.notEqual(assassinAt[0], assassinAt[1], 'assassin lands on different positions');
});

test('codenames: ready gate deals teams, spymasters and the board', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p1').game, 'codenames');
  assert.equal('board' in s.view('p1'), false, 'no board before the deal');

  ready(s, 'p1');
  ready(s, 'p2');
  assert.equal(s.view('p1').phase, 'settings', 'two ready of four is not enough');
  ready(s, 'p3');
  ready(s, 'p4');

  const v = s.view('p1');
  assert.equal(v.phase, 'clue');
  // Two teams of two, one spymaster each.
  const teams = v.players.map((p) => p.team);
  assert.equal(teams.filter((c) => c === 'red').length, 2);
  assert.equal(teams.filter((c) => c === 'blue').length, 2);
  const redSpy = v.players.find((p) => p.team === 'red' && p.spymaster);
  const blueSpy = v.players.find((p) => p.team === 'blue' && p.spymaster);
  assert.ok(redSpy && blueSpy, 'one spymaster per team');
  assert.equal(redSpy.team, 'red');
  assert.equal(blueSpy.team, 'blue');

  // Board: 25 words from the core list; the opening team gets 9.
  assert.equal(v.board.length, 25);
  assert.ok(v.board.every((t) => WORDS.includes(t.word)));
  const keyView = s.view(redSpy.id);
  assert.equal(keyView.key.length, 25);
  assert.equal(keyView.key.filter((c) => c === 'red').length, 9, 'red opens with 9');
  assert.equal(keyView.key.filter((c) => c === 'blue').length, 8);
  assert.equal(keyView.key.filter((c) => c === 'neutral').length, 7);
  assert.equal(keyView.key.filter((c) => c === 'assassin').length, 1);
  assert.equal(v.firstTeam, 'red');
  assert.equal(v.activeTeam, 'red');
  assert.equal(v.role, 'spymaster');
  // Guessers see no key.
  const guesser = v.players.find((p) => !p.spymaster);
  assert.equal('key' in s.view(guesser.id), false, 'guesser view carries no key');
  assert.equal(s.view(guesser.id).role, 'guesser');
});

test('codenames: the key never leaks into guesser or spectator views', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  const v = s.view('p1');
  const guesser = v.players.find((p) => !p.spymaster).id;
  assert.equal('key' in s.view(guesser), false, 'guesser');
  assert.equal('result' in s.view(guesser), false, 'no reveal before the game is over');
  // The other spymaster DOES see the whole key (both spymasters share the
  // key card in the physical game) — but a guesser must not.
  const otherSpy = spymasterOf(s, otherTeam(s));
  assert.equal(s.view(otherSpy).key.length, 25, 'the other spymaster sees the full key');
  assert.equal('key' in s.view(guesser), false, 'still no key for the guesser');
  // Mid-round joiners spectate: board is public, key is not.
  s.playerJoined(P('p9'));
  const spec = s.view('p9');
  assert.equal(spec.role, 'spectator');
  assert.equal('key' in spec, false, 'spectator sees no key');
  assert.equal(spec.board.length, 25, 'spectator sees the public board');
});

test('codenames: clue validation - format, board collisions, range, authority', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  assert.equal(s.view('p1').phase, 'clue');

  // Only the active spymaster may clue.
  const activeSpy = spymasterOf(s, firstTeam(s));
  const otherSpy = spymasterOf(s, otherTeam(s));
  const plainMember = s.view('p1').players.find((p) => !p.spymaster).id;
  assert.equal(s.action(P(plainMember), { action: 'clue', word: 'ZZZQUIZ', count: 2 }), false, 'non-spymaster');
  assert.equal(s.action(P(otherSpy), { action: 'clue', word: 'ZZZQUIZ', count: 2 }), false, 'other team spymaster');
  // Format rules: input is sanitized (case, punctuation stripped), so the
  // remaining failures are length and count.
  assert.equal(giveClue(s, 'A', 1), false, 'too short');
  assert.equal(giveClue(s, 'A'.repeat(21), 1), false, 'too long');
  assert.equal(giveClue(s, 'ZZZQUIZ', 9), false, 'count too big');
  assert.equal(giveClue(s, 'ZZZQUIZ', -1), false, 'count negative');
  assert.equal(giveClue(s, 'ZZZQUIZ', 'two'), false, 'count not a number');
  // Board collisions (either direction).
  const boardWords = s.view('p1').board.map((t) => t.word);
  assert.equal(giveClue(s, boardWords[0], 1), false, 'clue is a board word');
  const longBoardWord = [...boardWords].sort((a, b) => b.length - a.length)[0];
  assert.ok(longBoardWord.length >= 4, 'a 4+ letter board word exists');
  assert.equal(giveClue(s, longBoardWord.slice(0, 3), 1), false, 'clue contained in a board word');
  assert.equal(giveClue(s, longBoardWord + 'X', 1), false, 'clue contains a board word');
  assert.equal(s.view('p1').phase, 'clue', 'nothing landed yet');

  // A legal clue goes through and flips to the guess phase.
  assert.equal(giveClue(s, 'ZZZQUIZ', 2), true, 'unrelated word is legal');
  assert.equal(s.view('p1').phase, 'guess');
  assert.deepEqual(s.view('p1').clue, { word: 'ZZZQUIZ', count: 2 });
  // Sanitization: punctuation and case are stripped, so this is "ZZZQUIZ"…
  assert.equal(giveClue(s, 'WATER', 1), false, 'no second clue in the same turn');
});

test('codenames: clue of zero is a valid no-count hint', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  assert.equal(giveClue(s, 'ZZZQUIZ', 0), true);
  assert.deepEqual(s.view('p1').clue, { word: 'ZZZQUIZ', count: 0 });
  assert.equal('guessesLeft' in s.view('p1'), false, 'the view carries no guess cap');
});

test('codenames: tile votes - many per guesser, hidden from the other team', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5'), P('p6')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  // rng () => 0: red = [p2 (spymaster), p3, p4], blue = [p1 (spymaster), p5, p6].
  const team = firstTeam(s);
  const mine = wordsOf(s, team);
  assert.equal(giveClue(s, 'ZZZQUIZ', 1), true);

  // Spymasters and the other team cannot vote or lock.
  assert.equal(s.action(P(spymasterOf(s, team)), { action: 'voteTile', word: mine[0] }), false, 'spymaster cannot vote');
  assert.equal(s.action(P(spymasterOf(s, team)), { action: 'lockIn' }), false, 'spymaster cannot lock');
  assert.equal(s.action(P('p1'), { action: 'voteTile', word: mine[0] }), false, 'other team cannot vote');
  assert.equal(s.action(P('p1'), { action: 'lockIn' }), false, 'other team cannot lock');
  assert.equal(voteTile(s, 'p3', 'NOTONBOARD'), false, 'not a board word');

  // A guesser votes on MANY tiles at once — the votes are an indicator of
  // everything they are considering. Visible to the active team only.
  assert.equal(voteTile(s, 'p3', mine[0]), true);
  assert.equal(voteTile(s, 'p3', mine[1]), true);
  assert.deepEqual(s.view('p3').tileVotes, { [mine[0]]: ['p3'], [mine[1]]: ['p3'] });
  assert.deepEqual(s.view('p4').tileVotes, { [mine[0]]: ['p3'], [mine[1]]: ['p3'] }, 'teammates see the votes');
  assert.deepEqual(s.view(spymasterOf(s, team)).tileVotes, { [mine[0]]: ['p3'], [mine[1]]: ['p3'] }, 'the spymaster sees the votes too');
  assert.equal('tileVotes' in s.view('p1'), false, 'the other team never sees the votes');
  assert.equal('tileVotes' in s.view('p5'), false);
  assert.deepEqual(s.view('p3').myVotes, [mine[0], mine[1]]);

  assert.equal(voteTile(s, 'p4', mine[0]), true);
  assert.deepEqual(s.view('p3').tileVotes, { [mine[0]]: ['p3', 'p4'], [mine[1]]: ['p3'] });
  assert.equal(voteTile(s, 'p3', mine[0]), true, 'clicking a voted tile takes that vote back');
  assert.deepEqual(s.view('p3').tileVotes, { [mine[0]]: ['p4'], [mine[1]]: ['p3'] });

  // Locking: one lock per guesser; the reveal only fires when ALL guessers
  // have locked in.
  assert.equal(lockIn(s, 'p3'), true);
  assert.deepEqual(s.view('p3').locks, ['p3']);
  assert.equal(s.view('p3').myLock, true);
  assert.equal(s.view('p1').locks, undefined, 'lock progress is team-internal too');
  assert.equal(s.view('p3').phase, 'guess', 'one lock of two reveals nothing');
  assert.equal(s.view('p3').revealed.length, 0, 'nothing revealed yet');
  assert.equal(lockIn(s, 'p3'), true, 'clicking again backs out');
  assert.deepEqual(s.view('p3').locks, []);
});

test('codenames: lock-in reveals every unanimously voted word', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5'), P('p6')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  const team = firstTeam(s);
  const enemy = wordsOf(s, otherTeam(s))[0];
  assert.equal(giveClue(s, 'ZZZQUIZ', 1), true);

  // Unanimous miss: both guessers voted the same enemy word -> revealed, turn
  // passes.
  assert.equal(voteTile(s, 'p3', enemy), true);
  assert.equal(voteTile(s, 'p4', enemy), true);
  assert.equal(lockIn(s, 'p3'), true);
  assert.equal(lockIn(s, 'p4'), true);
  assert.equal(s.view('p1').revealed.includes(enemy), true, 'the unanimous word is revealed');
  assert.equal(s.view('p1').remaining[otherTeam(s)], 7);
  assert.equal(s.view('p1').phase, 'clue', 'a miss passes the turn');
  assert.equal(s.view('p1').history[0].outcome, 'miss');
  assert.equal(s.view('p1').activeTeam, otherTeam(s));
  assert.deepEqual(s.view('p1').history[0].guesses, [enemy]);

  // Blue's turn: two unanimous hits in one lock - BOTH are revealed and the
  // turn keeps going.
  assert.equal(giveClue(s, 'QQQUUX', 3), true);
  const blueWords = wordsOf(s, otherTeam(s)).filter((w) => !s.view('p1').revealed.includes(w));
  assert.ok(blueWords.length >= 2, 'two unrevealed blue words exist');
  assert.equal(voteTile(s, 'p5', blueWords[0]), true);
  assert.equal(voteTile(s, 'p6', blueWords[0]), true);
  assert.equal(voteTile(s, 'p5', blueWords[1]), true);
  assert.equal(voteTile(s, 'p6', blueWords[1]), true);
  assert.equal(lockIn(s, 'p5'), true);
  assert.equal(lockIn(s, 'p6'), true);
  assert.equal(s.view('p1').revealed.includes(blueWords[0]), true, 'first unanimous word revealed');
  assert.equal(s.view('p1').revealed.includes(blueWords[1]), true, 'second unanimous word revealed too');
  assert.equal(s.view('p1').remaining[otherTeam(s)], 5);
  assert.equal(s.view('p1').phase, 'guess', 'hits keep the turn going');
  assert.deepEqual(s.view('p5').locks, [], 'votes and locks reset for the next round');
  assert.deepEqual(s.view('p5').tileVotes, {});

  // Non-unanimous votes (different words) reveal NOTHING: votes survive so
  // the team can adjust, locks reset.
  const neutral = wordsOfColor(s, 'neutral')[0];
  assert.equal(voteTile(s, 'p5', neutral), true);
  assert.equal(voteTile(s, 'p6', blueWords[2] ?? blueWords[0]), true);
  assert.equal(lockIn(s, 'p5'), true);
  assert.equal(lockIn(s, 'p6'), true);
  assert.equal(s.view('p1').phase, 'guess', 'no unanimous word - the turn continues');
  assert.equal(s.view('p1').revealed.length, 3, 'nothing new revealed');
  assert.deepEqual(s.view('p5').locks, [], 'locks reset');
  assert.deepEqual(s.view('p5').tileVotes[neutral], ['p5'], 'votes survive');

  // Locking with no votes at all reveals nothing either.
  assert.equal(lockIn(s, 'p5'), true);
  assert.equal(lockIn(s, 'p6'), true);
  assert.equal(s.view('p1').phase, 'guess', 'nothing chosen - the turn continues');
  assert.equal(s.view('p1').revealed.length, 3, 'still nothing new revealed');
  assert.deepEqual(s.view('p5').locks, [], 'locks reset');
});

test('codenames: one lock can reveal the whole board - the count is a hint only', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  const team = firstTeam(s);
  const guesser = guesserOf(s, team);
  const mine = wordsOf(s, team);
  // The count is a hint only: even a clue of 1 allows the whole board.
  assert.equal(giveClue(s, 'ZZZQUIZ', 1), true);
  for (const w of mine) assert.equal(voteTile(s, guesser, w), true, `voted ${w}`);
  assert.equal(s.view('p1').revealed.length, 0, 'votes alone reveal nothing');
  assert.equal(lockIn(s, guesser), true);
  // Every unanimously voted word is revealed in one batch — all 9 hits.
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, team);
  assert.equal(v.result.reason, 'all-found');
  assert.equal(v.history.length, 1, 'the whole game was one turn');
  assert.equal(v.history[0].outcome, 'all-found');
  assert.deepEqual(v.history[0].guesses, mine);
});

test('codenames: End turn still passes on request; the other side takes over', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  const team = firstTeam(s);
  const guesser = guesserOf(s, team);
  assert.equal(giveClue(s, 'ZZZQUIZ', 1), true);
  voteLock(s, guesser, wordsOf(s, team)[0]);
  assert.equal(s.view('p1').phase, 'guess', 'still the team\'s turn after the hit');
  assert.equal(s.action(P(guesser), { action: 'endTurn' }), true, 'guesser may end the turn');
  assert.equal(s.view('p1').activeTeam, otherTeam(s));
  assert.equal(s.view('p1').history[0].outcome, 'pass');
  assert.deepEqual(s.view('p1').history[0].guesses, [wordsOf(s, team)[0]]);
});

test('codenames: assassin via lock-in loses instantly', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  const team = firstTeam(s);
  const guesser = guesserOf(s, team);
  const bomb = wordsOfColor(s, 'assassin')[0];
  assert.equal(giveClue(s, 'ZZZQUIZ', 3), true);
  voteLock(s, guesser, bomb);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, otherTeam(s));
  assert.equal(v.result.reason, 'assassin');
  assert.deepEqual(v.result.winners,
    ['p1', 'p2', 'p3', 'p4'].filter((id) => teamOf(s, id) === otherTeam(s)));
  assert.equal(v.result.key[bomb], 'assassin', 'the key is public after the game');
});

test('codenames: timers - a stalled clue passes the turn, a stalled guess ends it', async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // Clue timeout.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0, settings: { clueSeconds: 1 } });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(s.view('p1').phase, 'clue');
    await wait(1300);
    assert.equal(s.view('p1').phase, 'clue', 'still the clue phase — for the other team');
    assert.equal(s.view('p1').activeTeam, otherTeam(s), 'the stalled clue passed the turn');
    assert.equal(s.view('p1').history[0].outcome, 'timeout');
  }
  // Guess timeout.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0, settings: { guessSeconds: 1 } });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(giveClue(s, 'ZZZQUIZ', 3), true);
    assert.equal(s.view('p1').phase, 'guess');
    await wait(1300);
    assert.equal(s.view('p1').phase, 'clue', 'the stalled guess ended the turn');
    assert.equal(s.view('p1').history[0].outcome, 'timeout');
  }
});

test('codenames: leavers - spymaster promotion, team wipeout, walkover', () => {
  // Spymaster leaves a 3-strong team → a teammate takes the seat.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5'), P('p6')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    // rng () => 0: red = [p2, p3, p4] (spymaster p2), blue = [p1, p5, p6] (spymaster p1).
    const team = firstTeam(s);
    const spy = spymasterOf(s, team);
    s.playerLeft(spy);
    const newSpy = spymasterOf(s, team);
    assert.notEqual(newSpy, spy, 'a new spymaster took over');
    assert.equal(teamOf(s, newSpy), team, 'from the same team');
    assert.equal(s.view('p1').phase, 'clue');
    // The new spymaster can clue for their team.
    assert.equal(s.action(P(newSpy), { action: 'clue', word: 'ZZZQUIZ', count: 1 }), true);
    assert.equal(s.view('p1').phase, 'guess');
  }
  // A team down to only its spymaster (no guesser) → walkover.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5'), P('p6')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    const team = firstTeam(s);
    const spy = spymasterOf(s, team);
    for (const id of ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']) {
      if (teamOf(s, id) === team && id !== spy) s.playerLeft(id); // both guessers
    }
    const v = s.view('p1');
    assert.equal(v.phase, 'over');
    assert.equal(v.result.winner, otherTeam(s));
    assert.equal(v.result.reason, 'fled');
  }
  // Leaving a guesser from the three-strong team: 3v2 becomes 2v2, play on.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
    // rng () => 0: red = [p2, p3, p4] (spymaster p2), blue = [p5, p1].
    const team = firstTeam(s);
    const guesser = guesserOf(s, team);
    s.playerLeft(guesser);
    assert.equal(s.view('p1').phase, 'clue', 'the game continues 2v2');
    assert.equal(s.view('p1').players.length, 4);
    assert.notEqual(spymasterOf(s, team), null, 'red still has a spymaster');
  }
  // A spectator leaving changes nothing.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    const before = s.view('p1').activeTeam;
    s.playerLeft('spectator-1');
    assert.equal(s.view('p1').phase, 'clue');
    assert.equal(s.view('p1').activeTeam, before);
  }
  // A guesser leaving during the vote completes the quorum: the remaining
  // guesser's locked-in vote resolves without them.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5'), P('p6')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
    const team = firstTeam(s);
    const mine = wordsOf(s, team);
    assert.equal(giveClue(s, 'ZZZQUIZ', 1), true);
    assert.equal(voteTile(s, 'p3', mine[0]), true);
    assert.equal(lockIn(s, 'p3'), true);
    assert.equal(s.view('p1').phase, 'guess', 'one lock of two waits');
    s.playerLeft('p4'); // the other red guesser leaves
    const v = s.view('p1');
    assert.equal(v.revealed.includes(mine[0]), true, 'the remaining lock resolved the vote');
    assert.equal(v.phase, 'guess', 'a hit keeps the turn going');
  }
});

test('codenames: reconnecting players get their seat and team back; joiners spectate', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4'), P('p5'), P('p6')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  // rng () => 0 deals blue = [p5, p6, p1] — p5 is the blue spymaster.
  assert.equal(teamOf(s, 'p5'), otherTeam(s));
  s.playerLeft('p5');
  assert.equal(s.view('p1').players.some((p) => p.id === 'p5'), false);
  s.playerJoined(P('p5'));
  assert.equal(teamOf(s, 'p5'), otherTeam(s), 'same team after rejoining');
  assert.equal(s.view('p5').role, 'guesser', 'the seat was taken while away — back as guesser');
  // A brand-new joiner spectates.
  s.playerJoined(P('p7'));
  assert.equal(s.view('p7').role, 'spectator');
});

// ---------- over the wire (loopback harness) ----------

test('codenames: full round through the host harness', async () => {
  const s = await makeRoom();
  const players = [];
  for (const name of ['Ana', 'Ben', 'Cy', 'Dee']) players.push(await join(s, name));
  for (const p of players) send(p, { t: 'voteGame', gameId: 'codenames' });
  await waitFor(players[0].messages, (m) => m.t === 'gameStart');
  await waitForView(players[0], (v) => v.phase === 'settings');

  for (const p of players) send(p, { t: 'gameAction', action: 'ready' });
  await waitForView(players[0], (v) => v.phase === 'clue');
  const me = choice(players[0]);
  const view = lastView(players[0].messages);
  assert.equal(view.players.length, 4);
  const myEntry = view.players.find((p) => p.id === me);

  // Every player got their own personalized view — each matching their own
  // roster entry (teams differ per player, so no cross-player comparison).
  for (const p of players) {
    const pid = choice(p);
    const v = lastView(p.messages);
    assert.equal(v.game, 'codenames');
    assert.equal(v.phase, 'clue');
    const entry = v.players.find((x) => x.id === pid);
    assert.ok(entry, 'the player is seated');
    assert.equal(v.myTeam, entry.team);
    assert.equal(v.board.length, 25);
  }
  assert.equal(('key' in lastView(players[0].messages)) === myEntry.spymaster, true,
    'only spymasters carry the key');

  await shutdown();
});
