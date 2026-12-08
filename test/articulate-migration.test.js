// Art-iculate host hand-off migration: resume() must re-arm the draw clock
// AND the pending hint reveals without throwing. Regression tests for the
// undefined `remaining` ReferenceError that used to kill the whole takeover.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as createArt } from '../client/js/host/games/articulate.js';
import { GameManager } from '../client/js/host/manager.js';
import { GAMES } from '../client/js/host/games/registry.js';

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Live-clock session (no ctx.noTimer): drawTime arms the real draw clock and
// the hint schedule, which is what resume() has to rebuild after migration.
function makeSession(playerIds, { drawTime = 60, hints = 3 } = {}) {
  let ended = false;
  let aborted = null;
  const roster = [...playerIds];
  const ctx = {
    players: () => roster.map(P),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    words: ['HOTDOG', 'SPACESHIP', 'BANANA', 'KITE'],
  };
  const s = createArt(ctx);
  s.start();
  s.action(P('p1'), { action: 'setSettings', settings: { drawTime, hints, rounds: 2, choices: 3 } });
  for (const id of playerIds) s.action(P(id), { action: 'ready' });
  const drawer = s.drawerId;
  s.action(P(drawer), { action: 'pickWord', word: s.choices[0] });
  return { s, ctx, roster, drawer, ended: () => ended, aborted: () => aborted };
}

// Poll until fn() returns truthy — delay-0 rearm fires on the next tick.
const until = async (fn, ms = 5000) => {
  const dl = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > dl) throw new Error('until: timeout');
    await wait(25);
  }
};

const cleanup = (s) => { s.clearHints(); s.timer.clear(); };

test('migration: mid-drawing hand-off with hints pending re-arms clock + hint schedule', () => {
  const { s, ctx } = makeSession(['p1', 'p2', 'p3']);
  assert.equal(s.phase, 'drawing');
  // One hint already revealed before the host left.
  s.revealHint();
  assert.equal(s.maskedRevealed.length, 1);

  const snap = s.snapshot();
  const s2 = createArt({ ...ctx, restore: { v: 1, game: 'articulate', state: snap, quitVotes: [] } });
  assert.equal(s2.phase, 'drawing');
  assert.doesNotThrow(() => s2.resume(), 'resume() must not throw');
  assert.ok(s2.timer.deadline > 0, 'draw clock re-armed');
  // 3 hints configured, 1 revealed → 2 pending reveals re-scheduled.
  assert.equal(s2.hintTimers.length, 2);
  cleanup(s); cleanup(s2);
});

test('migration: hints exhausted path - zero hint timers, clock still re-arms', () => {
  const { s, ctx } = makeSession(['p1', 'p2', 'p3']);
  while (s.maskedRevealed.length < 3) s.revealHint();
  assert.equal(s.maskedRevealed.length, 3);

  const snap = s.snapshot();
  const s2 = createArt({ ...ctx, restore: { v: 1, game: 'articulate', state: snap, quitVotes: [] } });
  assert.doesNotThrow(() => s2.resume());
  assert.ok(s2.timer.deadline > 0, 'draw clock re-armed');
  assert.equal(s2.hintTimers.length, 0, 'no pending hints to schedule');
  cleanup(s); cleanup(s2);
});

test('migration: hints setting 0 - no window, no throw, clock re-arms', () => {
  const { s, ctx } = makeSession(['p1', 'p2', 'p3'], { hints: 0 });
  assert.equal(s.maskedRevealed.length, 0);
  const snap = s.snapshot();
  const s2 = createArt({ ...ctx, restore: { v: 1, game: 'articulate', state: snap, quitVotes: [] } });
  assert.doesNotThrow(() => s2.resume());
  assert.ok(s2.timer.deadline > 0);
  assert.equal(s2.hintTimers.length, 0);
  cleanup(s); cleanup(s2);
});

test('migration: expired draw deadline still resolves the turn (no stall, no throw)', async () => {
  const { s, ctx } = makeSession(['p1', 'p2', 'p3']);
  s.revealHint();
  // The clock ran out while the host was gone.
  s.timer.deadline = Date.now() - 1000;
  const snap = s.snapshot();
  const s2 = createArt({ ...ctx, restore: { v: 1, game: 'articulate', state: snap, quitVotes: [] } });
  assert.doesNotThrow(() => s2.resume());
  // Delay-0 fire: the drawing phase resolves into the intermission.
  await until(() => (s2.phase === 'turnEnd' ? true : null));
  cleanup(s); cleanup(s2);
});

test('manager: a throwing session.resume() degrades the migration instead of killing the room', () => {
  const sent = [];
  const players = new Map([
    ['p1', { id: 'p1', send: (m) => sent.push({ to: 'p1', m }) }],
    ['p2', { id: 'p2', send: (m) => sent.push({ to: 'p2', m }) }],
  ]);
  const room = {
    count: 2,
    players,
    broadcast: (m) => { for (const p of players.values()) p.send(m); },
  };
  const gm = new GameManager({ room });
  // Stub session whose resume() throws — a stand-in for any future game bug.
  const stub = {
    resume() { throw new Error('boom'); },
    view: () => ({ game: 'stubgame' }),
    action: () => false,
    snapshot: () => null,
  };
  GAMES.set('stubgame', {
    meta: { id: 'stubgame', name: 'Stub', category: 'action', minPlayers: 2, maxPlayers: 12 },
    create: () => stub,
  });
  try {
    assert.doesNotThrow(() => gm.start('stubgame', { v: 1, game: 'stubgame', state: {}, quitVotes: [] }));
  } finally {
    GAMES.delete('stubgame');
  }
  assert.equal(gm.phase, 'game', 'the takeover survived the throwing resume()');
  assert.equal(gm.session, stub);
  // Views still deliver (the adopter's sendViews() after games.start()).
  gm.sendViews();
  assert.ok(sent.some(({ to, m }) => to === 'p1' && m.t === 'game'), 'p1 got their view');
  assert.ok(sent.some(({ to, m }) => to === 'p2' && m.t === 'game'), 'p2 got their view');
  gm.cancelCheckpoint();
});
