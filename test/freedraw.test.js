import { test } from 'node:test';
import assert from 'node:assert/strict';
import { meta, create as createFreeDraw } from '../client/js/host/games/freedraw.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

const P = (id) => ({ id, name: id.toUpperCase(), color: '#fff' });

function makeSession(playerIds) {
  let ended = false;
  let aborted = null;
  const events = []; // every gameEvent payload, in order
  const roster = [...playerIds]; // live roster, like the room's player map
  const ctx = {
    players: () => roster.map(P),
    sendTo: () => {},
    broadcast: (msg) => { if (msg.t === 'gameEvent') events.push(msg.ev); },
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
  };
  const s = createFreeDraw(ctx);
  s.start();
  return {
    s,
    events,
    ended: () => ended,
    aborted: () => aborted,
    removePlayer: (id) => roster.splice(roster.indexOf(id), 1),
  };
}

// stroke(h, 'p1', 'p1-a', ...) sends a stroke action as p1 with stroke id 'p1-a'.
const stroke = (h, pid, sid, pts, extra = {}) =>
  h.s.action(P(pid), { action: 'stroke', id: sid, points: pts, ...extra });
const line = (n, off = 0) => Array.from({ length: n }, (_, i) => [i / 100 + off, 0.5]);
const lastEvent = (h) => h.events[h.events.length - 1];
const fill = (h, pid, sid, pt, color = '#e63946') =>
  h.s.action(P(pid), { action: 'fill', id: sid, pt, color });

test('freedraw: meta exposes a drawing game that works solo', () => {
  assert.equal(meta.id, 'freedraw');
  assert.equal(meta.category, 'drawing');
  assert.equal(meta.minPlayers, 1);
  assert.equal(meta.maxPlayers, 12);
});

test('freedraw: view shape - live phase, shared strokes, clear-vote tally', () => {
  const h = makeSession(['p1', 'p2']);
  const v = h.s.view('p1');
  assert.equal(v.game, 'freedraw');
  assert.equal(v.phase, 'live');
  assert.deepEqual(v.strokes, []);
  assert.equal(v.playerCount, 2);
  assert.deepEqual(v.clearVotes, {});
  // The shared canvas is live for the whole table — everyone holds the turn.
  assert.deepEqual(v.turn, ['p1', 'p2']);
  assert.equal(v.master, null);
});

test('freedraw: a stroke is stored, broadcast with its owner and shared via views', () => {
  const h = makeSession(['p1', 'p2']);
  assert.equal(stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946', size: 10 }), false,
    'action returns false - views are pushed incrementally, not resent');
  const ev = lastEvent(h);
  assert.equal(ev.type, 'stroke');
  assert.equal(ev.stroke.pid, 'p1');
  assert.equal(ev.stroke.color, '#e63946');
  assert.equal(ev.stroke.size, 10);
  assert.deepEqual(ev.stroke.pts, line(2));
  assert.deepEqual(h.s.view('p2').strokes, [ev.stroke], 'everyone sees the same canvas');
});

test('freedraw: more points append to the same stroke; another player cannot', () => {
  const h = makeSession(['p1', 'p2']);
  stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' });
  stroke(h, 'p1', 'p1-a', line(2, 0.5)); // same id: append (no color needed)
  assert.equal(h.s.view('p1').strokes[0].pts.length, 4, 'appended to the open stroke');
  assert.equal(lastEvent(h).type, 'points');

  const before = h.events.length;
  stroke(h, 'p2', 'p1-a', line(2));
  assert.equal(h.events.length, before, "someone else's stroke id is rejected");
  assert.equal(h.s.view('p1').strokes[0].pts.length, 4);
});

test('freedraw: malformed strokes are dropped', () => {
  const h = makeSession(['p1']);
  const before = h.events.length;
  stroke(h, 'p1', 'p1-a', 'nope');                             // not an array
  stroke(h, 'p1', 'p1-a', [[0.1]]);                            // wrong arity
  stroke(h, 'p1', 'p1-a', [[0.1, 'x']]);                       // non-numeric
  stroke(h, 'p1', 'p1-a', [[NaN, 0.5]]);                       // NaN
  stroke(h, 'p1', 'p1-a', []);                                 // empty
  stroke(h, 'p1', 'p1-a', line(33));                           // over the batch cap (32)
  stroke(h, 'p1', 'p1-a', line(2), { color: 'javascript:alert(1)' }); // bad color
  stroke(h, 'p1', 'p1-a', line(2));                            // draw without a color
  stroke(h, 'p1', 'bad id!', line(2), { color: '#e63946' });   // bad id charset
  stroke(h, 'p1', 'x'.repeat(41), line(2), { color: '#e63946' }); // id too long
  assert.equal(h.events.length, before, 'nothing got through');
  assert.deepEqual(h.s.view('p1').strokes, []);
});

test('freedraw: coordinates are clamped to the canvas and quantized', () => {
  const h = makeSession(['p1']);
  stroke(h, 'p1', 'p1-a', [[-5, 1.23456]], { color: '#e63946' });
  assert.deepEqual(h.s.view('p1').strokes[0].pts, [[0, 1]], 'clamped, rounded to 3 decimals');
});

test('freedraw: an erase stroke carries no color and appends like any other', () => {
  const h = makeSession(['p1']);
  stroke(h, 'p1', 'p1-a', line(2), { mode: 'erase', size: 24 });
  stroke(h, 'p1', 'p1-a', line(2, 0.5), { mode: 'erase' });
  const s = h.s.view('p1').strokes[0];
  assert.equal(s.mode, 'erase');
  assert.equal(s.color, null);
  assert.equal(s.pts.length, 4);
  // An append cannot flip an existing stroke's mode.
  const before = h.events.length;
  stroke(h, 'p1', 'p1-a', line(2, 0.7), { mode: 'draw', color: '#e63946' });
  assert.equal(h.events.length, before, 'mode flip on append is rejected');
  assert.equal(h.s.view('p1').strokes[0].mode, 'erase');
});

test('freedraw: a stroke is capped at 600 points', () => {
  const h = makeSession(['p1']);
  stroke(h, 'p1', 'p1-a', line(32), { color: '#e63946' });
  for (let i = 0; i < 20; i++) { // +640 more points, only 568 fit
    stroke(h, 'p1', 'p1-a', line(32));
  }
  const s = h.s.view('p1').strokes[0];
  assert.equal(s.pts.length, 600);
  const v = s.pts.at(-1);
  assert.ok(v[0] <= 1 && v[1] <= 1, 'points stay on the canvas');
});

test('freedraw: undo ghosts your own last stroke - it stays in the replay', () => {
  const h = makeSession(['p1', 'p2']);
  stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' });
  stroke(h, 'p2', 'p2-a', line(2, 0.2), { color: '#118ab2' });
  stroke(h, 'p1', 'p1-b', line(2, 0.4), { color: '#ffd166' });

  h.s.action(P('p1'), { action: 'undo' });
  const ev = lastEvent(h);
  assert.equal(ev.type, 'undo');
  assert.equal(ev.id, 'p1-b');
  assert.equal(ev.seq, 1, 'ghost stamp for fill replay');
  const strokes = h.s.view('p1').strokes;
  assert.deepEqual(strokes.map((s) => s.id), ['p1-a', 'p2-a', 'p1-b'],
    'ghosts stay in the stroke list, invisible but replayable');
  assert.equal(strokes[2].ghost, true);
  assert.equal(strokes[2].undoneSeq, 1);

  h.s.action(P('p2'), { action: 'undo' }); // ghosts p2-a at seq 2
  assert.equal(lastEvent(h).id, 'p2-a');
  assert.equal(lastEvent(h).seq, 2);
  const before = h.events.length;
  h.s.action(P('p2'), { action: 'undo' }); // nothing visible of theirs left
  h.s.action(P('p1'), { action: 'undo' }); // ghosts p1-a, still not a no-op
  assert.equal(h.events.length, before + 1, 'ghosted strokes are skipped by undo');
});

test('freedraw: clear is a vote - it only fires when every player has voted', () => {
  const h = makeSession(['p1', 'p2']);
  stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' });

  h.s.action(P('p1'), { action: 'clear' });
  assert.equal(lastEvent(h).type, 'clearVotes');
  assert.deepEqual(lastEvent(h).votes, { p1: true });
  assert.equal(h.s.view('p1').strokes.length, 1, 'one vote does not clear');
  assert.deepEqual(h.s.view('p1').clearVotes, { p1: true });

  h.s.action(P('p1'), { action: 'clear' }); // click again: vote retracts
  assert.deepEqual(lastEvent(h).votes, {});
  assert.deepEqual(h.s.view('p1').clearVotes, {});

  h.s.action(P('p1'), { action: 'clear' });
  h.s.action(P('p2'), { action: 'clear' }); // unanimous
  const tail = h.events.slice(-3).map((e) => e.type);
  assert.deepEqual(tail, ['clearVotes', 'clear', 'clearVotes'],
    'final tally, then the wipe, then the reset tally');
  assert.deepEqual(h.s.view('p1').strokes, [], 'canvas wiped for everyone');
  assert.deepEqual(h.s.view('p1').clearVotes, {}, 'votes reset after clearing');
});

test('freedraw: a leaver\'s clear vote is dropped; the rest may then all have voted', () => {
  const h = makeSession(['p1', 'p2']);
  stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' });
  h.s.action(P('p1'), { action: 'clear' }); // 1/2
  h.removePlayer('p2');                     // room roster shrinks first...
  h.s.playerLeft('p2');                     // ...then the session is told: 1 left, 1 vote -> clears
  const tail = h.events.slice(-3).map((e) => e.type);
  assert.deepEqual(tail, ['clearVotes', 'clear', 'clearVotes']);
  assert.deepEqual(h.s.view('p1').strokes, []);
  assert.deepEqual(h.s.view('p1').clearVotes, {});

  // And a leaver's vote never lingers as a stale pip:
  const h2 = makeSession(['p1', 'p2']);
  h2.s.action(P('p2'), { action: 'clear' }); // p2 voted
  h2.removePlayer('p2');
  h2.s.playerLeft('p2');                     // 1 player, 0 votes -> no clear
  assert.deepEqual(lastEvent(h2).votes, {}, 'leaver\'s vote dropped, tally re-broadcast');
  assert.deepEqual(h2.s.view('p1').strokes, []);
  assert.deepEqual(h2.s.view('p1').clearVotes, {});
});

test('freedraw: the canvas rolls - oldest strokes ghost out once the point cap is hit', () => {
  const h = makeSession(['p1']);
  for (let i = 0; i < 160; i++) { // 160 x 32 = 5120 points > 5000 cap
    stroke(h, 'p1', `p1-${i}`, line(32), { color: '#e63946' });
  }
  const drops = h.events.filter((e) => e.type === 'drop');
  assert.ok(drops.length > 0, 'a drop event announces the ghosted strokes');
  assert.equal(typeof drops[0].seq, 'number', 'drops carry the ghost stamp');
  const strokes = h.s.view('p1').strokes;
  const visible = strokes.filter((s) => !s.ghost);
  const total = visible.reduce((n, s) => n + s.pts.length, 0);
  assert.ok(total <= 5000, `canvas bounded (got ${total})`);
  assert.ok(strokes.some((s) => s.ghost), 'trimmed walls stay as ghosts for fill replay');
  assert.ok(!drops.at(-1).ids.includes(visible.at(-1).id), 'the newest stroke survives');
  // A point batch for a ghosted stroke is rejected, not resurrected.
  const before = h.events.length;
  stroke(h, 'p1', drops[0].ids[0], line(2), { color: '#e63946' });
  assert.equal(h.events.length, before, 'ghost strokes are closed for appends');
});

test('freedraw: a fill is stored as a seed marker and broadcast like a stroke', () => {
  const h = makeSession(['p1', 'p2']);
  assert.equal(fill(h, 'p1', 'p1-f', [0.5, 0.5], '#118ab2'), false);
  const ev = lastEvent(h);
  assert.equal(ev.type, 'stroke', 'fills ride the normal stroke broadcast');
  assert.equal(ev.stroke.fill, true);
  assert.equal(ev.stroke.pid, 'p1');
  assert.equal(ev.stroke.color, '#118ab2');
  assert.deepEqual(ev.stroke.pts, [[0.5, 0.5]], 'a fill stores just its seed point');
  assert.deepEqual(h.s.view('p2').strokes, [ev.stroke], 'joiners and views see fills too');
});

test('freedraw: malformed fills are dropped, and a fill id is one-shot', () => {
  const h = makeSession(['p1']);
  const before = h.events.length;
  fill(h, 'p1', 'p1-f', 'nope');              // not a point
  fill(h, 'p1', 'p1-f', [[0.1, 0.2]]);        // nested point array
  fill(h, 'p1', 'p1-f', [0.1, 'x']);          // non-numeric
  fill(h, 'p1', 'p1-f', [NaN, 0.5]);          // NaN
  fill(h, 'p1', 'p1-f', [0.5]);               // wrong arity
  fill(h, 'p1', 'p1-f', [0.5, 0.5], 'red');   // bad color
  fill(h, 'p1', 'p1-f', [0.5, 0.5], null);    // missing color
  fill(h, 'p1', 'bad id!', [0.5, 0.5]);       // bad id charset
  assert.equal(h.events.length, before, 'nothing got through');
  assert.deepEqual(h.s.view('p1').strokes, []);

  fill(h, 'p1', 'p1-f', [-5, 2.3456], '#118ab2');
  assert.deepEqual(h.s.view('p1').strokes[0].pts, [[0, 1]], 'seed is clamped + quantized');
  const after = h.events.length;
  fill(h, 'p1', 'p1-f', [0.2, 0.2]);          // same id: no append, no replace
  stroke(h, 'p1', 'p1-f', line(2), { color: '#e63946' }); // no stroke append either
  assert.equal(h.events.length, after, 'a fill id cannot be extended');
  assert.equal(h.s.view('p1').strokes[0].pts.length, 1);
});

test('freedraw: undo removes a fill entirely; walls it drew against become ghosts', () => {
  const h = makeSession(['p1']);
  stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' });
  fill(h, 'p1', 'p1-f', [0.5, 0.5], '#118ab2');
  assert.equal(h.s.view('p1').strokes[1].undoneSeq, 0, 'fills stamp the undo counter at birth');

  h.s.action(P('p1'), { action: 'undo' }); // newest own stroke = the fill
  const ev = lastEvent(h);
  assert.equal(ev.type, 'undo');
  assert.equal(ev.id, 'p1-f');
  assert.equal(ev.seq, undefined, 'fill undo carries no ghost stamp');
  assert.deepEqual(h.s.view('p1').strokes.map((s) => s.id), ['p1-a']);

  h.s.action(P('p1'), { action: 'undo' }); // the wall ghosts
  assert.equal(lastEvent(h).seq, 1);
  assert.equal(h.s.view('p1').strokes[0].ghost, true,
    'the wall stays as a ghost so the fill keeps its frozen shape on replay');

  fill(h, 'p1', 'p1-g', [0.2, 0.2], '#e63946');
  assert.equal(h.s.view('p1').strokes.at(-1).undoneSeq, 1,
    'fills seeded after the undo stamp a later counter - the ghost does not bound them');
});

test('freedraw: resync asks the manager for fresh views', () => {
  const h = makeSession(['p1']);
  assert.equal(h.s.action(P('p1'), { action: 'resync' }), true);
  assert.equal(stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' }), false);
  assert.equal(h.s.action(P('p1'), { action: 'nope' }), false);
});

test('freedraw: art survives players leaving, and the round never self-ends', () => {
  const h = makeSession(['p1', 'p2']);
  stroke(h, 'p1', 'p1-a', line(2), { color: '#e63946' });
  h.removePlayer('p1');
  h.s.playerLeft('p1');
  assert.deepEqual(h.s.view('p2').strokes.length, 1, "the leaver's art stays");
  assert.equal(h.ended(), false, 'free draw has no natural end - quit vote handles it');
  h.s.playerJoined(P('p3'));
  assert.deepEqual(h.s.view('p3').strokes.length, 1, 'joiners inherit the canvas');
});
