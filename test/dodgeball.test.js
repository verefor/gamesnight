import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meta, create as createDodgeball } from '../client/js/host/games/dodgeball.js';
import { makeRoom, join, waitFor, lastView, waitForView, send } from './helpers.js';

// Deterministic session for tests. rng=0 → ball spawns land on the first
// spawn spot (court center). ctx.noTimer keeps the tick interval off so tests
// drive tick() by hand.
const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

function makeSession(playerIds, rng = () => 0) {
  let ended = false;
  let aborted = null;
  const alive = new Set(playerIds); // mirrors the room: the roster shrinks on leave
  const ctx = {
    players: () => [...alive].map(P),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    noTimer: true,
    rng,
  };
  const s = createDodgeball(ctx);
  s.start();
  // Everyone readies up — the session sits in the settings phase until then.
  const readyAll = () => {
    for (const id of alive) s.action(P(id), { action: 'ready' });
  };
  s.readyAll = readyAll;
  const origLeft = s.playerLeft.bind(s);
  s.playerLeft = (id) => {
    alive.delete(id); // mirrors the real room: roster shrinks on leave
    origLeft(id);
  };
  return { s, readyAll, ended: () => ended, aborted: () => aborted };
}

// Cursor coords arrive normalized (0..1) — same shape host.js forwards.
const cur = (s, id, x, y) => s.cursor(id, x, y);
const thr = (s, id) => s.action(P(id), { action: 'throw' });
const drive = (s, n) => { for (let i = 0; i < n; i++) s.tick(); };
const goPlay = (s) => {
  s.readyAll();
  drive(s, 30);
  assert.equal(s.phase, 'play');
};

test('dodgeball: meta exposes an action-category team game for 2-12 players', () => {
  assert.equal(meta.id, 'dodgeball');
  assert.equal(meta.category, 'action');
  assert.equal(meta.minPlayers, 2);
  assert.equal(meta.maxPlayers, 12);
});

test('dodgeball: settings phase precedes the countdown; teams seat on ready', () => {
  const { s, readyAll } = makeSession(['p1', 'p2', 'p3', 'p4']);
  const v = s.view('p1');
  assert.equal(v.game, 'dodgeball');
  assert.equal(v.phase, 'settings');
  assert.deepEqual(v.settings, { friendlyFire: false }, 'friendly fire defaults off');
  assert.deepEqual(v.ready, {});
  assert.equal(v.players, 4, 'roster count for the ready counter');

  readyAll();
  assert.equal(s.phase, 'countdown');
  const v2 = s.view('p1');
  assert.deepEqual(v2.players.map((p) => [p.id, p.team]), [
    ['p1', 0], ['p2', 1], ['p3', 0], ['p4', 1],
  ]);
  assert.deepEqual(v2.players.map((p) => p.x), [1.2, 12.8, 1.2, 12.8], 'back lines');
  assert.deepEqual(v2.balls, [], 'no balls during countdown');
  assert.equal(v2.countdown > 0, true);
  assert.deepEqual(v2.you, { team: 0, out: false, carry: false, kos: 0 });
});

test('dodgeball: setSettings clamps junk, ready toggles start the countdown', () => {
  const { s, readyAll } = makeSession(['p1', 'p2']);
  // Junk is ignored field by field.
  s.action(P('p1'), { action: 'setSettings', settings: { friendlyFire: 'banana', bogus: 5 } });
  assert.deepEqual(s.settings, { friendlyFire: false });
  // The <select> sends 'on'/'off' strings; booleans work too.
  s.action(P('p1'), { action: 'setSettings', settings: { friendlyFire: 'on' } });
  assert.equal(s.settings.friendlyFire, true);
  s.action(P('p1'), { action: 'setSettings', settings: { friendlyFire: false } });
  assert.equal(s.settings.friendlyFire, false);
  // setSettings outside the settings phase is rejected.
  readyAll();
  assert.equal(s.phase, 'countdown');
  assert.equal(s.action(P('p1'), { action: 'setSettings', settings: { friendlyFire: true } }), false);
  assert.equal(s.settings.friendlyFire, false);
  // One ready isn't enough; the last one trips the gate.
  s.readyAll();
  drive(s, 30);
  assert.equal(s.phase, 'play');
});

test('dodgeball: countdown cursors move the avatar into position', () => {
  const { s } = makeSession(['p1', 'p2']);
  s.readyAll();
  drive(s, 1);
  cur(s, 'p1', 0.9, 0.5); // 12.6 court units — over the line into the East half
  drive(s, 1);
  assert.equal(s.players.get('p1').x, 6.6, 'clamped at the center line');
  assert.equal(s.players.get('p1').y, 4.5);
  assert.equal(s.players.get('p1').samples.length, 1, 'sample still recorded for aiming');
});

test('dodgeball: cursors move the avatar and clamp to the own half', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p1', 0.9, 0.5); // 12.6 court units — deep in the East half
  drive(s, 1);
  const p1 = s.players.get('p1');
  assert.equal(p1.x, 6.6, 'clamped at the center line');
  assert.equal(p1.y, 4.5);
  cur(s, 'p1', 0.0, 0.0); // over the west wall
  drive(s, 1);
  assert.equal(s.players.get('p1').x, 0.4);
  assert.equal(s.players.get('p1').y, 0.4);
  cur(s, 'p2', 0.2, 0.5); // East player reaching into the West half
  drive(s, 1);
  assert.equal(s.players.get('p2').x, 7.4);
});

test('dodgeball: first ball spawns on the center line at GO, pickup by gliding over it', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  assert.equal(s.balls.length, 1);
  assert.equal(s.balls[0].state, 'idle');
  assert.equal(s.balls[0].x, 7);
  assert.equal(s.balls[0].y, 4.5);

  cur(s, 'p1', 6.6 / 14, 0.5); // 0.4 units from the ball
  drive(s, 1);
  assert.equal(s.balls[0].state, 'carried');
  assert.equal(s.balls[0].owner, 'p1');
  const v = s.view('p1');
  assert.equal(v.players[0].carry, true);
  assert.equal(v.you.carry, true);
  assert.equal(v.balls.length, 0, 'carried balls ride the avatar, not the ball layer');
});

test('dodgeball: pickup needs proximity and an empty hand', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p1', 0.2, 0.5); // far from the center ball
  drive(s, 1);
  assert.equal(s.balls[0].state, 'idle', 'no pickup from across the court');

  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // p1 picks up
  cur(s, 'p2', 7.5 / 14, 0.5); // overlapping the (now carried) ball
  drive(s, 1);
  assert.equal(s.balls[0].owner, 'p1', 'p2 cannot steal a carried ball');
});

test('dodgeball: throwing without a ball, or outside play, is rejected', () => {
  const { s } = makeSession(['p1', 'p2']);
  assert.equal(thr(s, 'p1'), false, 'countdown throw');
  goPlay(s);
  assert.equal(thr(s, 'p1'), false, 'empty-handed throw');
});

test('dodgeball: a still cursor throws toward the enemy court', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // pickup
  assert.equal(thr(s, 'p1'), true);
  const ball = s.balls[0];
  assert.equal(ball.state, 'fly');
  assert.equal(ball.owner, 'p1');
  assert.equal(ball.team, 0);
  assert.equal(ball.vx, 1.5, 'straight at the East court center');
  assert.equal(ball.vy, 0);
  drive(s, 2);
  assert.equal(Math.abs(ball.x - 9.6) < 1e-9, true, '1.5 units per tick');
});

test('dodgeball: cursor movement aims the throw', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // pickup
  const p1 = s.players.get('p1');
  const now = Date.now();
  p1.samples = [{ x: 5, y: 4.5, t: now - 100 }, { x: 5, y: 3.5, t: now }]; // moving up
  assert.equal(thr(s, 'p1'), true);
  const ball = s.balls[0];
  assert.equal(ball.vx, 0);
  assert.equal(ball.vy, -1.5, 'thrown along the movement direction');
});

test('dodgeball: balls bounce off walls, decay and settle into grabbable idle', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p2', 7.4 / 14, 0.1); // park p2 away from the flight path (y = 0.9)
  cur(s, 'p1', 6.6 / 14, 8.6 / 9); // park p1 in the bottom corner
  drive(s, 1);
  s.balls.push({ n: 99, x: 1, y: 4.5, vx: 1.5, vy: 0, state: 'fly', owner: 'p1', team: 0, bounces: 0 });
  drive(s, 70);
  const ball = s.balls.find((b) => b.n === 99);
  assert.equal(ball.bounces >= 4, true, 'several wall bounces');
  assert.equal(ball.state, 'idle', 'slowed below the idle threshold');
  assert.equal(ball.owner, null);
  assert.equal(ball.team, null);
});

test('dodgeball: a flying ball knocks out enemies, never teammates (thrower safe during grace)', () => {
  const { s, ended } = makeSession(['p1', 'p2', 'p3', 'p4']);
  goPlay(s);
  // Spawns: p1 (1.2, 3.13) p3 (1.2, 5.87) west; p2 (12.8, 3.13) p4 (12.8, 5.87) east.
  cur(s, 'p1', 6.6 / 14, 0.5); // p1 glides to the center ball and picks it up
  drive(s, 1);
  cur(s, 'p1', 6.6 / 14, 3.133 / 9); // then slides to p2's depth
  drive(s, 1);
  const p1 = s.players.get('p1');
  const p2 = s.players.get('p2');
  const now = Date.now();
  // Aim straight at p2: samples moving from p1 toward p2's position.
  p1.samples = [
    { x: 6.0, y: 3.133, t: now - 100 }, { x: 6.6, y: 3.133, t: now },
  ];
  assert.equal(thr(s, 'p1'), true);
  assert.equal(s.balls[0].vx, 1.5, 'aimed at p2 across the line');
  drive(s, 10);
  assert.equal(p2.out, true, 'p2 is hit');
  assert.deepEqual(s.deaths, ['p2']);
  assert.equal(p1.kos, 1);
  assert.equal(s.players.get('p4').out, false, 'teammate of p2 stands clear of the path');
  assert.equal(s.players.get('p3').out, false, 'p1\'s teammate is never hit');
  assert.equal(s.balls[0].state, 'idle', 'the ball drops where the hit landed');
  assert.deepEqual(s.view('p1').events.at(-1), { n: 2, x: s.balls[0].x, y: s.balls[0].y, kind: 'ko', id: 'p1' });
  assert.equal(ended(), false, 'both teams still have players');
});

test('dodgeball: a ricochet can knock the thrower out after their grace window', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // p1 picks up the center ball
  cur(s, 'p1', 5 / 14, 0.5); // slide west, still carrying
  drive(s, 1);
  const p1 = s.players.get('p1');
  const now = Date.now();
  p1.samples = [{ x: 6.6, y: 4.5, t: now - 100 }, { x: 5, y: 4.5, t: now }]; // aiming WEST
  assert.equal(thr(s, 'p1'), true);
  const ball = s.balls[0];
  assert.equal(ball.vx, -1.5, 'thrown at the west wall');
  drive(s, 12); // west wall, bounce back east, catch up with the thrower
  assert.equal(p1.out, true, 'the ricochet knocks p1 out');
  assert.deepEqual(s.deaths, ['p1']);
  assert.equal(p1.kos, 1, 'a self-KO still counts as your KO');
  assert.deepEqual(s.view('p1').events.at(-1).id, 'p1');
  assert.equal(ended(), true, 'lone survivor wins');
  assert.deepEqual(s.view('p1').result.winners, ['p2']);
});

test('dodgeball: the thrower is immune to their own ball during the grace window', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // pickup
  const p1 = s.players.get('p1');
  const now = Date.now();
  p1.samples = [{ x: 5.6, y: 4.5, t: now - 100 }, { x: 6.6, y: 4.5, t: now }]; // aiming EAST, away
  thr(s, 'p1');
  drive(s, 3); // well within the 4-tick grace window
  assert.equal(p1.out, false, 'no self-hit during grace');
  assert.equal(ended(), false);
});

test('dodgeball: friendly fire on lets a ball knock out a teammate', () => {
  const { s, readyAll, ended } = makeSession(['p1', 'p2', 'p3', 'p4']);
  s.action(P('p1'), { action: 'setSettings', settings: { friendlyFire: 'on' } });
  assert.equal(s.settings.friendlyFire, true);
  readyAll();
  drive(s, 30);
  assert.equal(s.phase, 'play');
  // Spawns: p1 (1.2, 3.13) p3 (1.2, 5.87) west; p2 (12.8, 3.13) p4 (12.8, 5.87) east.
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // p1 picks up the center ball
  cur(s, 'p1', 6.6 / 14, 5.867 / 9); // slide to p3's depth
  drive(s, 1);
  const p1 = s.players.get('p1');
  const p3 = s.players.get('p3');
  const now = Date.now();
  p1.samples = [{ x: 7.2, y: 5.867, t: now - 100 }, { x: 6.6, y: 5.867, t: now }]; // aiming WEST at p3
  assert.equal(thr(s, 'p1'), true);
  drive(s, 10);
  assert.equal(p3.out, true, 'the teammate is knocked out');
  assert.deepEqual(s.deaths, ['p3']);
  assert.equal(p1.kos, 1, 'the thrower takes credit');
  assert.equal(s.players.get('p2').out, false, 'enemies untouched');
  assert.equal(ended(), false, 'both teams still have players');
});

test('dodgeball: friendly fire off keeps teammates safe (default)', () => {
  const { s, readyAll } = makeSession(['p1', 'p2', 'p3', 'p4']);
  readyAll();
  drive(s, 30);
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // pickup
  cur(s, 'p1', 6.6 / 14, 5.867 / 9); // slide to p3's depth — p3 is a teammate
  drive(s, 1);
  const p1 = s.players.get('p1');
  const now = Date.now();
  p1.samples = [{ x: 7.2, y: 5.867, t: now - 100 }, { x: 6.6, y: 5.867, t: now }]; // aiming WEST at p3
  thr(s, 'p1');
  drive(s, 8); // stop before the ball's return leg can ricochet into p1
  assert.equal(s.players.get('p3').out, false, 'teammate is safe');
  assert.equal(s.players.get('p2').out, false, 'ball flew west, enemies untouched');
  assert.deepEqual(s.deaths, []);
});

test('dodgeball: an out player is a spectator, cursor and throws ignored', () => {
  const { s } = makeSession(['p1', 'p2', 'p3', 'p4']);
  goPlay(s);
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // pickup
  cur(s, 'p1', 6.6 / 14, 3.133 / 9);
  drive(s, 1);
  const p1 = s.players.get('p1');
  const now = Date.now();
  p1.samples = [{ x: 6.0, y: 3.133, t: now - 100 }, { x: 6.6, y: 3.133, t: now }];
  thr(s, 'p1');
  drive(s, 10); // p2 is knocked out
  const xBefore = s.players.get('p2').x;
  cur(s, 'p2', 0.5, 0.5);
  drive(s, 1);
  assert.equal(s.players.get('p2').x, xBefore, 'out cursors move nothing');
  assert.equal(thr(s, 'p2'), false);
  assert.equal(s.view('p2').you.out, true);
});

test('dodgeball: eliminating a whole team wins the round', () => {
  const { s, ended } = makeSession(['p1', 'p2', 'p3', 'p4']);
  goPlay(s);
  const now = Date.now();
  const aimAt = (throwerId, target) => {
    const t = s.players.get(throwerId);
    const dx = target.x - t.x;
    const dy = target.y - t.y;
    t.samples = [
      { x: t.x - dx, y: t.y - dy, t: now - 100 }, { x: t.x, y: t.y, t: now },
    ];
  };
  // p1 takes the ball, slides to p2's depth and snipes them; the ball drops
  // on p2's spot, where p4 — the only player on that side — picks it up and
  // fires back at p3. p1 then finishes p4.
  cur(s, 'p1', 6.6 / 14, 0.5);
  drive(s, 1); // p1 picks up
  cur(s, 'p1', 6.6 / 14, 3.133 / 9);
  drive(s, 1);
  aimAt('p1', s.players.get('p2'));
  thr(s, 'p1');
  drive(s, 10); // p2 out, ball drops near p2's spot
  assert.equal(s.players.get('p2').out, true);
  cur(s, 'p1', 6.6 / 14, 0.1); // p1 clears the coming return fire
  drive(s, 1);
  cur(s, 'p4', 12.3 / 14, 3.133 / 9); // p4 grabs the dropped ball
  drive(s, 1);
  assert.equal(s.balls[0].owner, 'p4');
  cur(s, 'p3', 6.6 / 14, 3.133 / 9); // p3 slides into the firing line
  drive(s, 1);
  aimAt('p4', s.players.get('p3'));
  thr(s, 'p4');
  drive(s, 10);
  assert.equal(s.players.get('p3').out, true);
  cur(s, 'p1', 6.6 / 14, 3.133 / 9); // p1 re-takes position and grabs the ball
  drive(s, 1);
  assert.equal(s.balls[0].owner, 'p1', 'the settled ball is p1\'s to grab');
  aimAt('p1', s.players.get('p4'));
  thr(s, 'p1');
  drive(s, 10);
  assert.equal(s.players.get('p4').out, true);
  assert.equal(ended(), true);
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, ['p1']);
  assert.deepEqual(v.result.standings.map((e) => [e.id, e.place]), [
    ['p1', 1], ['p4', 3], ['p3', 4], ['p2', 5],
  ]);
  assert.deepEqual(v.result.standings.map((e) => e.kos), [2, 1, 0, 0]);
});

test('dodgeball: the clock ends the round, most survivors wins, tie is a draw', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  drive(s, 1500);
  assert.equal(ended(), true);
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, [], '1v1 with both survivors is a draw');
  assert.deepEqual(v.result.standings.map((e) => e.place), [1, 1]);
  assert.equal(thr(s, 'p1'), false, 'no throws after the round');
});

test('dodgeball: leaving mid-round counts as out and drops a carried ball', () => {
  const { s, ended } = makeSession(['p1', 'p2']);
  goPlay(s);
  cur(s, 'p2', 7.4 / 14, 0.5);
  drive(s, 1); // p2 picks up the center ball
  assert.equal(s.balls[0].owner, 'p2');
  s.playerLeft('p2');
  assert.equal(ended(), true, 'lone survivor wins');
  assert.equal(s.balls[0].state, 'idle', 'carried ball drops');
  assert.equal(s.balls[0].owner, null);
  const v = s.view('p1');
  assert.deepEqual(v.result.winners, ['p1']);
  assert.deepEqual(v.result.standings.map((e) => [e.id, e.place]), [['p1', 1], ['p2', 3]]);
});

test('dodgeball: mid-round joiners spectate until the next game', () => {
  const { s } = makeSession(['p1', 'p2']);
  goPlay(s);
  s.playerJoined(P('p3'));
  assert.deepEqual(s.view('p3').spectators, ['p3']);
  assert.equal(thr(s, 'p3'), false, 'spectators cannot throw');
  assert.equal(s.players.has('p3'), false, 'spectators never enter the court');
});

test('dodgeball: everyone leaving aborts the round', () => {
  const { s, ended, aborted } = makeSession(['p1']);
  s.playerLeft('p1'); // during the settings phase, before any team can win
  assert.equal(ended(), true);
  assert.match(aborted(), /everyone left/);
});

test('dodgeball: cursor messages flow from the room relay into the session', async () => {
  const s = await makeRoom();
  const a = await join(s, 'Ann');
  const b = await join(s, 'Bob');
  send(a, { t: 'voteGame', gameId: 'dodgeball' });
  send(b, { t: 'voteGame', gameId: 'dodgeball' });
  await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'dodgeball');
  const aId = a.messages.find((m) => m.t === 'welcome').you;
  await waitForView(a, (v) => v.game === 'dodgeball' && v.phase === 'settings');
  // The settings screen needs both players ready before the countdown runs.
  send(a, { t: 'gameAction', action: 'ready' });
  send(b, { t: 'gameAction', action: 'ready' });
  await waitForView(a, (v) => v.game === 'dodgeball' && v.phase === 'play', 8000);
  // Ann's pointer at normalized (0.05, 0.5) → court (0.7, 4.5), West half.
  send(a, { t: 'cursor', x: 0.05, y: 0.5 });
  await waitForView(a, (v) => {
    const ann = v.players.find((p) => p.id === aId);
    return ann && Math.abs(ann.x - 0.7) < 1e-9 && ann.y === 4.5;
  });
  // Bob's pointer reaching into the West half is clamped to the line.
  send(b, { t: 'cursor', x: 0.2, y: 0.5 });
  await waitForView(a, (v) => {
    const bob = v.players.find((p) => p.id !== aId);
    return bob && bob.x === 7.4 && bob.team === 1;
  });
  // Clean up: unanimous quit vote returns the room to the lobby.
  send(a, { t: 'voteQuit' });
  send(b, { t: 'voteQuit' });
  await waitFor(a.messages, (m) => m.t === 'lobby');
});
