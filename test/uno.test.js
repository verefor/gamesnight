import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  create as createUno, clampSettings, buildUnoDeck, cardName, isPlayable,
} from '../client/js/host/games/uno.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

// ---------- direct session tests (deterministic deck injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// `deck` is the draw pile: dealt as-is — one card per player per pass
// (p1[0], p2[0], p1[1], p2[1], …), then the first discard flip.
function makeSession(players, { deck, settings, rng, unoWindowMs } = {}) {
  let ended = false;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: () => { ended = true; },
    ...(deck ? { deck } : {}),
    ...(rng ? { rng } : {}),
    ...(unoWindowMs !== undefined ? { unoWindowMs } : {}),
  };
  const s = createUno(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const play = (s, id, card, color) =>
  assert.equal(s.action(P(id), { action: 'play', card, color }), true, `${id} plays ${card}`);
const draw = (s, id) => assert.equal(s.action(P(id), { action: 'draw' }), true, `${id} draws`);
const pass = (s, id) => assert.equal(s.action(P(id), { action: 'pass' }), true, `${id} passes`);
const seatOf = (v, id) => v.players.find((p) => p.id === id);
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

// Build a draw pile: `hands` dealt one per pass, then `flip`, then filler.
// With `fill` (default) the pile is padded to the full 108-card deck,
// removing exactly the occurrences already used.
function dealDeck(hands, flip, rest = [], fill = true) {
  const dealt = [];
  for (let i = 0; i < hands[0].length; i++) {
    for (const h of hands) dealt.push(h[i]);
  }
  if (!fill) return [...dealt, flip, ...rest];
  const usedCount = new Map();
  for (const c of [...dealt, flip, ...rest]) usedCount.set(c, (usedCount.get(c) || 0) + 1);
  const filler = [];
  for (const c of buildUnoDeck()) {
    const left = usedCount.get(c) || 0;
    if (left > 0) usedCount.set(c, left - 1);
    else filler.push(c);
  }
  return [...dealt, flip, ...rest, ...filler];
}

test('clampSettings: draw rule restricted, uno call boolean, timer clamped', () => {
  assert.deepEqual(clampSettings({ drawRule: 'until' }), { drawRule: 'until' });
  assert.deepEqual(clampSettings({ drawRule: 'weird' }), { drawRule: 'one' });
  assert.deepEqual(clampSettings({ unoCall: 'yes' }), { unoCall: true });
  assert.deepEqual(clampSettings({ unoCall: 0 }), { unoCall: false });
  assert.deepEqual(clampSettings({ turnSeconds: -5 }), { turnSeconds: 0 });
  assert.deepEqual(clampSettings({ turnSeconds: 9999 }), { turnSeconds: 300 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
});

test('deck & card helpers: 108 cards, correct counts, names, playability', () => {
  const deck = buildUnoDeck();
  assert.equal(deck.length, 108);
  const counts = new Map();
  for (const c of deck) counts.set(c, (counts.get(c) || 0) + 1);
  for (const col of ['R', 'Y', 'G', 'B']) {
    assert.equal(counts.get(col + '0'), 1, `one zero per color (${col})`);
    for (const f of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'S', 'R', 'D']) {
      assert.equal(counts.get(col + f), 2, `two of ${col}${f}`);
    }
  }
  assert.equal(counts.get('W'), 4);
  assert.equal(counts.get('WF'), 4);

  assert.equal(cardName('R7'), 'Red 7');
  assert.equal(cardName('YS'), 'Yellow Skip');
  assert.equal(cardName('GD'), 'Green Draw Two');
  assert.equal(cardName('W'), 'Wild');
  assert.equal(cardName('WF'), 'Wild Draw Four');

  // match by color, by symbol, wilds always
  assert.equal(isPlayable('B3', 'B', 'B9'), true);
  assert.equal(isPlayable('B3', 'G', 'B9'), false);
  assert.equal(isPlayable('B3', 'G', 'G3'), true, 'symbol match');
  assert.equal(isPlayable('W', 'G', 'G3'), true);
  assert.equal(isPlayable('WF', null, 'G3'), true);
  assert.equal(isPlayable('R5', null, 'G3'), false, 'no color in force yet');
});

test('uno: settings phase, ready gate, deal, privacy, pile counts', () => {
  const p1 = ['R3', 'R5', 'R7', 'G2', 'B9', 'Y1', 'W'];
  const p2 = ['R4', 'Y2', 'G7', 'GD', 'YR', 'B0', 'WF'];
  const { s } = makeSession([P('p1'), P('p2')], { deck: dealDeck([p1, p2], 'G5') });
  let v = s.view('p1');
  assert.equal(v.phase, 'settings');
  assert.equal(v.game, 'uno');
  assert.equal(v.players, 2);
  assert.deepEqual(v.ready, {});
  assert.equal('hand' in v, false, 'no table state before the deal');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  ready(s, 'p2');
  v = s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.turn, 'p1');
  assert.equal(v.top, 'G5');
  assert.equal(v.activeColor, 'G');
  assert.equal(v.drawPile, 93, '108 - 14 dealt - 1 flip');
  assert.equal(v.direction, 1);
  assert.deepEqual(v.hand, ['R3', 'R5', 'R7', 'Y1', 'G2', 'B9', 'W'], 'hand is sorted for display');
  assert.equal(seatOf(v, 'p1').cards, 7);
  assert.equal(seatOf(v, 'p2').cards, 7);

  // privacy: opponent hands are counts only — the payload carries no codes
  const theirs = s.view('p2');
  assert.deepEqual(theirs.hand, ['R4', 'Y2', 'YR', 'G7', 'GD', 'B0', 'WF']);
  assert.equal(JSON.stringify(seatOf(theirs, 'p1')).includes('"R3"'), false, 'no card codes for opponents');
  assert.equal('deck' in v, false, 'the draw pile never reaches the client');
  assert.ok(v.log.some((l) => l.includes('goes first')));
});

test('uno: matching rules: color, symbol, wilds need a color choice', () => {
  const p1 = ['R3', 'R5', 'R7', 'G2', 'B9', 'Y1', 'W'];
  const p2 = ['R4', 'Y2', 'G7', 'GD', 'YR', 'B0', 'Y9'];
  const { s } = makeSession([P('p1'), P('p2')], { deck: dealDeck([p1, p2], 'G5') });
  ready(s, 'p1');
  ready(s, 'p2');

  // illegal plays are rejected
  assert.equal(s.action(P('p1'), { action: 'play', card: 'R3' }), false, 'wrong color, no symbol match');
  assert.equal(s.action(P('p1'), { action: 'play', card: 'ZZ' }), false, 'not in hand');
  assert.equal(s.action(P('p2'), { action: 'play', card: 'G7' }), false, 'not your turn');
  assert.equal(s.action(P('p1'), { action: 'play', card: 'W' }), false, 'wild without a color');
  assert.equal(s.action(P('p1'), { action: 'play', card: 'W', color: 'X' }), false, 'not a color');

  play(s, 'p1', 'G2'); // color match — turn passes
  let v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.equal(v.top, 'G2');
  assert.equal(v.activeColor, 'G');
  assert.ok(v.log.some((l) => l.includes('plays Green 2')));

  // symbol match across colors
  play(s, 'p2', 'Y2');
  v = s.view('p1');
  assert.equal(v.turn, 'p1');
  assert.equal(v.top, 'Y2');
  assert.equal(v.activeColor, 'Y');

  // wild sets the color
  play(s, 'p1', 'W', 'B');
  v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.equal(v.top, 'W');
  assert.equal(v.activeColor, 'B');
  assert.ok(v.log.some((l) => l.includes('plays Wild — Blue')));
  assert.equal(s.action(P('p2'), { action: 'play', card: 'G7' }), false, 'Green is dead: Blue is in force');
  play(s, 'p2', 'B0');
  assert.equal(s.view('p1').activeColor, 'B');
});

test('uno: skip, draw two and wild four move the turn and force draws', () => {
  const p1 = ['GS', 'WF', 'R3', 'R5', 'R7', 'G2', 'B9'];
  const p2 = ['R4', 'B7', 'BS', 'YR', 'B0', 'WF', 'Y9'];
  const p3 = ['B2', 'B4', 'B6', 'B8', 'RR', 'RD', 'GD'];
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], {
    deck: dealDeck([p1, p2, p3], 'G5'),
    settings: { unoCall: false },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  ready(s, 'p3');
  assert.equal(s.view('p1').turn, 'p1');
  assert.equal(s.view('p1').drawPile, 86, '108 - 21 dealt - 1 flip');

  // Skip: p2 loses their turn
  play(s, 'p1', 'GS');
  let v = s.view('p1');
  assert.equal(v.turn, 'p3', 'p2 is skipped');
  assert.ok(v.log.some((l) => l.includes('P2 is skipped')));

  // Draw Two: p1 draws 2 and is skipped → p2
  play(s, 'p3', 'GD');
  v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.equal(seatOf(v, 'p1').cards, 8, 'p1 played one, drew two');
  assert.equal(v.drawPile, 84, 'the deck paid the +2');
  assert.ok(v.log.some((l) => l.includes('P1 draws 2 and is skipped')));

  // Wild Draw Four with a color: p3 draws 4 and is skipped
  play(s, 'p2', 'WF', 'B');
  v = s.view('p1');
  assert.equal(v.turn, 'p1');
  assert.equal(v.activeColor, 'B');
  assert.equal(seatOf(v, 'p3').cards, 10, 'p3 played one, drew four');
  assert.ok(v.log.some((l) => l.includes('P3 draws 4 and is skipped')));
});

test('uno: reverse flips direction; in a duel it acts as a skip', () => {
  const p1 = ['GR', 'R3', 'R5', 'R7', 'G2', 'B9', 'Y1'];
  const p2 = ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9'];
  const p3 = ['B2', 'B4', 'B6', 'B8', 'RR', 'RD', 'GS'];
  const three = makeSession([P('p1'), P('p2'), P('p3')], {
    deck: dealDeck([p1, p2, p3], 'G5'),
    settings: { unoCall: false },
  });
  for (const id of ['p1', 'p2', 'p3']) ready(three.s, id);
  assert.equal(three.s.view('p1').direction, 1);
  play(three.s, 'p1', 'GR');
  let v = three.s.view('p1');
  assert.equal(v.direction, -1, 'direction flipped');
  assert.equal(v.turn, 'p3', 'counter-clockwise: the previous seat plays');
  assert.ok(v.log.some((l) => l.includes('play changes direction')));
  // stepping backwards: p3 skips p2, p1 is up again
  play(three.s, 'p3', 'GS');
  v = three.s.view('p1');
  assert.equal(v.turn, 'p1', 'the skip stepped backwards: p2 skipped, p1 again');

  // two players: reverse = skip
  const two = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([p1, p2], 'G5'),
    settings: { unoCall: false },
  });
  ready(two.s, 'p1');
  ready(two.s, 'p2');
  play(two.s, 'p1', 'GR');
  const v2 = two.s.view('p1');
  assert.equal(v2.direction, -1);
  assert.equal(v2.turn, 'p1', 'in a duel the reverse skips the opponent: go again');
  assert.ok(v2.log.some((l) => l.includes('acts as a Skip')));
});

test('uno: draw-one rule: after drawing only the drawn card may be played', () => {
  // p1 holds G7 (playable on G5) plus junk; the deck's next card is B3.
  const p1 = ['G7', 'R3', 'R5', 'R7', 'R9', 'Y1', 'Y5'];
  const p2 = ['R4', 'BS', 'GD', 'YR', 'B0', 'Y9', 'Y2'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([p1, p2], 'G5', ['B3', 'G9']),
  });
  ready(s, 'p1');
  ready(s, 'p2');

  draw(s, 'p1');
  let v = s.view('p1');
  assert.equal(v.turn, 'p1', 'drawing does not end the turn');
  assert.equal(v.drawn, 'B3', 'the drawn card is only in the drawer\u2019s view');
  assert.equal(seatOf(v, 'p1').cards, 8);
  assert.equal(s.view('p2').drawn, null, 'opponents do not see the drawn card');
  assert.equal(s.action(P('p1'), { action: 'play', card: 'G7' }), false, 'a playable hand card is locked once you drew');
  assert.equal(s.action(P('p1'), { action: 'play', card: 'B3' }), false, 'B3 does not land on G5');

  pass(s, 'p1');
  v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.equal(v.drawn, null);
  assert.equal(seatOf(v, 'p1').cards, 8, 'the kept card stays in hand');

  // p2 draws G9 (playable) and plays it right away
  draw(s, 'p2');
  v = s.view('p2');
  assert.equal(v.drawn, 'G9');
  play(s, 'p2', 'G9');
  v = s.view('p2');
  assert.equal(v.turn, 'p1', 'playing the drawn card ends the turn');
  assert.equal(v.top, 'G9');
});

test('uno: draw-until-playable rule draws until something lands', () => {
  const p1 = ['R3', 'R5', 'R7', 'R9', 'B9', 'Y1', 'Y6'];
  const p2 = ['R4', 'BS', 'GD', 'YR', 'B0', 'Y9', 'Y2'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([p1, p2], 'G5', ['B3', 'B7', 'G9']),
    settings: { drawRule: 'until' },
  });
  ready(s, 'p1');
  ready(s, 'p2');
  draw(s, 'p1');
  const v = s.view('p1');
  assert.equal(v.drawn, 'G9', 'drew B3, B7, then the playable G9');
  assert.equal(seatOf(v, 'p1').cards, 10, 'all three drawn cards stay in hand');
  assert.ok(v.log.some((l) => l.includes('draws 3 cards')));
  assert.equal(v.drawPile, 90, '93 - 3 drawn');
  play(s, 'p1', 'G9');
  assert.equal(s.view('p1').turn, 'p2');
});

test('uno: the discard pile reshuffles into the deck when it runs dry', () => {
  // After the deal + flip only one card ('B3') is left in the pile — a
  // 16-card deck with no filler.
  const p1 = ['R3', 'R5', 'R7', 'G2', 'B9', 'Y1', 'Y6'];
  const p2 = ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([p1, p2], 'G5', ['B3'], false),
  });
  ready(s, 'p1');
  ready(s, 'p2');

  draw(s, 'p1'); // takes B3 — the deck is now empty
  pass(s, 'p1');
  draw(s, 'p2'); // deck dry, discard only holds the flip → nothing to draw
  let v = s.view('p2');
  assert.equal(v.drawn, null);
  assert.ok(v.log.some((l) => l.includes('the deck is dry')));

  play(s, 'p2', 'G7'); // discard now holds the flip + G7
  play(s, 'p1', 'G2'); // discard: G5, G7, G2 — reshuffle becomes possible
  draw(s, 'p2');
  v = s.view('p2');
  assert.ok(v.log.some((l) => l.includes('reshuffled')), 'the discard came back as the deck');
  assert.ok(v.drawn === 'G5' || v.drawn === 'G7', 'p2 drew one of the reshuffled cards');
  assert.equal(v.drawPile, 1, 'one reshuffled card remains');
});

test('uno: first-flip effects: wild color pick, skip, +2, reverse, WF retry', () => {
  const hands3 = [
    ['R3', 'R5', 'R7', 'G2', 'B9', 'Y1', 'Y5'],
    ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9'],
    ['B2', 'B4', 'B6', 'B8', 'RR', 'RD', 'RS'],
  ];

  // First flip Wild: the first player chooses the color.
  let s = makeSession([P('p1'), P('p2'), P('p3')], { deck: dealDeck(hands3, 'W') }).s;
  ready(s, 'p1'); ready(s, 'p2'); ready(s, 'p3');
  let v = s.view('p1');
  assert.equal(v.top, 'W');
  assert.equal(v.activeColor, null);
  assert.equal(v.awaitColor, 'p1');
  assert.equal(s.action(P('p1'), { action: 'play', card: 'R3' }), false, 'must pick the color first');
  assert.equal(s.action(P('p1'), { action: 'chooseColor', color: 'X' }), false, 'not a color');
  assert.equal(s.action(P('p2'), { action: 'chooseColor', color: 'B' }), false, 'not the seeded player');
  assert.equal(s.action(P('p1'), { action: 'chooseColor', color: 'B' }), true);
  v = s.view('p1');
  assert.equal(v.activeColor, 'B');
  assert.equal(v.awaitColor, null);
  assert.equal(v.turn, 'p2');
  assert.equal(s.action(P('p2'), { action: 'play', card: 'G7' }), false, 'the chosen color rules');
  assert.equal(s.action(P('p2'), { action: 'play', card: 'B4' }), false, 'B4 is p3\u2019s');
  assert.equal(s.action(P('p2'), { action: 'play', card: 'B0' }), true);

  // First flip Skip: the first player is skipped.
  s = makeSession([P('p1'), P('p2'), P('p3')], { deck: dealDeck(hands3, 'GS') }).s;
  ready(s, 'p1'); ready(s, 'p2'); ready(s, 'p3');
  assert.equal(s.view('p1').turn, 'p2');
  assert.ok(s.view('p1').log.some((l) => l.includes('P1 is skipped')));

  // First flip Draw Two: the FIRST player draws 2 and is skipped (official).
  s = makeSession([P('p1'), P('p2'), P('p3')], { deck: dealDeck(hands3, 'GD') }).s;
  ready(s, 'p1'); ready(s, 'p2'); ready(s, 'p3');
  v = s.view('p1');
  assert.equal(v.turn, 'p2');
  assert.equal(seatOf(v, 'p1').cards, 9);
  assert.equal(seatOf(v, 'p2').cards, 7, 'the second player is untouched');
  assert.ok(v.log.some((l) => l.includes('P1 draws 2 and is skipped.')));

  // First flip Reverse (3p): direction flips, the last seat starts.
  s = makeSession([P('p1'), P('p2'), P('p3')], { deck: dealDeck(hands3, 'GR') }).s;
  ready(s, 'p1'); ready(s, 'p2'); ready(s, 'p3');
  v = s.view('p1');
  assert.equal(v.direction, -1);
  assert.equal(v.turn, 'p3');

  // First flip Wild Draw Four goes back into the deck; the next card flips.
  s = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([hands3[0], hands3[1]], 'WF', ['G5']),
  }).s;
  ready(s, 'p1'); ready(s, 'p2');
  v = s.view('p1');
  assert.equal(v.top, 'G5', 'the WF was re-flipped');
  assert.equal(v.turn, 'p1');
  assert.equal(v.drawPile, 93, 'the WF stayed in the pile');
});

test('uno: wild draw four is illegal while a matching color is held', () => {
  // Official: WF requires no card matching the color in force.
  const p1 = ['WF', 'R3', 'R5', 'R7', 'G2', 'B9', 'Y1'];
  const p2 = ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9'];
  const { s } = makeSession([P('p1'), P('p2')], { deck: dealDeck([p1, p2], 'G5') });
  ready(s, 'p1');
  ready(s, 'p2');

  // Green in force and p1 holds G2 — the WF is locked.
  assert.equal(s.action(P('p1'), { action: 'play', card: 'WF', color: 'R' }), false, 'holds a green');
  play(s, 'p1', 'G2');
  play(s, 'p2', 'G7');

  // p1 shed their green — the WF unlocks. In a duel the +4 victim is
  // skipped, so play resumes with p1.
  assert.deepEqual(s.view('p1').hand.filter((c) => c[0] === 'G'), []);
  play(s, 'p1', 'WF', 'B');
  let v = s.view('p1');
  assert.equal(v.activeColor, 'B');
  assert.equal(v.turn, 'p1', 'the +4 victim is skipped — p1 goes again');
  assert.equal(seatOf(v, 'p2').cards, 10, 'p2 played one, drew 4');
  play(s, 'p1', 'B9');
  v = s.view('p1');
  assert.equal(v.turn, 'p2');
  play(s, 'p2', 'B0');
});

test('uno: draw two chains deal two cards each time', () => {
  // Two players: the +2 victim is skipped, so the same player chains. Red
  // +2s follow by color; the yellow and blue ones follow by symbol (official:
  // a Draw Two may land on another Draw Two).
  const p1 = ['RD', 'RD', 'YD', 'BD', 'R1', 'R2', 'R3'];
  const p2 = ['R4', 'R5', 'R6', 'R7', 'R8', 'R9', 'R0'];
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([p1, p2], 'R5'),
    settings: { unoCall: false },
  });
  ready(s, 'p1'); ready(s, 'p2');
  for (const [i, card] of ['RD', 'RD', 'YD', 'BD'].entries()) {
    play(s, 'p1', card);
    const v = s.view('p1');
    assert.equal(seatOf(v, 'p2').cards, 7 + 2 * (i + 1), `p2 drew 2 for ${card}`);
    assert.equal(v.turn, 'p1', 'the victim is skipped — p1 continues');
  }
  const v = s.view('p1');
  assert.equal(v.drawPile, 108 - 15 - 8, 'the deck paid all eight penalty cards');
  assert.ok(v.log.every((l) => !l.includes('of 2')), 'no dry-deck shortfalls yet');
});

test('uno: the UNO call: calling, catching and the window closing', async () => {
  // p1 sheds five greens (p2 draws and keeps in between), then plays G5 down
  // to one card — the window opens.
  const mk = (settings = { turnSeconds: 0 }) => {
    const p1 = ['G5', 'G2', 'G3', 'G4', 'G6', 'G7', 'R9'];
    const p2 = ['R1', 'R8', 'Y9', 'B8', 'Y6', 'B9', 'R2'];
    const s = makeSession([P('p1'), P('p2')], {
      deck: dealDeck([p1, p2], 'G5', ['R0', 'Y2', 'B1', 'Y3', 'B4']),
      settings,
      unoWindowMs: 60,
    }).s;
    ready(s, 'p1');
    ready(s, 'p2');
    for (const c of ['G2', 'G3', 'G4', 'G6', 'G7']) {
      play(s, 'p1', c);
      draw(s, 'p2');
      pass(s, 'p2');
    }
    play(s, 'p1', 'G5');
    return s;
  };

  // p1 calls in time → safe.
  let s = mk();
  let v = s.view('p1');
  assert.equal(seatOf(v, 'p1').cards, 1);
  assert.equal(v.uno.id, 'p1', 'the window is public');
  assert.equal(typeof v.uno.until, 'number');
  assert.equal(s.action(P('p2'), { action: 'uno' }), false, 'only the holder can call');
  assert.equal(s.action(P('p1'), { action: 'uno' }), true);
  v = s.view('p1');
  assert.equal(v.uno, null);
  assert.ok(v.log.some((l) => l.includes('calls UNO!')));
  await wait(150);
  assert.equal(seatOf(s.view('p1'), 'p1').cards, 1, 'a timely call is safe');

  // p2 catches the missing call → p1 draws 2.
  s = mk();
  assert.equal(s.action(P('p2'), { action: 'catch', player: 'p2' }), false, 'cannot catch yourself');
  assert.equal(s.action(P('p2'), { action: 'catch', player: 'p1' }), true);
  v = s.view('p1');
  assert.equal(v.uno, null);
  assert.equal(seatOf(v, 'p1').cards, 3, 'the catch costs 2 cards');
  assert.ok(v.log.some((l) => l.includes('caught P1 not calling UNO')));
  assert.equal(s.action(P('p2'), { action: 'catch', player: 'p1' }), false, 'window closed');

  // Nobody reacts → the window expires harmlessly (official: the penalty
  // only lands when someone catches you before the next player acts).
  s = mk();
  await until(() => !s.view('p1').uno, 5000);
  assert.equal(seatOf(s.view('p1'), 'p1').cards, 1, 'no penalty without a catch');

  // The next player taking their turn closes the window too.
  s = mk();
  draw(s, 'p2');
  assert.equal(s.view('p1').uno, null, 'window closed once p2 acted');
  assert.equal(seatOf(s.view('p1'), 'p1').cards, 1);
  pass(s, 'p2');

  // unoCall off → no window at all.
  const s2 = mk({ turnSeconds: 0, unoCall: false });
  assert.equal(s2.view('p1').uno, null, 'no enforcement, no window');
  assert.equal(seatOf(s2.view('p1'), 'p1').cards, 1);
});

test('uno: playing the last card wins; standings rank the leftovers', () => {
  // Two players: p1 holds seven greens, p2 seven reds. p2 voluntarily draws
  // (six controlled reds) and keeps each turn while p1 sheds everything.
  const p1 = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'];
  const p2 = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'];
  const { s, ended } = makeSession([P('p1'), P('p2')], {
    deck: dealDeck([p1, p2], 'G5', ['R8', 'R9', 'R0', 'Y1', 'Y2', 'Y3'], false),
    settings: { unoCall: false },
  });
  ready(s, 'p1'); ready(s, 'p2');

  for (const c of ['G1', 'G2', 'G3', 'G4', 'G6', 'G7']) {
    play(s, 'p1', c);
    draw(s, 'p2');
    pass(s, 'p2');
  }
  let v = s.view('p1');
  assert.equal(seatOf(v, 'p2').cards, 13, 'p2 kept every drawn card');
  play(s, 'p1', 'G5');
  v = s.view('p1');
  assert.equal(v.phase, 'over', 'the last card ends the game');
  assert.deepEqual(v.winners, ['p1']);
  assert.equal(ended(), true);
  assert.equal(v.standings[0].id, 'p1');
  assert.equal(v.standings[0].chips, 0, 'the winner holds no cards');
  assert.equal(v.standings[0].place, 1);
  assert.equal(v.standings.length, 2);
  assert.equal(v.standings[1].chips, 13, 'the loser is ranked by their leftover stack');
});

test('uno: turn timer auto-plays for AFK players', async () => {
  // rng = () => 0: auto color picks Red, auto-play picks the first playable.
  const { s } = makeSession([P('p1'), P('p2')], {
    deck: dealDeck(
      [['G2', 'R3', 'R5', 'R7', 'B9', 'Y1', 'Y5'], ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9']],
      'G5',
    ),
    settings: { turnSeconds: 1, unoCall: false },
    rng: () => 0,
  });
  ready(s, 'p1');
  ready(s, 'p2');
  assert.equal(s.view('p1').turn, 'p1');
  await until(() => s.view('p1').turn === 'p2', 10000);
  const v = s.view('p1');
  assert.equal(v.top, 'G2', 'the AFK player played their first playable card');
  assert.equal(seatOf(v, 'p1').cards, 6);
});

test('uno: leavers: cards return to the deck; the last survivor wins', () => {
  const p1 = ['R3', 'R5', 'R7', 'G2', 'B9', 'Y1', 'Y5'];
  const p2 = ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9'];
  const p3 = ['B2', 'B4', 'B6', 'B8', 'RR', 'RD', 'RS'];
  const roster = [P('p1'), P('p2'), P('p3')];
  const { s, ended } = makeSession(roster, {
    deck: dealDeck([p1, p2, p3], 'G5'),
    settings: { turnSeconds: 0, unoCall: false },
  });
  ready(s, 'p1'); ready(s, 'p2'); ready(s, 'p3');
  assert.equal(s.view('p1').turn, 'p1');

  // p2 (not on turn) leaves: cards shuffled back, seat marked out.
  roster.splice(roster.findIndex((p) => p.id === 'p2'), 1);
  s.playerLeft('p2');
  let v = s.view('p1');
  assert.equal(seatOf(v, 'p2').out, true);
  assert.equal(seatOf(v, 'p2').cards, 0);
  assert.equal(v.turn, 'p1');
  play(s, 'p1', 'G2'); // p2 is skipped on the way around

  // p3 leaves while on turn — only p1 remains: p1 wins by survival.
  roster.splice(roster.findIndex((p) => p.id === 'p3'), 1);
  s.playerLeft('p3');
  v = s.view('p1');
  assert.equal(v.phase, 'over', 'one player left standing');
  assert.deepEqual(v.winners, ['p1']);
  assert.equal(ended(), true);
  assert.ok(v.standings.find((e) => e.id === 'p3' && e.chips === 999), 'leavers rank last');

  // A leaver's session ending doesn't break further leaves.
  roster.splice(roster.findIndex((p) => p.id === 'p1'), 1);
  s.playerLeft('p1');
  assert.equal(ended(), true);

  // Two-player room: the survivor takes the win whatever they hold.
  const roster2 = [P('a'), P('b')];
  const s2 = makeSession(roster2, {
    deck: dealDeck(
      [['G5', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'], ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9']],
      'G5',
    ),
    settings: { turnSeconds: 0, unoCall: false },
  }).s;
  ready(s2, 'a'); ready(s2, 'b');
  roster2.splice(1, 1);
  s2.playerLeft('b');
  const v2 = s2.view('a');
  assert.equal(v2.phase, 'over');
  assert.deepEqual(v2.winners, ['a'], 'last player standing wins');
  assert.ok(v2.standings.find((e) => e.id === 'b' && e.chips === 999), 'the leaver ranks last');
});

test('uno: mid-game joiners spectate', () => {
  const p1 = ['R3', 'R5', 'R7', 'G2', 'B9', 'Y1', 'Y5'];
  const p2 = ['R4', 'G7', 'BS', 'GD', 'YR', 'B0', 'Y9'];
  const roster = [P('p1'), P('p2')];
  const { s } = makeSession(roster, { deck: dealDeck([p1, p2], 'G5') });
  ready(s, 'p1');
  ready(s, 'p2');
  roster.push(P('p4'));
  s.playerJoined(P('p4'));
  const v = s.view('p4');
  assert.equal(v.phase, 'play');
  assert.deepEqual(v.hand, [], 'spectators hold no cards');
  assert.deepEqual(v.spectators.map((x) => x.id), ['p4']);
});

// ---------- WS integration tests ----------

test('uno over WS: lobby lists it, settings sync, ready gate, hands stay private', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'uno');
    assert.ok(meta, 'uno listed in the lobby');
    assert.equal(meta.name, 'Uno');
    assert.equal(meta.minPlayers, 2);
    assert.equal(meta.maxPlayers, 12);

    send(a, { t: 'voteGame', gameId: 'uno' });
    send(b, { t: 'voteGame', gameId: 'uno' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'uno');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    const va = await waitForView(a, (v) => v.phase === 'settings');
    assert.equal(va.game, 'uno');
    await waitForView(b, (v) => v.phase === 'settings');

    send(a, { t: 'gameAction', action: 'setSettings', settings: { turnSeconds: 0 } });
    await waitForView(b, (v) => v.settings.turnSeconds === 0);

    send(a, { t: 'gameAction', action: 'ready' });
    await waitForView(b, (v) => v.ready[choice(a)] === true);
    send(b, { t: 'gameAction', action: 'ready' });
    const playState = await waitForView(a, (v) => v.phase === 'play');
    await waitForView(b, (v) => v.phase === 'play');

    // each player sees only their own cards; opponents are counts
    // (a first-flip Draw Two leaves Ann holding 9, so >= 7)
    const aId = choice(a);
    const bId = choice(b);
    assert.ok(Array.isArray(playState.hand) && playState.hand.length >= 7);
    assert.equal(typeof playState.players.find((p) => p.id === bId).cards, 'number', 'Bob is a count for Ann');
    const vb = lastView(b.messages);
    assert.ok(Array.isArray(vb.hand) && vb.hand.length >= 7);
    assert.equal(typeof vb.players.find((p) => p.id === aId).cards, 'number', 'Ann is a count for Bob');
    const annJson = JSON.stringify(vb.players.find((p) => p.id === aId));
    assert.equal(/"[RYGB][0-9SRD]"/.test(annJson), false, 'no card codes cross the wire');

    // The first flip can skip Ann (+2 / Skip / duel Reverse), hand her a
    // Wild color pick, or start Bob — resolve whatever it dealt and step
    // Bob aside (draw, then keep) until it's Ann's turn.
    if (playState.awaitColor === aId) {
      send(a, { t: 'gameAction', action: 'chooseColor', color: 'R' });
      await waitForView(a, (v) => v.awaitColor === null);
    }
    for (let i = 0; i < 50 && lastView(a.messages).turn !== aId; i++) {
      const vbo = lastView(b.messages);
      if (vbo.turn !== bId) continue;
      if (vbo.awaitColor === bId) {
        send(b, { t: 'gameAction', action: 'chooseColor', color: 'R' });
        await waitForView(b, (v) => v.awaitColor === null);
      } else if (vbo.drawn) {
        send(b, { t: 'gameAction', action: 'pass' });
        await waitForView(b, (v) => v.turn !== bId);
      } else {
        send(b, { t: 'gameAction', action: 'draw' });
        await waitForView(b, (v) => v.drawn !== null);
      }
    }

    // Ann plays her first playable card (or draws when nothing lands).
    const playable = (st, code) => code === 'W' || code === 'WF' ||
      code[0] === st.activeColor || (st.top && code.slice(1) === st.top.slice(1));
    const before = lastView(a.messages);
    const mine = before.hand.find((c) => playable(before, c));
    if (mine) {
      send(a, { t: 'gameAction', action: 'play', card: mine, ...(mine === 'W' || mine === 'WF' ? { color: 'R' } : {}) });
    } else {
      send(a, { t: 'gameAction', action: 'draw' });
    }
    const after = await waitForView(a, (v) =>
      v.hand.length !== before.hand.length || v.top !== before.top || v.turn !== aId);
    assert.ok(after, 'the move resolved');
  } finally {
    await shutdown(s);
  }
});

// ---------- stale catch window regression ----------
// The window is only valid while its owner holds exactly one card. Six Skips
// drop p1 to one card (window opens), then p1 draws back to two — the old
// code kept the window open and let p2 "catch" a two-card player.

// Six red Skips + one red nine for p1; a blue hand for p2 (never playable on
// red). The pile (fill=false) is hand-picked: p2's draws are never red, so
// p2 can always pass.
function skipDeck() {
  const p1 = ['RS', 'RS', 'RS', 'RS', 'RS', 'RS', 'R9'];
  const p2 = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7'];
  const rest = [
    'G0', 'Y0', 'B0', 'G1', 'Y1', 'B1', 'G2', 'Y2', 'B2',
    'G3', 'Y3', 'B3', 'G4', 'Y4', 'B4', 'G5', 'Y5', 'B5',
    'G6', 'Y6',
  ];
  return { p1, p2, deck: dealDeck([p1, p2], 'R5', rest, false) };
}

function skipToWindow(s) {
  ready(s, 'p1');
  ready(s, 'p2');
  for (let i = 0; i < 6; i++) play(s, 'p1', 'RS');
  const v = s.view('p1');
  assert.equal(seatOf(v, 'p1').cards, 1);
  assert.equal(v.uno?.id, 'p1', 'the window is open at exactly one card');
}

test('uno: drawing back to 2 cards closes the catch window; the catch is rejected', () => {
  const { deck } = skipDeck();
  const s = makeSession([P('p1'), P('p2')], { deck, settings: { turnSeconds: 0 } }).s;
  skipToWindow(s);

  // The owner's next action: draw. Hand back to 2 — the window must close.
  draw(s, 'p1');
  assert.equal(s.view('p1').uno, null, 'no stale window in the view after the owner drew');
  pass(s, 'p1'); // keeps the drawn card
  assert.equal(s.view('p1').turn, 'p2', 'the pass seats the other player');

  // p2 tries to catch a two-card player: rejected, no penalty, no log line.
  const before = s.view('p1').log.length;
  assert.equal(s.action(P('p2'), { action: 'catch', player: 'p1' }), false);
  const v = s.view('p1');
  assert.equal(seatOf(v, 'p1').cards, 2, 'no two-card penalty');
  assert.equal(v.log.length, before, 'no catch log entry');
});

test('uno: a stale window (e.g. from a bad restore) cannot be caught and is not consumed', () => {
  const { deck } = skipDeck();
  const s = makeSession([P('p1'), P('p2')], { deck, settings: { turnSeconds: 0 } }).s;
  skipToWindow(s);
  draw(s, 'p1'); // window closed by the fix — force a stale one back in
  s.uno = { id: 'p1', until: Date.now() + 60000 };
  const before = s.view('p1').log.length;
  assert.equal(s.action(P('p2'), { action: 'catch', player: 'p1' }), false, 'catch of a 2-card holder is invalid');
  assert.equal(seatOf(s.view('p1'), 'p1').cards, 2);
  assert.equal(s.view('p1').log.length, before, 'no penalty log');
  assert.ok(s.uno, 'a rejected catch does not consume the window');
  s.uno = null;
});

test('uno: the owner can re-open a fresh window by dropping to one card again', () => {
  const { deck } = skipDeck();
  const s = makeSession([P('p1'), P('p2')], { deck, settings: { turnSeconds: 0 } }).s;
  skipToWindow(s);
  draw(s, 'p1'); // window closes (hand = 2: R9 + G0)
  pass(s, 'p1'); // keeps G0, turn -> p2
  draw(s, 'p2');
  pass(s, 'p2'); // keeps Y0, turn -> p1
  assert.equal(s.view('p1').uno, null);
  play(s, 'p1', 'R9'); // hand back to exactly one card -> fresh window
  const v = s.view('p1');
  assert.equal(v.uno?.id, 'p1', 'a fresh window opened');
});

test('uno: AFK auto-draw also closes the stale window', async () => {
  // p1's leftover card is unplayable (green on red), so the turn timer draws
  // for them instead of playing.
  const p1 = ['RS', 'RS', 'RS', 'RS', 'RS', 'RS', 'G9'];
  const p2 = ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7'];
  const deck = dealDeck([p1, p2], 'R5', ['G0', 'Y0', 'B0', 'G1', 'Y1', 'B1'], false);
  const s = makeSession([P('p1'), P('p2')], {
    deck,
    settings: { turnSeconds: 1 },
    rng: () => 0,
  }).s;
  ready(s, 'p1');
  ready(s, 'p2');
  for (let i = 0; i < 6; i++) play(s, 'p1', 'RS');
  assert.equal(s.view('p1').uno?.id, 'p1');
  // The turn timer fires for p1 and draws — the window must close.
  await until(() => s.view('p1').uno === null, 10000);
  assert.equal(seatOf(s.view('p1'), 'p1').cards, 2);
  assert.equal(s.action(P('p2'), { action: 'catch', player: 'p1' }), false, 'no catch after the AFK draw');
});
