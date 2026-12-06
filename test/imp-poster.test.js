import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meta, create as createImpPoster, clampSettings } from '../client/js/host/games/imp-poster.js';
import { makeRoom, join, waitFor, lastView, waitForView, choice, rosterOf, send, shutdown } from './helpers.js';
import { loadAll } from '../client/js/host/data.js';

await loadAll(); // word lists for the host-side game modules

const WORDS = ['banana', 'camel', 'sunset', 'harbor', 'kite', 'planet'];
const COLORS = {
  p1: '#e63946', p2: '#06d6a0', p3: '#ffd166', p4: '#118ab2', p5: '#9b5de5',
};
const P = (id) => ({ id, name: id.toUpperCase(), color: COLORS[id] || '#e63946' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Deterministic session: noTimer keeps every countdown off (tests drive turns
// by hand); ctx.words replaces the bundled word pool; rng fixes the deal.
// Pass noTimer: false (plus *Seconds hooks) to exercise real timers.
function makeSession(playerIds, { settings, rng, words = WORDS, ...extra } = {}) {
  let ended = false;
  let aborted = null;
  const events = [];
  const roster = playerIds.map(P);
  const ctx = {
    players: () => roster,
    sendTo: () => {},
    broadcast: (msg) => { if (msg.t === 'gameEvent') events.push(msg.ev); },
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    noTimer: true,
    words,
    ...(rng ? { rng } : {}),
    ...extra, // noTimer: false, voteSeconds, guessSeconds, lineSeconds …
  };
  const s = createImpPoster(ctx);
  if (settings) {
    assert.equal(s.action(P(playerIds[0]), { action: 'setSettings', settings }), true);
  }
  s.start();
  return {
    s,
    events,
    ended: () => ended,
    aborted: () => aborted,
    lastEvent: () => events[events.length - 1],
    roster,
  };
}

const ready = (h, id) => assert.equal(h.s.action(P(id), { action: 'ready' }), true);
const readyAll = (h, ids) => { for (const id of ids) ready(h, id); };
// Draw one line as the given player and end their turn.
const drawLine = (h, id, n = 1) => {
  h.s.action(P(id), {
    action: 'stroke', id: `s-${id}-${n}`, color: COLORS[id] || P(id).color, size: 6,
    points: n === 1 ? [[0.1, 0.1], [0.5, 0.5]] : [[0.5, 0.5], [0.9, 0.1]],
  });
  assert.equal(h.s.action(P(id), { action: 'endLine' }), true, `${id} ends their turn`);
};
// Walk the whole drawing phase: every player draws twice.
const drawEverything = (h, ids) => {
  for (let i = 0; i < ids.length * 2; i++) {
    const drawer = h.s.view(ids[0]).turn;
    drawLine(h, drawer, (h.s.gone.get(drawer) || 0) + 1);
  }
};
const remove = (h, id) => h.roster.splice(h.roster.findIndex((p) => p.id === id), 1);
const impostorOf = (h) => {
  for (const p of h.roster) {
    if (h.s.view(p.id).role === 'impostor') return p.id;
  }
  throw new Error('no impostor found');
};
const crewIds = (h) => h.roster.map((p) => p.id).filter((id) => id !== impostorOf(h));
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

test('meta: a 3-12 player drawing game in the drawing category', () => {
  assert.equal(meta.id, 'imp-poster');
  assert.equal(meta.name, 'Imp-poster');
  assert.equal(meta.category, 'drawing');
  assert.equal(meta.minPlayers, 3);
  assert.equal(meta.maxPlayers, 12);
});

test('clampSettings: the line timer clamps into range; junk falls back', () => {
  assert.deepEqual(clampSettings({ lineSeconds: -5 }), { lineSeconds: 0 });
  assert.deepEqual(clampSettings({ lineSeconds: 999 }), { lineSeconds: 300 });
  assert.deepEqual(clampSettings({ lineSeconds: 'nope' }), { lineSeconds: 30 });
  assert.deepEqual(clampSettings({ bogus: 'x' }), {});
  assert.deepEqual(clampSettings(null), {});
});

test('ready gate deals the round: crew see the word, the impostor does not', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  assert.equal(h.s.phase, 'settings');
  assert.equal('word' in h.s.view('p1'), false, 'no word before the deal');

  ready(h, 'p1');
  assert.equal(h.s.phase, 'settings', 'one ready is not enough');
  readyAll(h, ['p2', 'p3']);
  assert.equal(h.s.phase, 'drawing');

  const imp = impostorOf(h);
  const crew = crewIds(h);
  assert.equal(crew.length, 2, 'one impostor, two crew');

  const impView = h.s.view(imp);
  assert.equal(impView.role, 'impostor');
  assert.equal('word' in impView, false, 'the impostor never sees the word');
  // Privacy: the word must not appear anywhere in the impostor's payload.
  assert.equal(JSON.stringify(impView).includes(WORDS[0]), false, 'word leaked into the impostor view');

  for (const id of crew) {
    const v = h.s.view(id);
    assert.equal(v.role, 'crew');
    assert.equal(v.word, WORDS[0], 'the crew all hold the same random word');
    assert.equal('impostor' in v, false, 'nobody is told who the impostor is');
  }
});

test('turns: everyone draws a single line, twice around the table, then the vote', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);

  // Six slots: each of the three players exactly twice.
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const drawer = h.s.view('p1').turn;
    seen.push(drawer);
    const v = h.s.view(drawer);
    assert.equal(v.myTurn, true, `${drawer} has the turn`);
    assert.equal(v.lineTotal, 6);
    assert.equal(v.lineIndex, i + 1);
    // Only the drawer may draw.
    const other = ['p1', 'p2', 'p3'].find((id) => id !== drawer);
    h.s.action(P(other), { action: 'stroke', id: 'x', color: COLORS[other], size: 6, points: [[0.1, 0.1]] });
    assert.equal(h.s.strokes.length, i, 'non-drawer strokes are rejected');
    drawLine(h, drawer, i + 1);
  }
  assert.equal(new Set(seen).size, 3, 'every player drew');
  for (const id of ['p1', 'p2', 'p3']) {
    assert.equal(h.s.gone.get(id), 2, `${id} went twice`);
  }
  assert.equal(h.s.phase, 'vote', 'two passes done — the vote starts');
  // The picture is shared: all six strokes reached every player's mirror.
  const v = h.s.view('p1');
  assert.equal(v.strokes.length, 6);
  assert.ok(v.strokes.every((s) => s.color === COLORS[s.pid]), 'strokes carry their artist color');
});

test('strokes: only the drawer may draw, and only in their own player color', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  const drawer = h.s.view('p1').turn;

  // Wrong color: rejected outright — the picture's attribution is the game.
  h.s.action(P(drawer), { action: 'stroke', id: 'bad', color: '#123456', size: 6, points: [[0.1, 0.1]] });
  assert.equal(h.s.strokes.length, 0);
  h.s.action(P(drawer), { action: 'stroke', id: 'good', color: COLORS[drawer].toUpperCase(), size: 6, points: [[0.2, 0.2]] });
  assert.equal(h.s.strokes.length, 1, 'case-insensitive own color accepted');
  // Junk geometry: rejected.
  h.s.action(P(drawer), { action: 'stroke', id: 'junk', color: COLORS[drawer], size: 6, points: [[2, 'x']] });
  assert.equal(h.s.strokes.length, 1);
  // Point batches ride without a color (DrawCanvas.flush) — appends to the
  // stroke in progress must not be bounced for missing color.
  h.s.action(P(drawer), { action: 'stroke', id: 'good', points: [[0.3, 0.3]] });
  assert.equal(h.s.strokes.length, 1, 'append, not a new stroke');
  assert.equal(h.s.strokes[0].pts.length, 2, 'append landed');
  assert.equal(h.lastEvent().type, 'points', 'appends broadcast as point events');
});

test('vote: catching the impostor gives one guess - wrong loses', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  drawEverything(h, ['p1', 'p2', 'p3']);
  assert.equal(h.s.phase, 'vote');

  const imp = impostorOf(h);
  const crew = crewIds(h);
  // Self-votes and unknown targets are rejected.
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: imp }), false);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: 'ghost' }), false);

  // The table votes the impostor out (the impostor votes too).
  for (const id of crew) assert.equal(h.s.action(P(id), { action: 'vote', suspect: imp }), true);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: crew[0] }), true);
  assert.equal(h.s.phase, 'guess', 'caught — one last chance');
  assert.equal(h.s.accused, imp);

  // Wrong guess: the crew wins.
  assert.equal(h.s.action(P(imp), { action: 'guess', word: 'SOMETHING ELSE' }), true);
  assert.equal(h.s.phase, 'over');
  assert.equal(h.s.result.impostorWon, false);
  assert.equal(h.s.result.impostorCaught, true);
  assert.equal(h.s.result.reason, 'caught-wrong');
  assert.equal(h.s.result.word, WORDS[0]);
  assert.deepEqual([...h.s.result.winners].sort(), [...crew].sort());
  assert.equal(h.ended(), true);
});

test('vote: a correct last-chance guess steals the win for the impostor', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  drawEverything(h, ['p1', 'p2', 'p3']);
  const imp = impostorOf(h);
  const crew = crewIds(h);
  for (const id of crew) assert.equal(h.s.action(P(id), { action: 'vote', suspect: imp }), true);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: crew[0] }), true);
  // Guessing is case/punctuation-insensitive.
  assert.equal(h.s.action(P(imp), { action: 'guess', word: '  ba-nana!! ' }), true);
  assert.equal(h.s.phase, 'over');
  assert.equal(h.s.result.impostorWon, true);
  assert.equal(h.s.result.reason, 'caught-right');
  assert.deepEqual(h.s.result.winners, [imp]);
});

test('vote: a wrong majority lets the impostor escape', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  drawEverything(h, ['p1', 'p2', 'p3']);
  const imp = impostorOf(h);
  const crew = crewIds(h);
  // The crew split their suspicion onto one innocent player; the impostor
  // piles on: 2 votes for crew[1], 1 for crew[0] — wrong target.
  assert.equal(h.s.action(P(crew[0]), { action: 'vote', suspect: crew[1] }), true);
  assert.equal(h.s.action(P(crew[1]), { action: 'vote', suspect: crew[0] }), true);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: crew[1] }), true);
  assert.equal(h.s.phase, 'over');
  assert.equal(h.s.result.impostorWon, true);
  assert.equal(h.s.result.reason, 'wrong');
  assert.deepEqual(h.s.result.winners, [imp]);
});

test('vote: a split vote also sets the impostor free', () => {
  const h = makeSession(['p1', 'p2', 'p3', 'p4'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3', 'p4']);
  drawEverything(h, ['p1', 'p2', 'p3', 'p4']);
  const imp = impostorOf(h);
  const crew = crewIds(h);
  // One vote each, all different: a four-way tie.
  assert.equal(h.s.action(P(crew[0]), { action: 'vote', suspect: imp }), true);
  assert.equal(h.s.action(P(crew[1]), { action: 'vote', suspect: crew[2] }), true);
  assert.equal(h.s.action(P(crew[2]), { action: 'vote', suspect: crew[0] }), true);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: crew[1] }), true);
  assert.equal(h.s.phase, 'over');
  assert.equal(h.s.result.impostorWon, true);
  assert.equal(h.s.result.reason, 'split');
});

test('give up: the caught impostor can fold immediately', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  drawEverything(h, ['p1', 'p2', 'p3']);
  const imp = impostorOf(h);
  const crew = crewIds(h);
  for (const id of crew) assert.equal(h.s.action(P(id), { action: 'vote', suspect: imp }), true);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: crew[0] }), true, 'the impostor votes too');
  assert.equal(h.s.phase, 'guess');
  assert.equal(h.s.action(P(imp), { action: 'giveUp' }), true);
  assert.equal(h.s.phase, 'over');
  assert.equal(h.s.result.impostorWon, false);
  assert.equal(h.s.result.guess, null);
});

test('timers: a drawer who runs out the clock passes with no line', async () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0, lineSeconds: 0.05, noTimer: false });
  readyAll(h, ['p1', 'p2', 'p3']);
  assert.equal(h.s.phase, 'drawing');
  const first = h.s.view('p1').turn;
  await until(() => h.s.view('p1').turn !== first, 2000);
  assert.equal(h.s.gone.get(first), 1, 'the missed slot counts as gone');
  assert.equal(h.s.strokes.length, 0, 'no line was drawn');
  // Everyone keeps missing — the round ends in a vote with an empty canvas.
  await until(() => h.s.phase === 'vote', 2000);
  assert.equal(h.s.strokes.length, 0);
});

test('timers: the vote timer abstains silent players and resolves', async () => {
  const h = makeSession(['p1', 'p2', 'p3'], {
    rng: () => 0, voteSeconds: 0.05, guessSeconds: 0.05, noTimer: false,
  });
  readyAll(h, ['p1', 'p2', 'p3']);
  drawEverything(h, ['p1', 'p2', 'p3']);
  assert.equal(h.s.phase, 'vote');
  const imp = impostorOf(h);
  const crew = crewIds(h);
  // One crew votes the impostor; the rest never vote. One vote is still a
  // plurality — caught — but the guess clock also runs out on them.
  h.s.action(P(crew[0]), { action: 'vote', suspect: imp });
  await until(() => h.s.phase === 'over', 2000);
  assert.equal(h.s.result.impostorWon, false);
  assert.equal(h.s.result.reason, 'caught-wrong');
});

test('timers: the caught impostor running out the guess clock loses', async () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0, guessSeconds: 0.05, noTimer: false });
  readyAll(h, ['p1', 'p2', 'p3']);
  drawEverything(h, ['p1', 'p2', 'p3']);
  const imp = impostorOf(h);
  const crew = crewIds(h);
  for (const id of crew) assert.equal(h.s.action(P(id), { action: 'vote', suspect: imp }), true);
  assert.equal(h.s.action(P(imp), { action: 'vote', suspect: crew[0] }), true);
  assert.equal(h.s.phase, 'guess');
  await until(() => h.s.phase === 'over', 2000);
  assert.equal(h.s.result.impostorWon, false);
  assert.equal(h.s.result.reason, 'caught-wrong');
});

test('leavers: a bystander keeps the round going; the drawer leaving passes the turn', () => {
  const h = makeSession(['p1', 'p2', 'p3', 'p4', 'p5'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3', 'p4', 'p5']);
  drawLine(h, h.s.view('p1').turn); // order[0] (the impostor, rng 0) draws first
  const drawer = h.s.view('p1').turn; // the next slot — not the impostor
  const bystander = ['p1', 'p2', 'p3', 'p4', 'p5'].find((id) => id !== drawer && id !== 'p2');
  remove(h, bystander);
  h.s.playerLeft(bystander);
  assert.equal(h.s.phase, 'drawing');
  assert.equal(h.s.queue.length, 8, 'the leaver\'s two future slots are gone');
  assert.equal(h.s.view('p1').turn, drawer, 'the current drawer keeps the turn');

  // The drawer leaving mid-turn hands the turn to the next slot (3 seated).
  remove(h, drawer);
  h.s.playerLeft(drawer);
  assert.equal(h.s.queue.length, 6, 'their current and future slots are gone');
  assert.notEqual(h.s.view('p1').turn, drawer);
});

test('leavers: the impostor fleeing ends the round for the crew', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  const imp = impostorOf(h);
  remove(h, imp);
  h.s.playerLeft(imp);
  assert.equal(h.s.phase, 'over');
  assert.equal(h.s.result.reason, 'fled');
  assert.equal(h.s.result.impostorWon, false);
  assert.equal(h.ended(), true);
});

test('leavers: dropping below three players aborts the round', () => {
  const h = makeSession(['p1', 'p2', 'p3'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3']);
  const crew = crewIds(h);
  remove(h, crew[0]);
  h.s.playerLeft(crew[0]);
  assert.ok(/cancelled/.test(h.aborted()), 'two players cannot play Imp-poster');
});

test('rejoin: a departed player gets their remaining turns back', () => {
  const h = makeSession(['p1', 'p2', 'p3', 'p4'], { rng: () => 0 });
  readyAll(h, ['p1', 'p2', 'p3', 'p4']);
  drawLine(h, h.s.view('p1').turn); // order[0] (the impostor, rng 0) draws first
  // The next drawer (not the impostor) leaves before drawing a line…
  const next = h.s.view('p1').turn;
  assert.notEqual(next, 'p2');
  remove(h, next);
  h.s.playerLeft(next);
  assert.equal(h.s.queue.length, 6, 'both of the leaver\'s slots are gone');
  // …and comes straight back: both their turns are re-queued.
  h.roster.push(P(next));
  h.s.playerJoined(P(next));
  assert.equal(h.s.queue.length, 8, 'their two turns are re-queued');
  // Play the rest out: 7 more turns (8 slots minus the one consumed), then
  // the vote — with the returner in it.
  for (let i = 0; i < 7; i++) drawLine(h, h.s.view('p1').turn, i + 2);
  assert.equal(h.s.phase, 'vote');
  assert.equal(h.s.gone.get(next), 2);
});

test('over the wire: lobby lists the game, a full round runs to the results', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cal');

    const lobby = await waitFor(a.messages, (m) => m.t === 'lobby');
    const metaRow = lobby.games.find((g) => g.id === 'imp-poster');
    assert.ok(metaRow, 'listed in the lobby');
    assert.equal(metaRow.category, 'drawing');

    for (const cl of [a, b, c]) send(cl, { t: 'voteGame', gameId: 'imp-poster' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'imp-poster');
    await waitForView(a, (v) => v.phase === 'settings');
    for (const cl of [a, b, c]) send(cl, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'drawing');

    const ids = [a, b, c].map((cl) => choice(cl));
    // Each client's welcome carries the roster as it was when THEY joined —
    // merge them to get every player's color.
    const everyone = new Map();
    for (const cl of [a, b, c]) {
      for (const p of rosterOf(cl)) everyone.set(p.id, p);
    }
    const colorOf = (id) => everyone.get(id).color;
    const views = [a, b, c].map((cl) => lastView(cl.messages));
    const impIdx = views.findIndex((v) => v.role === 'impostor');
    assert.ok(impIdx !== -1, 'exactly one impostor');
    // Privacy over the wire.
    assert.equal('word' in views[impIdx], false, "the impostor's view carries no word");
    const crewWord = views.find((v) => 'word' in v).word;
    for (const [i, v] of views.entries()) {
      if (i !== impIdx) assert.equal(v.word, crewWord, 'the crew all share the word');
    }

    // Six lines: everyone draws twice.
    for (let i = 0; i < 6; i++) {
      const drawerId = lastView(a.messages).turn;
      const drawer = [a, b, c][ids.indexOf(drawerId)];
      send(drawer, {
        t: 'gameAction', action: 'stroke', id: 'w' + i, color: colorOf(drawerId), size: 6,
        points: [[0.1, 0.1], [0.5, 0.5]],
      });
      send(drawer, { t: 'gameAction', action: 'endLine' });
    }
    await waitForView(a, (v) => v.phase === 'vote');

    // Everyone votes the impostor out; the impostor guesses wrong.
    for (const [i, cl] of [a, b, c].entries()) {
      const target = i === impIdx ? ids.find((_, j) => j !== impIdx) : ids[impIdx];
      send(cl, { t: 'gameAction', action: 'vote', suspect: target });
    }
    await waitForView(a, (v) => v.phase === 'guess');
    send([a, b, c][impIdx], { t: 'gameAction', action: 'guess', word: 'nope' });
    await waitFor(a.messages, (m) => m.t === 'gameOver' && m.aborted === false);
    const over = lastView(a.messages);
    assert.equal(over.phase, 'over');
    assert.equal(over.result.impostorWon, false);
    assert.equal(over.result.impostor, ids[impIdx]);
  } finally {
    await shutdown(s);
  }
});
