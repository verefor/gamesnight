import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  create as createLd, clampSettings, canRaise, meta,
} from '../client/js/host/games/liarsdice.js';
import { makeRoom, join, waitFor, waitForView, choice, send, shutdown } from './helpers.js';

// ---------- direct session tests (deterministic rng injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// rng driven by a face sequence: faces[i] is what die i shows (1–6), cycling.
function rngFromFaces(faces) {
  let i = 0;
  return () => {
    const f = faces[i++ % faces.length];
    return (f - 1) / 6 + 0.01;
  };
}

function makeSession(players, { settings, rng, revealMs } = {}) {
  let ended = false;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: () => { ended = true; },
    ...(rng ? { rng } : {}),
    ...(revealMs !== undefined ? { revealMs } : {}),
  };
  const s = createLd(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const bid = (s, id, qty, face) =>
  assert.equal(s.action(P(id), { action: 'bid', qty, face }), true, `${id} bids ${qty}x${face}`);
const challenge = (s, id) =>
  assert.equal(s.action(P(id), { action: 'challenge' }), true, `${id} challenges`);
const seatOf = (v, id) => v.players.find((p) => p.id === id);
// Poll until fn() returns truthy — real reveal timers fire late under load.
const until = async (fn, ms = 5000) => {
  const dl = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > dl) throw new Error('until: timeout');
    await wait(25);
  }
};

test('clampSettings: dice count clamped, timer clamped', () => {
  assert.deepEqual(clampSettings({ diceCount: 3 }), { diceCount: 3 });
  assert.deepEqual(clampSettings({ diceCount: 99 }), { diceCount: 5 });
  assert.deepEqual(clampSettings({ diceCount: 0 }), { diceCount: 1 });
  assert.deepEqual(clampSettings({ turnSeconds: -5 }), { turnSeconds: 0 });
  assert.deepEqual(clampSettings({ turnSeconds: 9999 }), { turnSeconds: 300 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('canRaise: quantity up, same quantity higher face', () => {
  assert.equal(canRaise(1, 2, null), true, 'opening bid is free');
  assert.equal(canRaise(0, 2, null), false);
  assert.equal(canRaise(3, 7, null), false);
  // raise quantity or the face
  assert.equal(canRaise(4, 2, { qty: 3, face: 4 }), true, 'more of anything');
  assert.equal(canRaise(3, 5, { qty: 3, face: 4 }), true, 'same qty, higher face');
  assert.equal(canRaise(3, 4, { qty: 3, face: 4 }), false, 'same bid');
  assert.equal(canRaise(2, 6, { qty: 3, face: 4 }), false, 'lower quantity');
  assert.equal(canRaise(3, 3, { qty: 3, face: 4 }), false, 'lower face');
  assert.equal(canRaise(3, 1, { qty: 2, face: 1 }), true, 'more ones');
  assert.equal(canRaise(2, 1, { qty: 2, face: 1 }), false, 'same bid');
  assert.equal(canRaise(2, 2, { qty: 2, face: 1 }), true, 'same qty, higher face');
  assert.equal(canRaise(5, 2, { qty: 2, face: 1 }), true, 'higher quantity');
});

test('liarsdice: settings phase, ready gate, roll, privacy', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: rngFromFaces([2, 5, 3, 6, 1, 4]) });
  let v = s.view('p1');
  assert.equal(v.phase, 'settings');
  assert.equal(v.game, 'liarsdice');
  assert.equal(v.players, 2);
  assert.deepEqual(v.ready, {});
  assert.equal('myDice' in v, false, 'no dice before the roll');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  ready(s, 'p2');
  v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.turn, 'p1', 'the first seat opens');
  assert.equal(v.diceTotal, 10);
  assert.equal(v.myDice.length, 5);
  assert.equal(v.bid, null);

  // privacy: own dice only — opponents are counts, and no face arrays leak
  const theirs = s.view('p2');
  assert.equal(theirs.myDice.length, 5);
  assert.deepEqual(theirs.myDice, s.view('p2').myDice, 'stable across views');
  assert.equal(JSON.stringify(theirs).includes(JSON.stringify(v.myDice)), false, 'p1 dice not in p2 view');
  assert.equal(seatOf(v, 'p2').dice, 5);
  assert.equal(Array.isArray(seatOf(v, 'p2').dice), false, 'no die faces for opponents — a count only');
  assert.ok(v.log.some((l) => l.includes('rerolled')));
});

test('liarsdice: bidding legality enforced at the table', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: rngFromFaces([3, 4, 5, 2, 6, 1]) });
  ready(s, 'p1');
  ready(s, 'p2');

  assert.equal(s.action(P('p2'), { action: 'bid', qty: 1, face: 2 }), false, 'not your turn');
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 0, face: 2 }), false);
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 1, face: 9 }), false);
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 11, face: 2 }), false, 'more dice than exist');
  bid(s, 'p1', 3, 4);

  assert.equal(s.action(P('p2'), { action: 'bid', qty: 2, face: 4 }), false, 'lower quantity');
  assert.equal(s.action(P('p2'), { action: 'bid', qty: 3, face: 3 }), false, 'same qty, lower face');
  assert.equal(s.action(P('p2'), { action: 'bid', qty: 3, face: 4 }), false, 'same bid');
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 4, face: 4 }), false, 'still not your turn');
  bid(s, 'p2', 3, 5);
  assert.deepEqual(s.view('p1').bid, { qty: 3, face: 5, by: 'p2' });
  bid(s, 'p1', 4, 5);
  assert.equal(s.view('p1').turn, 'p2');
});

test('liarsdice: ones bids raise like any other face', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: rngFromFaces([1, 3, 5, 2, 6, 4]) });
  ready(s, 'p1');
  ready(s, 'p2');
  bid(s, 'p1', 2, 1);
  bid(s, 'p2', 2, 2);
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 2, face: 1 }), false, 'face must go up');
  bid(s, 'p1', 2, 4);
});

test('liarsdice: the maximum bid admits no raise, challenging is the only move', () => {
  // Once the bid is every table die × sixes, no raise exists: the client
  // renders no bid controls here, and the host must refuse every bid the
  // on-turn player could still send while leaving the challenge open.
  const { s } = makeSession([P('p1'), P('p2')], {
    rng: rngFromFaces([2, 5, 3, 6, 1, 4]),
    settings: { turnSeconds: 0 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  bid(s, 'p1', 9, 6);
  bid(s, 'p2', 10, 6);
  assert.deepEqual(s.view('p1').bid, { qty: 10, face: 6, by: 'p2' });
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 10, face: 6 }), false, 'same bid refused');
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 10, face: 5 }), false, 'same qty, lower face refused');
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 9, face: 6 }), false, 'lower quantity refused');
  assert.equal(s.view('p1').turn, 'p1', 'the turn is unchanged — every bid was refused');
  challenge(s, 'p1');
  assert.equal(s.view('p1').phase, 'reveal', 'the challenge resolves the dead-end bid');
});

test('liarsdice: truthful bid: the challenger loses a die, loser opens next', async () => {
  // Every die shows 3, so 6 × threes is met by ten threes on the table.
  const { s } = makeSession([P('p1'), P('p2')], {
    rng: () => (3 - 1) / 6 + 0.01,
    settings: { turnSeconds: 0 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  bid(s, 'p1', 6, 3);
  challenge(s, 'p2');

  let v = s.view('p1');
  assert.equal(v.phase, 'reveal');
  assert.equal(v.turn, null);
  assert.equal(v.reveal.truthful, true, 'ten threes made the bid good');
  assert.equal(v.reveal.actual, 10);
  assert.equal(v.reveal.loser, 'p2');
  assert.equal(v.reveal.winner, 'p1');
  assert.equal(v.reveal.dice.length, 2, 'every live die is public at the reveal');
  assert.deepEqual(v.reveal.dice.find((d) => d.id === 'p1').dice, [3, 3, 3, 3, 3]);
  assert.ok(v.log.some((l) => l.includes('calls Liar')));
  assert.ok(v.log.some((l) => l.includes('P2 loses a die')));

  // Opponent views see the same reveal.
  const v2 = s.view('p2');
  assert.deepEqual(v2.reveal, v.reveal);
  assert.equal(seatOf(v2, 'p2').dice, 4, 'the count already reflects the loss');

  // The reveal resolves itself: loser opens the next round with fresh dice.
  v = await until(() => {
    const cur = s.view('p1');
    return cur.phase === 'play' && cur.turn === 'p2' ? cur : null;
  }, 5000);
  assert.equal(v.bid, null, 'the bid cleared');
  assert.equal(seatOf(v, 'p2').dice, 4);
  assert.equal(v.myDice.length, 5, 'p1 rerolled five dice');
  assert.ok(v.log.some((l) => l.includes('9 dice rerolled')));
});

test('liarsdice: bluff called: the bidder loses a die', async () => {
  // Every die a 1: 2 × sixes is a bluff.
  const { s } = makeSession([P('p1'), P('p2')], {
    rng: () => 0,
    settings: { turnSeconds: 0 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  bid(s, 'p1', 2, 6);
  challenge(s, 'p2');

  const v = s.view('p1');
  assert.equal(v.reveal.truthful, false);
  assert.equal(v.reveal.actual, 0);
  assert.equal(v.reveal.loser, 'p1');
  assert.ok(v.log.some((l) => l.includes('The bid was a bluff!')));
  await until(() => s.view('p1').phase === 'play', 5000);
  assert.equal(seatOf(s.view('p1'), 'p1').dice, 4);
});

test('liarsdice: losing your last die ends the game, last dice standing wins', async () => {
  const { s, ended } = makeSession([P('p1'), P('p2')], {
    rng: () => 0,
    settings: { diceCount: 1, turnSeconds: 0 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  assert.equal(s.view('p1').diceTotal, 2);
  bid(s, 'p1', 2, 6); // bluff (both dice are ones)
  challenge(s, 'p2');
  const v = await until(() => {
    const cur = s.view('p1');
    return cur.phase === 'over' ? cur : null;
  }, 5000);
  assert.equal(ended(), true);
  assert.deepEqual(v.winners, ['p2']);
  // The elimination is announced exactly once — activeIds() excludes zero-dice
  // players, so the old loop over activeIds() never fired the line at all.
  const outLines = s.log.filter((l) => l.includes('is out of dice.'));
  assert.equal(outLines.length, 1, 'the elimination is announced once');
  assert.match(outLines[0], /P1 is out of dice\./);
  assert.equal(v.standings.find((e) => e.id === 'p1').chips, 0);
  assert.equal(v.standings.find((e) => e.id === 'p1').place, 2);
  assert.equal(v.standings.find((e) => e.id === 'p2').chips, 1);
  assert.equal(v.standings.find((e) => e.id === 'p2').place, 1);
});

test('liarsdice: elimination is not re-announced on later reveals', async () => {
  // Three players, one die each: p1 busts in round 1; rounds 2 and 3 must not
  // repeat the announcement.
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    rng: () => 0,
    settings: { diceCount: 1, turnSeconds: 0 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  // Round 1: p1 bids 3x6 (bluff), p2 challenges, p1 busts out.
  bid(s, 'p1', 3, 6);
  challenge(s, 'p2');
  await until(() => s.view('p1').phase === 'play', 5000);
  assert.equal(s.log.filter((l) => l.includes('is out of dice.')).length, 1);
  // Round 2: p2 bids 2x6 (bluff), p3 challenges, p2 busts out -> game over.
  bid(s, 'p2', 2, 6);
  challenge(s, 'p3');
  const v = await until(() => (s.view('p1').phase === 'over' ? s.view('p1') : null), 5000);
  const outLines = s.log.filter((l) => l.includes('is out of dice.'));
  assert.equal(outLines.length, 2, 'P2 announced once, P1 never repeated');
  assert.deepEqual(v.winners, ['p3']);
});

test('liarsdice: turn timer auto-opens a bid for AFK players', async () => {
  const { s } = makeSession([P('p1'), P('p2')], {
    rng: () => 0,
    settings: { turnSeconds: 1 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  await until(() => s.view('p1').turn === 'p2', 10000);
  const v = s.view('p1');
  assert.deepEqual(v.bid, { qty: 1, face: 1, by: 'p1' }, 'rng()=0 → 1 × ones');
  assert.ok(v.log.some((l) => l.includes('P1 bids 1 × ones')));

  // The next AFK turn challenges the live bid.
  await until(() => s.view('p1').phase === 'reveal', 10000);
  assert.equal(s.view('p1').reveal.loser, 'p2', '1 × ones is met by ten ones');
});

test('liarsdice: leavers leave with their dice, the game continues', () => {
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s } = makeSession(roster, { rng: rngFromFaces([2, 4, 6, 1, 3, 5]), revealMs: 40 });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  assert.equal(s.view('p1').diceTotal, 15);

  // p3 (not on turn) leaves: their dice leave the table with them.
  roster.splice(roster.findIndex((p) => p.id === 'p3'), 1);
  s.playerLeft('p3');
  let v = s.view('p1');
  assert.equal(seatOf(v, 'p3').out, true);
  assert.equal(seatOf(v, 'p3').dice, 0);
  assert.equal(v.diceTotal, 10);
  assert.equal(v.turn, 'p1');

  // A bid over the remaining dice is refused; play continues head-to-head.
  assert.equal(s.action(P('p1'), { action: 'bid', qty: 11, face: 2 }), false);
  bid(s, 'p1', 10, 2);
  challenge(s, 'p2');
  assert.equal(s.view('p1').phase, 'reveal', 'the challenge resolves without p3');
  assert.equal(s.view('p1').reveal.dice.length, 2, 'only live dice are revealed');
});

test('liarsdice: mid-game joiners spectate', () => {
  const roster = [P('p1'), P('p2')];
  const { s } = makeSession(roster, { rng: rngFromFaces([2, 4, 6, 1, 3, 5]) });
  ready(s, 'p1');
  ready(s, 'p2');
  roster.push(P('p4'));
  s.playerJoined(P('p4'));
  const v = s.view('p4');
  assert.equal(v.phase, 'play');
  assert.deepEqual(v.myDice, [], 'spectators hold no dice');
  assert.deepEqual(v.spectators.map((x) => x.id), ['p4']);
});

test('liarsdice: reveal shows the counted dice even when the loser busts out', async () => {
  // 1 die each, every die a 1. p1 bids 1 × ones (met by both dice) and p2
  // challenges: p2 loses their LAST die. The reveal must still show p2's die
  // — the verdict was counted over it, so the panel may not drop it.
  const { s } = makeSession([P('p1'), P('p2')], {
    rng: () => 0,
    settings: { diceCount: 1, turnSeconds: 0 },
    revealMs: 40,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  bid(s, 'p1', 1, 1);
  challenge(s, 'p2');

  const v = s.view('p1');
  assert.equal(v.reveal.truthful, true);
  assert.equal(v.reveal.actual, 2);
  assert.equal(v.reveal.dice.length, 2, 'both dice are on display');
  assert.deepEqual(v.reveal.dice.find((d) => d.id === 'p2').dice, [1], "the loser's die is shown");
  assert.equal(seatOf(v, 'p2').dice, 0, 'the count still reflects the loss');

  // Mirror image: a bluff where the BIDDER busts out — their dice stay visible.
  const s2 = makeSession([P('p1'), P('p2')], {
    rng: () => 0,
    settings: { diceCount: 1, turnSeconds: 0 },
    revealMs: 40,
  }).s;
  ready(s2, 'p1');
  ready(s2, 'p2');
  bid(s2, 'p1', 1, 6);
  challenge(s2, 'p2');
  const v2 = s2.view('p1');
  assert.equal(v2.reveal.truthful, false);
  assert.equal(v2.reveal.dice.length, 2, "the busted bidder's die is shown");
  assert.deepEqual(v2.reveal.dice.find((d) => d.id === 'p1').dice, [1]);
});

// ---------- WS integration tests ----------

test('liarsdice over WS: lobby lists it, settings sync, bid & challenge resolve', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const metaEntry = lobbyA.games.find((g) => g.id === 'liarsdice');
    assert.ok(metaEntry, 'liarsdice listed in the lobby');
    assert.equal(metaEntry.name, "Liar's Dice");
    assert.equal(metaEntry.category, 'card', 'rides in the Cards & dice group');
    assert.equal(metaEntry.minPlayers, 2);

    send(a, { t: 'voteGame', gameId: 'liarsdice' });
    send(b, { t: 'voteGame', gameId: 'liarsdice' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'liarsdice');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    await waitForView(a, (v) => v.phase === 'settings');
    send(a, { t: 'gameAction', action: 'setSettings', settings: { diceCount: 1, turnSeconds: 0 } });
    await waitForView(b, (v) => v.settings.diceCount === 1);

    send(a, { t: 'gameAction', action: 'ready' });
    await waitForView(b, (v) => v.ready[choice(a)] === true);
    send(b, { t: 'gameAction', action: 'ready' });
    const play = await waitForView(a, (v) => v.phase === 'play');
    assert.equal(play.diceTotal, 2);
    assert.equal(play.myDice.length, 1, 'Ann sees her own die');
    const aId = choice(a);
    const bId = choice(b);

    // Whichever seat opens, one bid then one challenge settles a 1-die game.
    const opener = play.turn === aId ? a : b;
    const caller = play.turn === aId ? b : a;
    send(opener, { t: 'gameAction', action: 'bid', qty: 1, face: 6 });
    await waitForView(a, (v) => v.bid && v.bid.qty === 1 && v.bid.face === 6);
    send(caller, { t: 'gameAction', action: 'challenge' });
    const reveal = await waitForView(a, (v) => v.phase === 'reveal');
    assert.equal(reveal.reveal.bid.face, 6);
    assert.equal(typeof reveal.reveal.truthful, 'boolean');

    // One die each and a 1 × sixes bid: the game always ends on this reveal.
    // (Live games reveal for 5s — poll past it.)
    const over = await waitForView(a, (v) => v.phase === 'over', 10000);
    await waitForView(b, (v) => v.phase === 'over', 10000);
    assert.equal(over.winners.length, 1);
    assert.ok(over.standings.length === 2);
  } finally {
    await shutdown(s);
  }
});
