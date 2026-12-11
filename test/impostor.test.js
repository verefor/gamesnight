import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as createImpostor, clampSettings, PROMPTS } from '../client/js/host/games/impostor.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

// ---------- direct session tests (deterministic rng injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function makeSession(players, { settings, rng, ...extra } = {}) {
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
    ...extra, // guessSeconds / roundSeconds / revealSeconds test hooks
  };
  const s = createImpostor(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const submitClue = (s, id, clue) => s.action(P(id), { action: 'clue', clue });
const withClues = (s, ids) => {
  for (const id of ids) assert.equal(submitClue(s, id, `Clue ${id}`.slice(0, 24)), true, `${id} submits`);
};
const impostorOf = (s) => {
  for (const p of ['p1', 'p2', 'p3', 'p4']) {
    const v = s.view(p);
    if (v && v.role === 'impostor') return p;
  }
  throw new Error('no impostor found');
};
// Hidden mode: the impostor is whoever holds the odd word (pair.b with rng () => 0).
const impostorByWord = (s) => {
  const crewWord = PROMPTS[0].a;
  for (const p of ['p1', 'p2', 'p3', 'p4']) {
    const v = s.view(p);
    if (v && v.word && v.word !== crewWord) return p;
  }
  throw new Error('no odd word found');
};
const crewIds = (s, ids) => ids.filter((id) => s.view(id).role === 'crew');
const voteAll = (s, ids, targetOf) => {
  for (const id of ids) {
    const target = targetOf(id);
    assert.equal(s.action(P(id), { action: 'vote', suspect: target }), true, `${id} votes ${target}`);
  }
};
// Poll until fn() returns truthy — real game timers fire late under test load.
const until = async (fn, ms = 5000) => {
  const dl = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > dl) throw new Error('until: timeout');
    await wait(25);
  }
};

test('clampSettings: timers, reveal mode and impostorKnows clamped', () => {
  assert.deepEqual(clampSettings({ roundMinutes: -5 }), { roundMinutes: 0 });
  assert.deepEqual(clampSettings({ roundMinutes: 99 }), { roundMinutes: 30 });
  assert.deepEqual(clampSettings({ clueSeconds: -1 }), { clueSeconds: 0 });
  assert.deepEqual(clampSettings({ clueSeconds: 999 }), { clueSeconds: 180 });
  assert.deepEqual(clampSettings({ revealMode: 'one' }), { revealMode: 'one' });
  assert.deepEqual(clampSettings({ revealMode: 'bogus' }), { revealMode: 'all' });
  assert.deepEqual(clampSettings({ impostorKnows: 'yes' }), { impostorKnows: true });
  assert.deepEqual(clampSettings({ impostorKnows: 'no' }), { impostorKnows: false });
  assert.deepEqual(clampSettings({ impostorKnows: 'maybe' }), { impostorKnows: true });
  assert.deepEqual(clampSettings({ difficulty: 'medium' }), { difficulty: 'medium' });
  assert.deepEqual(clampSettings({ difficulty: 'hard' }), { difficulty: 'hard' });
  assert.deepEqual(clampSettings({ difficulty: 'impossible' }), { difficulty: 'easy' });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('prompt pack: plenty of pairs, every word unique, pairs differ', () => {
  assert.ok(PROMPTS.length >= 250, `got ${PROMPTS.length} pairs`);
  const words = new Set();
  for (const { a, b, cat } of PROMPTS) {
    assert.equal(typeof a, 'string', `bad crew word: ${a}`);
    assert.equal(typeof b, 'string', `bad impostor word: ${b}`);
    assert.ok(a.length >= 1 && a.length <= 24, `bad crew word: ${a}`);
    assert.ok(b.length >= 1 && b.length <= 24, `bad impostor word: ${b}`);
    assert.notEqual(a.toLowerCase(), b.toLowerCase(), `pair words identical: ${a}`);
    assert.ok(typeof cat === 'string' && cat.length > 0, `bad category on ${a}/${b}`);
    for (const w of [a, b]) {
      const key = w.toLowerCase();
      assert.equal(words.has(key), false, `duplicate word across pack: ${w}`);
      words.add(key);
    }
  }
});

test('impostor: ready gate starts the round; only the impostor is flagged (knows mode)', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p1').game, 'impostor');
  assert.equal('word' in s.view('p1'), false, 'no word before the deal');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  ready(s, 'p2');
  ready(s, 'p3');

  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(crew.length, 2, 'one impostor, two crew');

  const impView = s.view(imp);
  assert.equal(impView.phase, 'clues');
  assert.equal(impView.role, 'impostor');
  assert.equal(impView.word, PROMPTS[0].b, 'the impostor holds the pair word b');
  assert.equal('clues' in impView, false, 'no clues before the reveal');

  for (const id of crew) {
    const v = s.view(id);
    assert.equal(v.role, 'crew');
    assert.equal(v.word, PROMPTS[0].a, 'the crew all hold the pair word a');
  }
  // Privacy: the crew word must not appear anywhere in the impostor's payload.
  assert.equal(JSON.stringify(impView).includes(JSON.stringify(PROMPTS[0].a).slice(1, -1)), false,
    'crew word leaked into the impostor view');
  assert.equal('impostor' in s.view(crew[0]), false);
  assert.equal('impostor' in impView, false, 'the impostor list is sent to no one');
});

test('impostor: hidden mode - the impostor view is indistinguishable from crew', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { impostorKnows: false } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');

  const imp = impostorByWord(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(crew.length, 3, 'nobody is flagged in hidden mode');

  const impView = s.view(imp);
  assert.equal(impView.role, 'crew', 'the impostor is told they are crew');
  assert.deepEqual(Object.keys(impView).sort(), Object.keys(s.view(crew[0])).sort(),
    'the impostor view has exactly the same shape as a crew view');
  // And neither side ever sees the other word (the impostor's own view
  // legitimately holds their own word).
  assert.equal(JSON.stringify(impView).includes(JSON.stringify(PROMPTS[0].a).slice(1, -1)), false,
    'crew word leaked into the impostor view');
  for (const id of crew.filter((pid) => pid !== imp)) {
    assert.equal(JSON.stringify(s.view(id)).includes(JSON.stringify(PROMPTS[0].b).slice(1, -1)), false,
      'impostor word leaked into a crew view');
  }
});

test('impostor: which side of the pair the crew gets is randomized', () => {
  // rng () => 0 keeps the natural order: crew = pair.a, impostor = pair.b
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
    for (const id of ['p1', 'p2', 'p3']) ready(s, id);
    const imp = impostorOf(s);
    const crew = crewIds(s, ['p1', 'p2', 'p3']);
    assert.equal(s.view(crew[0]).word, PROMPTS[0].a);
    assert.equal(s.view(imp).word, PROMPTS[0].b);
  }
  // rng () => 0.5 flips the deal: crew = pair.b, impostor = pair.a
  {
    const idx = Math.floor(0.5 * PROMPTS.length); // same pick formula as startGame
    const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0.5 });
    for (const id of ['p1', 'p2', 'p3']) ready(s, id);
    const imp = impostorOf(s);
    const crew = crewIds(s, ['p1', 'p2', 'p3']);
    assert.equal(s.view(crew[0]).word, PROMPTS[idx].b, 'crew got the flipped side');
    assert.equal(s.view(imp).word, PROMPTS[idx].a, 'impostor got the other side');
  }
});

test('impostor: medium difficulty draws two words of one category', () => {
  const catOf = new Map();
  for (const p of PROMPTS) {
    catOf.set(p.a.toLowerCase(), p.cat);
    catOf.set(p.b.toLowerCase(), p.cat);
  }
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0.5, settings: { difficulty: 'medium' } });
  for (const id of ['p1', 'p2', 'p3']) ready(s, id);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  const crewWord = s.view(crew[0]).word;
  const impWord = s.view(imp).word;
  assert.notEqual(crewWord.toLowerCase(), impWord.toLowerCase(), 'two different words');
  assert.equal(catOf.get(crewWord.toLowerCase()), catOf.get(impWord.toLowerCase()),
    `${crewWord} and ${impWord} share a category`);
  assert.equal(s.view('p1').settings.difficulty, 'medium');
});

test('impostor: hard difficulty draws any two words', () => {
  const all = new Set(PROMPTS.flatMap((p) => [p.a.toLowerCase(), p.b.toLowerCase()]));
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0.5, settings: { difficulty: 'hard' } });
  for (const id of ['p1', 'p2', 'p3']) ready(s, id);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  const crewWord = s.view(crew[0]).word;
  const impWord = s.view(imp).word;
  assert.notEqual(crewWord.toLowerCase(), impWord.toLowerCase(), 'two different words');
  assert.ok(all.has(crewWord.toLowerCase()) && all.has(impWord.toLowerCase()), 'both words come from the pack');
});

test('impostor: category shows above the word on easy/medium, hidden on hard', () => {
  // easy: the pair's category reaches every seated player
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  for (const id of ['p1', 'p2', 'p3']) ready(s, id);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(s.view(crew[0]).category, PROMPTS[0].cat);
  assert.equal(s.view(imp).category, PROMPTS[0].cat, 'the impostor sees the category too (both words share it)');

  // medium: same guarantee, word drawn from a category pool
  const { s: s2 } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0.5, settings: { difficulty: 'medium' } });
  for (const id of ['p1', 'p2', 'p3']) ready(s2, id);
  assert.equal(typeof s2.view('p1').category, 'string');

  // hard: no category anywhere — it would hint at the crew word's theme
  const { s: s3 } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0.5, settings: { difficulty: 'hard' } });
  for (const id of ['p1', 'p2', 'p3']) ready(s3, id);
  for (const id of ['p1', 'p2', 'p3']) assert.equal('category' in s3.view(id), false, `no category in ${id}'s view`);
});

test('impostor: clue validation and all-at-once reveal', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');

  assert.equal(submitClue(s, 'p1', 'Bitter'), true);
  assert.equal(submitClue(s, 'p1', 'Again'), false, 'one clue per player');
  assert.equal(submitClue(s, 'p1', 'x'), false, 'too short');
  assert.equal(submitClue(s, 'p1', '!!!'), false, 'no letters');
  assert.equal(s.view('p2').phase, 'clues', 'the round waits for the rest');
  assert.deepEqual(s.view('p2').submitted, ['p1'], 'submitted pips are public');
  // Everyone still typing their clue word is on turn at once.
  assert.deepEqual(s.view('p2').turn, ['p2', 'p3'], 'only the holdouts are on turn');

  submitClue(s, 'p2', 'Steamy');
  assert.equal(s.view('p3').phase, 'clues', 'still waiting for the last clue');
  submitClue(s, 'p3', 'Warm');
  assert.equal(s.view('p1').phase, 'play', 'all clues in → straight to discussion (all mode)');
  const clues = s.view('p1').clues;
  assert.equal(clues.length, 3);
  assert.deepEqual(clues.map((c) => c.clue).sort(), ['BITTER', 'STEAMY', 'WARM']);
  assert.deepEqual(clues.map((c) => c.name).sort(), ['P1', 'P2', 'P3']);
});

test('impostor: one-at-a-time mode takes turns; each clue is public at once', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { revealMode: 'one' } });
  for (const id of ['p1', 'p2', 'p3']) ready(s, id);
  assert.equal(s.view('p1').phase, 'turns');
  const first = s.view('p1').turn;
  assert.ok(first, 'a turn holder is seated');
  assert.equal(s.view(first).isMyTurn, true, 'the turn holder knows it is their turn');
  assert.equal(s.view('p1').turn, first, 'everyone sees whose turn it is');

  const others = ['p1', 'p2', 'p3'].filter((id) => id !== first);
  assert.equal(submitClue(s, others[0], 'Early'), false, 'only the turn holder can submit');
  assert.equal(s.action(P(first), { action: 'revealNext' }), false, 'revealNext is gone');

  assert.equal(submitClue(s, first, 'First'), true);
  assert.deepEqual(s.view('p1').clues.map((c) => c.clue), ['FIRST'], 'the clue is public immediately');

  const second = s.view('p1').turn;
  assert.notEqual(second, first, 'the turn passed on');
  assert.equal(submitClue(s, second, 'Second'), true);
  const third = s.view('p1').turn;
  assert.notEqual(third, second);
  assert.notEqual(third, first);
  assert.equal(submitClue(s, third, 'Third'), true);
  assert.equal(s.view('p1').phase, 'play', 'all turns done → discussion');
  assert.equal(s.view('p1').clues.length, 3);
  assert.deepEqual(s.view('p1').clues.map((c) => c.clue), ['FIRST', 'SECOND', 'THIRD'], 'clues stay in turn order');
});

test('impostor: turn timer skips a player who runs out the clock', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    rng: () => 0,
    settings: { revealMode: 'one', clueSeconds: 1 },
  });
  for (const id of ['p1', 'p2', 'p3']) ready(s, id);
  const first = s.view('p1').turn;
  // The first player stalls — the per-turn timer skips them.
  const next = await until(() => {
    const t = s.view('p1').turn;
    return t && t !== first ? t : null;
  });
  assert.equal(s.view('p1').clues.length, 0, 'the skipped player gave no clue');
  assert.equal(submitClue(s, next, 'In'), true);
  const last = s.view('p1').turn;
  assert.equal(submitClue(s, last, 'In2'), true);
  assert.equal(s.view('p1').phase, 'play', 'turns end without the skipped player');
  assert.equal(s.view('p1').clues.length, 2, 'only two clues made it');
  assert.equal(submitClue(s, first, 'Late'), false, 'no second slot for the skipped player');
});

test('impostor: the current clue-giver leaving passes the turn', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0, settings: { revealMode: 'one' } });
  for (const id of ['p1', 'p2', 'p3', 'p4']) ready(s, id);
  const first = s.view('p1').turn;
  assert.equal(submitClue(s, first, 'One'), true);
  const second = s.view('p1').turn;
  s.playerLeft(second); // a crew member leaves mid-turns (rng 0 deals p2 the impostor, who already went)
  assert.equal(s.view('p1').phase, 'turns', 'the round carries on');
  const third = s.view('p1').turn;
  assert.notEqual(third, second, 'the leaver does not get the turn');
  assert.equal(submitClue(s, third, 'Three'), true);
  const fourth = s.view('p1').turn;
  assert.equal(submitClue(s, fourth, 'Four'), true);
  assert.equal(s.view('p1').phase, 'play');
  assert.equal(s.view('p1').clues.length, 3, "the leaver's clue is simply missing");
});

test('impostor: vote catches the impostor, then last-chance guess', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const imp = impostorOf(s);
  withClues(s, ['p1', 'p2', 'p3']);

  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p2' }), false, 'no voting before it is called');
  // Calling the vote is itself a vote: a lone call does not start it.
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.view('p1').phase, 'play', 'one call is not a majority');
  assert.deepEqual(s.view('p1').called, ['p1'], 'the call is public');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true, 'calling again takes the call back');
  assert.deepEqual(s.view('p1').called, [], 'the call was backed out');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.action(P('p2'), { action: 'accuse' }), true, 'majority reached');
  assert.equal(s.view('p1').phase, 'vote');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p1' }), false, 'no self-vote');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'zz' }), false, 'no unknown suspect');

  // Everyone votes; the two crew members pin the impostor.
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === imp ? crew[0] : imp));
  assert.equal(s.view('p1').phase, 'guess', 'majority caught the impostor');
  assert.equal(s.view('p1').accused, imp);
  assert.equal(s.view(crew[0]).accused, imp, 'everyone sees who is on trial');
  assert.deepEqual(s.view('p1').turn, [imp], 'the caught impostor holds the turn');
  assert.equal('clues' in s.view('p1'), true, 'the clues stay on the board');

  // Not the accused? No guessing.
  assert.equal(s.action(P(crew[0]), { action: 'guess', word: 'anything' }), false);
  // Right guess steals the win.
  assert.equal(s.action(P(imp), { action: 'guess', word: PROMPTS[0].a }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.impostorWon, true, 'the right guess steals the win');
  assert.equal(v.result.impostorCaught, true);
  assert.equal(v.result.reason, 'caught-right');
  assert.equal(v.result.crewWord, PROMPTS[0].a);
  assert.equal(v.result.impostorWord, PROMPTS[0].b);
  assert.equal(v.result.impostor, imp);
  assert.deepEqual(v.result.winners, [imp]);
  assert.equal(v.result.clues.length, 3, 'the full clue list is revealed');
});

test('impostor: wrong guess or giving up - crew wins', () => {
  for (const guessAction of [{ action: 'guess', word: 'Totally Wrong' }, { action: 'giveUp' }]) {
    const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
    ready(s, 'p1');
    ready(s, 'p2');
    ready(s, 'p3');
    const imp = impostorOf(s);
    const crew = crewIds(s, ['p1', 'p2', 'p3']);
    withClues(s, ['p1', 'p2', 'p3']);
    assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p2'), { action: 'accuse' }), true, 'majority starts the vote');
    voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === imp ? crew[0] : imp));
    assert.equal(s.action(P(imp), guessAction), true);
    const v = s.view('p1');
    assert.equal(v.phase, 'over');
    assert.equal(v.result.impostorWon, false);
    assert.equal(v.result.impostorCaught, true);
    assert.equal(v.result.reason, 'caught-wrong');
    assert.deepEqual(v.result.winners, crew);
  }
});

test('impostor: call-the-vote majority - leaver can push it over the line', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  for (const id of ['p1', 'p2', 'p3', 'p4']) ready(s, id);
  withClues(s, ['p1', 'p2', 'p3', 'p4']);
  // 4 seated → 3 calls needed.
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.action(P('p2'), { action: 'accuse' }), true);
  assert.equal(s.view('p1').phase, 'play', '2/3 is not a majority of 4');
  assert.equal(s.action(P('p3'), { action: 'accuse' }), true);
  assert.equal(s.view('p1').phase, 'vote', '3/4 is a majority');

  // Two calls pending (2/3 needed after a leaver) + a leaver → vote starts.
  const { s: s2 } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  for (const id of ['p1', 'p2', 'p3', 'p4']) ready(s2, id);
  withClues(s2, ['p1', 'p2', 'p3', 'p4']);
  s2.action(P('p1'), { action: 'accuse' });
  s2.action(P('p2'), { action: 'accuse' });
  assert.equal(s2.view('p1').phase, 'play');
  s2.playerLeft('p4'); // not the impostor (rng 0 deals p2), 3 seated → 2 needed
  assert.equal(s2.view('p1').phase, 'vote', 'the leaver pushed the call over the majority');
});

test('impostor: wrong or split vote - the impostor escapes', () => {
  // Wrong target (4 players: the crew vote one of their own).
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
    for (const id of ['p1', 'p2', 'p3', 'p4']) ready(s, id);
    const imp = impostorOf(s);
    withClues(s, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p2'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p3'), { action: 'accuse' }), true, 'majority starts the vote');
    const others = ['p1', 'p2', 'p3', 'p4'].filter((id) => id !== imp);
    // Everyone votes others[0] (who votes others[1] — no self-votes); that is
    // a crew member with the most votes → impostor wins.
    voteAll(s, ['p1', 'p2', 'p3', 'p4'], (id) => (id === others[0] ? others[1] : others[0]));
    const v = s.view('p1');
    assert.equal(v.phase, 'over');
    assert.equal(v.result.impostorWon, true);
    assert.equal(v.result.reason, 'wrong');
    assert.deepEqual(v.result.winners, [imp]);
    // The accusation line names the actual accused, exactly once — the old
    // finish() duplicate rendered `this.accused ?? ''` as "Someone".
    const accusation = v.log.filter((l) => l.includes('— not the impostor.'));
    assert.equal(accusation.length, 1, 'exactly one accusation line');
    assert.match(accusation[0], new RegExp(`The group accused ${others[0].toUpperCase()} — not the impostor\\.`));
    assert.ok(v.log.every((l) => !/accused Someone/.test(l)), 'no "accused Someone" placeholder line');
  }
  // Split vote → the impostor slips away too.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
    for (const id of ['p1', 'p2', 'p3', 'p4']) ready(s, id);
    withClues(s, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p2'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p3'), { action: 'accuse' }), true, 'majority starts the vote');
    // A perfect circle: p1→p2, p2→p3, p3→p4, p4→p1 — one vote each.
    voteAll(s, ['p1', 'p2', 'p3', 'p4'], (id) => {
      const order = ['p1', 'p2', 'p3', 'p4'];
      return order[(order.indexOf(id) + 1) % order.length];
    });
    const v = s.view('p1');
    assert.equal(v.phase, 'over');
    assert.equal(v.result.impostorWon, true);
    assert.equal(v.result.reason, 'split');
  }
});

test('impostor: clue timer fires with missing clues, straight to discussion', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { clueSeconds: 1 } });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  submitClue(s, 'p1', 'Late');
  const phase = await until(() => (s.view('p1').phase === 'play' ? 'play' : null));
  assert.equal(phase, 'play', 'the timer ends the clue phase');
  assert.equal(s.view('p1').clues.length, 1, 'only the submitted clue shows');
  assert.deepEqual(s.view('p1').clues[0].clue, 'LATE', 'clues are stored sanitized (uppercased)');
});

test('impostor: round timer runs the impostor out', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, roundSeconds: 0.2 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const v = await until(() => (s.view('p1').phase === 'over' ? s.view('p1') : null));
  assert.equal(v.result.impostorWon, true);
  assert.equal(v.result.reason, 'time');
});

test('impostor: the impostor leaving hands the crew the win', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  s.playerLeft(imp);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.impostorWon, false);
  assert.equal(v.result.reason, 'fled');
  assert.deepEqual(v.result.winners, crew);
});

test('impostor: a crew leaver during clues does not stall the round', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  for (const id of ['p1', 'p2', 'p3', 'p4']) ready(s, id);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3', 'p4']);
  s.playerLeft(crew[0]); // one crew member leaves before submitting
  const remaining = crew.slice(1);
  for (const id of remaining) submitClue(s, id, `Clue${id}`);
  submitClue(s, imp, 'Odd');
  assert.equal(s.view('p1').phase, 'play', 'the remaining three advance the round');
  assert.equal(s.view('p1').clues.length, 3, "the leaver's missing clue just isn't there");
});

test('impostor: too few players aborts the round', () => {
  const { s, ended, aborted } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  s.playerLeft(crew[0]); // 2 players left — below the minimum
  assert.equal(ended(), true);
  assert.ok(aborted(), 'round aborted with a message');
  assert.equal(imp !== null, true);
});

test('impostor: a reconnecting player gets their seat and word back', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  const imp = impostorOf(s);
  const before = s.view(imp).word;
  s.playerLeft(imp);
  // (an impostor leaving ends the round — reconnect into a fresh round instead)
  const { s: s2 } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  for (const id of ['p1', 'p2', 'p3']) ready(s2, id);
  const crew = crewIds(s2, ['p1', 'p2', 'p3']);
  const leaver = crew[0];
  const wordBefore = s2.view(leaver).word;
  s2.playerLeft(leaver);
  assert.equal(s2.view(leaver).word, null, 'a leaver is a spectator');
  s2.playerJoined({ id: leaver, name: leaver.toUpperCase(), color: '#ffffff' });
  assert.equal(s2.view(leaver).word, wordBefore, 'the word comes back with the seat');
  assert.equal(s2.view(leaver).phase, 'clues');
  assert.notEqual(before, null);
});
