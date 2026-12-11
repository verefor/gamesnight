import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as createImpostorQ, clampSettings, meta } from '../client/js/host/games/impostorq.js';
import { create as createImpostor, PROMPTS } from '../client/js/host/games/impostor.js';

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
    ...extra, // guessSeconds / roundSeconds test hooks
  };
  const s = createImpostorQ(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const readyAll = (s, ids) => { for (const id of ids) ready(s, id); };
const ask = (s, id, target, question) => s.action(P(id), { action: 'ask', target, question });
const answer = (s, id, text) => s.action(P(id), { action: 'answer', answer: text });
const done = (s, id) => s.action(P(id), { action: 'done' });
const impostorOf = (s) => {
  for (const p of ['p1', 'p2', 'p3', 'p4']) {
    const v = s.view(p);
    if (v && v.role === 'impostor') return p;
  }
  throw new Error('no impostor found');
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

test('meta + clampSettings: timers, typedQa, impostorKnows and difficulty clamped', () => {
  assert.equal(meta.id, 'impostorq');
  assert.equal(meta.name, 'Impostor - questions');
  assert.equal(meta.category, 'social');
  assert.ok(meta.minPlayers >= 3);

  assert.deepEqual(clampSettings({ roundMinutes: -5 }), { roundMinutes: 0 });
  assert.deepEqual(clampSettings({ roundMinutes: 99 }), { roundMinutes: 30 });
  assert.deepEqual(clampSettings({ questionSeconds: -1 }), { questionSeconds: 0 });
  assert.deepEqual(clampSettings({ questionSeconds: 999 }), { questionSeconds: 180 });
  assert.deepEqual(clampSettings({ typedQa: 'yes' }), { typedQa: true });
  assert.deepEqual(clampSettings({ typedQa: 'no' }), { typedQa: false });
  assert.deepEqual(clampSettings({ typedQa: 'maybe' }), { typedQa: true });
  assert.deepEqual(clampSettings({ impostorKnows: 'no' }), { impostorKnows: false });
  assert.deepEqual(clampSettings({ impostorKnows: 'maybe' }), { impostorKnows: true });
  assert.deepEqual(clampSettings({ difficulty: 'hard' }), { difficulty: 'hard' });
  assert.deepEqual(clampSettings({ difficulty: 'impossible' }), { difficulty: 'easy' });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('impostorq: ready gate starts the round; word privacy like Impostor - clues', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p1').game, 'impostorq');
  assert.equal('word' in s.view('p1'), false, 'no word before the deal');

  readyAll(s, ['p1', 'p2', 'p3']);

  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(crew.length, 2, 'one impostor, two crew');

  const impView = s.view(imp);
  assert.equal(impView.phase, 'questions');
  assert.equal(impView.role, 'impostor');
  assert.equal(impView.word, PROMPTS[0].b, 'the impostor holds the pair word b');
  // Privacy: the crew word must not appear anywhere in the impostor's payload.
  assert.equal(JSON.stringify(impView).includes(JSON.stringify(PROMPTS[0].a).slice(1, -1)), false,
    'crew word leaked into the impostor view');
  assert.equal('impostor' in s.view(crew[0]), false);
  assert.equal('impostor' in impView, false, 'the impostor list is sent to no one');
  for (const id of crew) {
    assert.equal(s.view(id).word, PROMPTS[0].a, 'the crew all hold the pair word a');
    assert.equal(s.view(id).role, 'crew');
  }
});

test('impostorq: hidden mode - the impostor view is indistinguishable from crew', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { impostorKnows: false } });
  readyAll(s, ['p1', 'p2', 'p3']);
  const odd = ['p1', 'p2', 'p3'].find((id) => s.view(id).word !== PROMPTS[0].a);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  assert.equal(crew.length, 3, 'nobody is flagged in hidden mode');
  const impView = s.view(odd);
  assert.equal(impView.role, 'crew', 'the impostor is told they are crew');
  // Turn-specific fields (whose ask turn it is) legitimately differ between
  // players — strip them before comparing the shapes.
  const shape = (v) => {
    const { turn, isMyTurn, targets, ...rest } = v;
    return Object.keys(rest).sort();
  };
  assert.deepEqual(shape(impView), shape(s.view(crew.find((id) => id !== odd))),
    'the impostor view has exactly the same shape as a crew view');
});

test('impostorq: typed questions - rotation, public Q&A and the bounce-back rule', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const first = s.view('p1').turn[0];
  assert.ok(first, 'a turn holder is seated');
  assert.deepEqual(s.view('p1').turn, [first], 'only the asker is on turn before asking');
  assert.equal(s.view(first).isMyTurn, true);
  const others = ['p1', 'p2', 'p3'].filter((id) => id !== first);
  assert.deepEqual([...s.view(first).targets].sort(), others, 'everyone else is a valid first target');

  assert.equal(ask(s, others[0], first, 'Early?'), false, 'only the turn holder can ask');
  assert.equal(ask(s, first, first, 'Self?'), false, 'no self-target');
  assert.equal(ask(s, first, 'zz', 'Ghost?'), false, 'no unknown target');
  assert.equal(ask(s, first, others[0], 'x'), false, 'question too short');
  assert.equal(ask(s, first, others[0]), false, 'typed mode requires a question');

  assert.equal(ask(s, first, others[0], 'Is yours a drink?'), true);
  assert.equal(s.view(first).answering, others[0], 'the target owes the answer');
  // Typed mode: the asker's part is done — only the answerer stays on turn.
  assert.deepEqual(s.view('p1').turn, [others[0]]);
  const entry = s.view(first).qa[0];
  assert.equal(entry.asker, first);
  assert.equal(entry.target, others[0]);
  assert.equal(entry.question, 'Is yours a drink?');
  assert.equal(entry.answer, null, 'the question is public before the answer');
  assert.equal(answer(s, first, 'Not me'), false, 'only the target answers');
  assert.equal(answer(s, others[0], 'y'), false, 'answers need 2+ chars');

  assert.equal(answer(s, others[0], 'Sometimes, yes'), true);
  assert.equal(s.view(first).qa[0].answer, 'Sometimes, yes', 'the answer is public');
  assert.equal(s.view(first).answering, null);
  const second = s.view(first).turn[0];
  assert.notEqual(second, first, 'the turn rotated on');
  assert.deepEqual([...s.view(second).targets].sort(), [first, others[0]].sort(), 'a bystander may ask anyone');
  assert.equal(ask(s, second, others[0], 'And yours?'), true);
  assert.equal(answer(s, others[0], 'Nope'), true);
  const third = s.view(second).turn[0];
  assert.equal(third, others[0], 'the rotation continues around the table');
  assert.ok(!s.view(third).targets.includes(second), 'the asker cannot be asked back immediately');
  assert.equal(ask(s, third, second, 'Bounce back?'), false, 'the bounce-back is blocked');
  assert.deepEqual(s.view(third).targets, [first], 'everyone else is still fair game');
  assert.equal(s.view(first).qa.length, 2, 'the full history is public');
});

test('impostorq: untyped mode - ask without text, the asker ends the exchange', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { typedQa: false } });
  readyAll(s, ['p1', 'p2', 'p3']);
  const first = s.view('p1').turn[0];
  const others = ['p1', 'p2', 'p3'].filter((id) => id !== first);
  assert.equal(ask(s, first, others[0]), true, 'no question text needed');
  assert.equal(ask(s, first, others[1]), false, 'one exchange at a time');
  assert.equal(done(s, others[0]), false, 'only the asker ends the exchange');
  assert.equal(done(s, first), true);
  const second = s.view(first).turn[0];
  assert.notEqual(second, first, 'the turn rotated');
  assert.equal(s.view(first).qa.length, 1, 'the exchange is on the record');
  assert.equal(s.view(first).qa[0].question, null, 'no text in untyped mode');
  assert.equal(answer(s, others[0], 'Spoken'), false, 'no typed answers in untyped mode');
  assert.equal(done(s, second), false, 'the asker must ask someone first');
  const secondTarget = s.view(second).targets[0];
  assert.equal(ask(s, second, secondTarget), true);
  assert.equal(done(s, second), true);
  assert.ok(s.view(first).turn?.[0] && s.view(first).turn[0] !== second);
});

test('impostorq: question timer skips a stalled asker', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    rng: () => 0,
    settings: { questionSeconds: 1 },
  });
  readyAll(s, ['p1', 'p2', 'p3']);
  const first = s.view('p1').turn[0];
  // The first player stalls — the per-question timer moves the turn on.
  const next = await until(() => {
    const t = s.view('p1').turn[0];
    return t && t !== first ? t : null;
  });
  assert.equal(s.view('p1').qa.length, 0, 'the skipped exchange left no record');
  assert.equal(s.view('p1').log.some((l) => l.includes('ran out of time')), true, 'the skip is logged');
  const target = s.view(next).targets.find((id) => id !== first) || s.view(next).targets[0];
  assert.equal(ask(s, next, target, 'Late but allowed?'), true);
  assert.equal(answer(s, target, 'Fine'), true);
  assert.equal(s.view('p1').qa.length, 1);
});

test('impostorq: a stalled answer moves the turn on', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    rng: () => 0,
    settings: { questionSeconds: 1 },
  });
  readyAll(s, ['p1', 'p2', 'p3']);
  const first = s.view('p1').turn[0];
  const target = s.view(first).targets[0];
  assert.equal(ask(s, first, target, 'Quick?'), true);
  // The target never answers — the timer hands the turn on. While the
  // exchange runs the answerer holds the turn; it passes once they stall out.
  const turn = await until(() => {
    const v = s.view('p1');
    return v.answering === null && v.turn[0] !== first ? v.turn[0] : null;
  });
  assert.equal(s.view('p1').answering, null);
  assert.equal(s.view('p1').qa.length, 1, 'the question stays on the record');
  assert.equal(s.view('p1').qa[0].answer, null, 'unanswered');
  assert.equal(s.view('p1').log.some((l) => l.includes('never answered')), true);
  assert.equal(answer(s, target, 'Too late'), false, 'no late answers');
  assert.equal(turn !== first, true);
});

test('impostorq: vote catches the impostor, then last-chance guess', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);

  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p2' }), false, 'no voting before it is called');
  // Calling the vote is itself a vote: a lone call does not start it.
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.view('p1').phase, 'questions', 'one call is not a majority');
  assert.deepEqual(s.view('p1').called, ['p1'], 'the call is public');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true, 'calling again takes the call back');
  assert.deepEqual(s.view('p1').called, [], 'the call was backed out');
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.action(P('p2'), { action: 'accuse' }), true, 'majority reached');
  assert.equal(s.view('p1').phase, 'vote');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'p1' }), false, 'no self-vote');
  assert.equal(s.action(P('p1'), { action: 'vote', suspect: 'zz' }), false, 'no unknown suspect');

  voteAll(s, ['p1', 'p2', 'p3'], (id) => (id === imp ? crew[0] : imp));
  assert.equal(s.view('p1').phase, 'guess', 'majority caught the impostor');
  assert.equal(s.view('p1').accused, imp);
  assert.equal('qa' in s.view('p1'), true, 'the Q&A history stays on the board');

  assert.equal(s.action(P(crew[0]), { action: 'guess', word: 'anything' }), false, 'not the accused? no guessing');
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
  assert.equal(v.result.typed, true);
  assert.equal(v.result.qa.length, 0, 'no questions were asked before the vote');
});

test('impostorq: wrong guess, give up, wrong vote and split vote - impostor-friendly ends', () => {
  // Caught but wrong guess / give up → crew wins.
  for (const guessAction of [{ action: 'guess', word: 'Totally Wrong' }, { action: 'giveUp' }]) {
    const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3']);
    const imp = impostorOf(s);
    const crew = crewIds(s, ['p1', 'p2', 'p3']);
    const first = s.view('p1').turn[0];
    const target = s.view(first).targets[0];
    ask(s, first, target, 'Well?');
    answer(s, target, 'Certainly');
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
    assert.equal(v.result.qa.length, 1, 'the exchange is revealed');
    assert.equal(v.result.qa[0].question, 'Well?');
    assert.equal(v.result.qa[0].answer, 'Certainly');
  }
  // Wrong target → impostor wins.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    const imp = impostorOf(s);
    assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p2'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p3'), { action: 'accuse' }), true, 'majority starts the vote');
    const others = ['p1', 'p2', 'p3', 'p4'].filter((id) => id !== imp);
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
  // Split vote → the impostor slips away.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p2'), { action: 'accuse' }), true);
    assert.equal(s.action(P('p3'), { action: 'accuse' }), true, 'majority starts the vote');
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

test('impostorq: call-the-vote majority - leaver can push it over the line', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4']);
  // 4 seated → 3 calls needed; questions keep rotating meanwhile.
  assert.equal(s.action(P('p1'), { action: 'accuse' }), true);
  assert.equal(s.action(P('p2'), { action: 'accuse' }), true);
  assert.equal(s.view('p1').phase, 'questions', '2/3 is not a majority of 4');
  assert.equal(s.action(P('p3'), { action: 'accuse' }), true);
  assert.equal(s.view('p1').phase, 'vote', '3/4 is a majority');

  // Two calls pending (2/3 needed after a leaver) + a leaver → vote starts.
  const { s: s2 } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
  readyAll(s2, ['p1', 'p2', 'p3', 'p4']);
  s2.action(P('p1'), { action: 'accuse' });
  s2.action(P('p2'), { action: 'accuse' });
  assert.equal(s2.view('p1').phase, 'questions');
  s2.playerLeft('p4'); // not the impostor (rng 0 deals p2), 3 seated → 2 needed
  assert.equal(s2.view('p1').phase, 'vote', 'the leaver pushed the call over the majority');
});

test('impostorq: round timer runs the impostor out', async () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, roundSeconds: 0.2 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const v = await until(() => (s.view('p1').phase === 'over' ? s.view('p1') : null));
  assert.equal(v.result.impostorWon, true);
  assert.equal(v.result.reason, 'time');
});

test('impostorq: the impostor leaving hands the crew the win', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  s.playerLeft(imp);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.impostorWon, false);
  assert.equal(v.result.reason, 'fled');
  assert.deepEqual(v.result.winners, crew);
});

test('impostorq: leavers - the asker passes the turn, the answerer hands it back', () => {
  // The current asker leaving passes the turn to the next player.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    const first = s.view('p1').turn[0];
    s.playerLeft(first);
    const after = s.view('p1');
    if (after.phase === 'questions') {
      assert.ok(after.turn?.length && after.turn[0] !== first, 'the turn passed on');
    }
    // (if the asker was the impostor the round simply ended — fled)
  }
  // The player owing an answer leaves: the same asker asks someone else.
  {
    const { s } = makeSession([P('p1'), P('p2'), P('p3'), P('p4')], { rng: () => 0.99 });
    readyAll(s, ['p1', 'p2', 'p3', 'p4']);
    const first = s.view('p1').turn[0];
    const targets = s.view(first).targets;
    assert.ok(targets.length >= 2, 'several targets available');
    assert.equal(ask(s, first, targets[0], 'Hello?'), true);
    s.playerLeft(targets[0]); // the answerer vanishes
    assert.equal(s.view('p1').answering, null, 'the pending answer is dropped');
    assert.deepEqual(s.view('p1').turn, [first], 'the SAME asker goes again');
    assert.equal(ask(s, first, targets[1], 'Next one?'), true);
    assert.equal(answer(s, targets[1], 'Sure'), true);
  }
});

test('impostorq: too few players aborts the round', () => {
  const { s, ended, aborted } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const imp = impostorOf(s);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  s.playerLeft(crew[0]); // 2 players left — below the minimum
  assert.equal(ended(), true);
  assert.ok(aborted(), 'round aborted with a message');
  assert.ok(imp);
});

test('impostorq: a reconnecting player gets their seat and word back', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const crew = crewIds(s, ['p1', 'p2', 'p3']);
  const leaver = crew[0];
  const wordBefore = s.view(leaver).word;
  s.playerLeft(leaver);
  assert.equal(s.view(leaver).word, null, 'a leaver is a spectator');
  s.playerJoined({ id: leaver, name: leaver.toUpperCase(), color: '#ffffff' });
  assert.equal(s.view(leaver).word, wordBefore, 'the word comes back with the seat');
  assert.equal(s.view(leaver).phase, 'questions');
});

test('impostorq: the word draw comes from the shared Impostor - clues pack', () => {
  assert.equal(typeof createImpostor, 'function');
  // rng () => 0 picks PROMPTS[0] for the easy difficulty, same as the clues game.
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  const words = new Set(['p1', 'p2', 'p3'].map((id) => s.view(id).word));
  assert.equal(words.size, 2, 'exactly two distinct words are dealt');
  assert.ok([...words].every((w) => PROMPTS[0].a === w || PROMPTS[0].b === w), 'the pair comes from the pack');
});
