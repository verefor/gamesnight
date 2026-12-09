import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SYMBOLS, MODES, DEFAULT_SETTINGS, clampSettings, buildDobbleDeck, create as createDobble,
} from '../client/js/host/games/dobble.js';
import { cardSeed, symVars, symPos, glyphFitFromMetrics } from '../client/js/games/dobble-layout.js';
import {
  makeRoom, join, waitFor, lastView, waitForView, send, choice, shutdown,
} from './helpers.js';

// ---------- helpers (direct session tests, deterministic rng) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Deterministic LCG so shuffles are reproducible.
function lcg(seed) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

function makeSession(ids, { settings, rng, noTimer = true } = {}) {
  let ended = false;
  let aborted = null;
  const ctx = {
    players: () => ids.map((id) => ({ ...P(id) })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    ...(noTimer ? { noTimer: true } : {}), // tests drive rounds directly
    ...(rng ? { rng } : {}),
  };
  const s = createDobble(ctx);
  if (settings) {
    assert.equal(s.action(P(ids[0]), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ids, ended: () => ended, aborted: () => aborted };
}

const ready = (g, id) => assert.equal(g.s.action(P(id), { action: 'ready' }), true);
const claim = (g, id, symbol, target) =>
  g.s.action(P(id), { action: 'claim', symbol, ...(target !== undefined ? { target } : {}) });

const viewOf = (g, id) => g.s.view(id);
const seatOf = (v, id) => v.players.find((p) => p.id === id);

// The one symbol two cards share (projective-plane guarantee).
function sharedSym(cardA, cardB) {
  const sym = cardA.find((x) => cardB.includes(x));
  assert.ok(sym !== undefined, 'two cards must share exactly one symbol');
  return sym;
}

// First symbol of cardA NOT on cardB (cards differ by 7 symbols).
function otherSym(cardA, cardB) {
  const sym = cardA.find((x) => !cardB.includes(x));
  assert.ok(sym !== undefined);
  return sym;
}

// ---------- deck ----------

test('dobble deck: 57 cards x 8 symbols, every pair shares exactly one symbol', () => {
  const deck = buildDobbleDeck(lcg(42));
  assert.equal(deck.length, 57);
  assert.equal(SYMBOLS.length, 57);
  for (const card of deck) {
    assert.equal(card.length, 8);
    assert.equal(new Set(card).size, 8, 'no duplicate symbols on a card');
    for (const sym of card) assert.ok(sym >= 0 && sym < 57);
  }
  // Every pair of cards shares exactly one symbol.
  for (let i = 0; i < deck.length; i++) {
    for (let j = i + 1; j < deck.length; j++) {
      const shared = deck[i].filter((x) => deck[j].includes(x));
      assert.equal(shared.length, 1, `cards ${i} and ${j}`);
    }
  }
  // Each symbol appears on exactly 8 cards.
  const counts = new Map();
  for (const card of deck) for (const sym of card) counts.set(sym, (counts.get(sym) || 0) + 1);
  assert.equal(counts.size, 57);
  for (const n of counts.values()) assert.equal(n, 8);
});

// ---------- glyph fitting ----------

test('glyph fit: ink centered in its box per canvas metrics', () => {
  // Synthetic Segoe-UI-Emoji-like metrics at reference size 100:
  // aw 100, ink [−2..98] horizontally, [−75..15] vertically around the
  // baseline, font ascent 80 / descent 20.
  const m = {
    width: 100,
    actualBoundingBoxLeft: 2,
    actualBoundingBoxRight: 98,
    actualBoundingBoxAscent: 75,
    actualBoundingBoxDescent: 15,
    fontBoundingBoxAscent: 80,
    fontBoundingBoxDescent: 20,
  };
  const fit = glyphFitFromMetrics(m);
  assert.ok(Math.abs(fit.fx - 0.85) < 1e-9, 'ink fills 85% of the box');
  // Manual line-layout check (box B=100, fs=85, grid-centered item):
  // item left/top = 7.5; baseline = 7.5 + (85 + 68 − 17)/2 = 75.5;
  // ink spans x [5.8, 90.8] (center 48.3 → dx −1.7px = −0.017 of the box)
  // and y [11.75, 88.25] (center 50 → dy 0).
  assert.ok(Math.abs(fit.dx - (-0.017)) < 1e-9);
  assert.ok(Math.abs(fit.dy) < 1e-9);

  // Vertically asymmetric glyph: ink hangs low in its line box.
  const m2 = { ...m, actualBoundingBoxAscent: 80, actualBoundingBoxDescent: 10, fontBoundingBoxAscent: 90, fontBoundingBoxDescent: 30 };
  const fit2 = glyphFitFromMetrics(m2);
  // baseline = 7.5 + (85 + 76.5 − 25.5)/2 = 75.5; ink y [7.5, 84] → center 45.75
  assert.ok(Math.abs(fit2.dy - (-0.0425)) < 1e-9, 'low-hanging ink gets pulled up');

  // Browsers without ink metrics fall back to safe defaults.
  assert.deepEqual(glyphFitFromMetrics({ width: 100 }), { fx: 0.78, dx: 0, dy: 0 });
  assert.deepEqual(glyphFitFromMetrics(null), { fx: 0.78, dx: 0, dy: 0 });
});

// ---------- card layout ----------

test('card layout: stable per card, even ring, sizes/tilts vary between cards', () => {
  const deck = buildDobbleDeck(lcg(12));
  // A copied card (what travels through views and piles) keeps its layout.
  for (const card of deck) {
    const seed = cardSeed(card);
    assert.equal(cardSeed([...card]), seed);
    for (let k = 0; k < 8; k++) {
      const a = symVars(seed, k);
      const b = symVars(cardSeed([...card]), k);
      assert.deepEqual(a, b);
      assert.ok(a.tilt >= 0 && a.tilt < 360);
      const base = k === 0 ? 20 : 16;
      assert.ok(a.sz >= base * 0.75 - 1e-9 && a.sz <= base * 1.5 + 1e-9,
        `size is base × 0.75–1.5 (got ${a.sz}, base ${base})`);
    }
  }
  // Center at the middle; the seven ring symbols evenly spaced on a circle
  // small enough to stay inside the rim.
  assert.deepEqual(symPos(0), [50, 50]);
  let prev = null;
  for (let k = 1; k <= 7; k++) {
    const [x, y] = symPos(k);
    const r = Math.hypot(x - 50, y - 50);
    assert.ok(Math.abs(r - 34) < 1e-9, 'ring radius is even');
    assert.ok(r + 12 <= 50, 'biggest glyph box stays inside the rim');
    const angRaw = Math.atan2(y - 50, x - 50);
    const ang = prev !== null && angRaw < prev ? angRaw + 2 * Math.PI : angRaw; // unwrap atan2
    if (prev !== null) assert.ok(Math.abs(ang - prev - (2 * Math.PI) / 7) < 1e-9, 'even angular spacing');
    prev = ang;
  }
  // The same symbol on two different cards almost never looks the same —
  // spotting the match must stay a symbol hunt, not a pattern match.
  let differs = 0;
  let pairs = 0;
  for (let i = 0; i < deck.length; i++) {
    for (let j = i + 1; j < deck.length; j++) {
      const shared = deck[i].find((s) => deck[j].includes(s));
      if (shared === undefined) continue;
      pairs++;
      const a = symVars(cardSeed(deck[i]), deck[i].indexOf(shared));
      const b = symVars(cardSeed(deck[j]), deck[j].indexOf(shared));
      if (a.tilt !== b.tilt || a.sz !== b.sz) differs++;
    }
  }
  assert.ok(differs > pairs * 0.95, `shared symbols should differ across cards (${differs}/${pairs})`);
  // The 75–150% scale really gets used: the deck's smallest ring symbol is
  // under 85% of base and the biggest over 140%.
  let minSz = Infinity;
  let maxSz = 0;
  for (const card of deck) {
    for (let k = 1; k < 8; k++) {
      const { sz } = symVars(cardSeed(card), k);
      if (sz < minSz) minSz = sz;
      if (sz > maxSz) maxSz = sz;
    }
  }
  assert.ok(minSz < 16 * 0.85, `small end of the scale reached (${minSz})`);
  assert.ok(maxSz > 16 * 1.4, `big end of the scale reached (${maxSz})`);
});

// ---------- settings ----------

test('clampSettings: mode restricted to the five modes, rounds clamped 1-10', () => {
  assert.deepEqual(clampSettings({ mode: 'nope' }), {});
  assert.deepEqual(clampSettings({ mode: 'potato' }), { mode: 'potato' });
  assert.deepEqual(clampSettings({ potatoRounds: 0 }), { potatoRounds: 1 });
  assert.deepEqual(clampSettings({ potatoRounds: 99 }), { potatoRounds: 10 });
  assert.deepEqual(clampSettings({ potatoRounds: '3' }), { potatoRounds: 3 });
  assert.deepEqual(clampSettings(null), {});
  assert.equal(DEFAULT_SETTINGS.mode, 'well');
  assert.equal(Object.keys(MODES).length, 5);
});

test('settings phase: ready gate starts the game with the chosen mode', () => {
  const g = makeSession(['p1', 'p2', 'p3'], { settings: { mode: 'tower' }, rng: lcg(7) });
  assert.equal(g.s.view('p1').phase, 'settings');
  ready(g, 'p1');
  assert.equal(g.s.view('p1').phase, 'settings'); // not everyone ready yet
  ready(g, 'p2');
  ready(g, 'p3');
  const v = g.s.view('p1');
  assert.equal(v.phase, 'play');
  assert.equal(v.mode, 'tower');
  assert.equal(v.players.length, 3);
  assert.ok(v.center, 'tower deals a center card');
  assert.ok(seatOf(v, 'p1').top, 'every player has a top card');
});

// ---------- the well ----------

test('well: claims dump cards, wrong claim locks, first empty hand wins', async () => {
  const g = makeSession(['p1', 'p2', 'p3'], { settings: { mode: 'well' }, rng: lcg(1) });
  ready(g, 'p1'); ready(g, 'p2'); ready(g, 'p3');
  let v = viewOf(g, 'p1');
  assert.equal(v.mode, 'well');
  const startCards = seatOf(v, 'p1').cards;
  assert.equal(startCards, 18); // floor(56/3) — the well keeps a bottom card

  // Wrong claim: a symbol on my card that is NOT on the center card.
  const me = seatOf(v, 'p1');
  const bad = otherSym(me.top, v.center);
  assert.equal(claim(g, 'p1', bad), true); // views resend so the lockout shows
  v = viewOf(g, 'p1');
  assert.ok(v.lockedMs > 0, 'wrong claim locks the claimer');
  assert.equal(seatOf(v, 'p1').cards, startCards, 'no card moved');

  // A valid claim during the lockout is ignored.
  const good = sharedSym(seatOf(v, 'p1').top, v.center);
  assert.equal(claim(g, 'p1', good), false);
  assert.equal(seatOf(viewOf(g, 'p1'), 'p1').cards, startCards);

  // After the lockout expires the claim goes through.
  await wait(1100);
  assert.equal(claim(g, 'p1', good), true);
  assert.equal(seatOf(viewOf(g, 'p1'), 'p1').cards, startCards - 1);

  // p1 races to empty their hand; p2/p3 never claim.
  for (let i = 0; i < 40; i++) {
    v = viewOf(g, 'p1');
    if (v.phase === 'over') break;
    const top = seatOf(v, 'p1').top;
    assert.ok(top, 'p1 still has cards while playing');
    assert.equal(claim(g, 'p1', sharedSym(top, v.center)), true);
  }
  v = viewOf(g, 'p1');
  assert.equal(v.phase, 'over');
  assert.deepEqual(v.winners, ['p1']);
  assert.equal(v.unit, 'cards left');
  assert.equal(v.standings.find((e) => e.id === 'p1').chips, 0);
  assert.ok(g.ended(), 'session ended naturally');
});

// ---------- the tower ----------

test('tower: center card moves to the winner pile; most cards when deck dries wins', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'tower' }, rng: lcg(2) });
  ready(g, 'p1'); ready(g, 'p2');
  let turn = 'p1';
  let claims = 0;
  while (viewOf(g, 'p1').phase === 'play' && claims < 200) {
    const v = viewOf(g, turn);
    if (v.phase !== 'play') break;
    assert.equal(claim(g, turn, sharedSym(seatOf(v, turn).top, v.center)), true,
      `${turn} always has a match against the center card`);
    turn = turn === 'p1' ? 'p2' : 'p1';
    claims++;
  }
  const v = viewOf(g, 'p1');
  assert.equal(v.phase, 'over');
  assert.equal(claims, 55, 'the deck feeds the center until it is dry');
  const total = v.standings.reduce((n, e) => n + e.chips, 0);
  assert.equal(total, 57, 'all cards end up in player piles');
  assert.equal(v.unit, 'cards');
  const top = Math.max(...v.standings.map((e) => e.chips));
  assert.deepEqual(v.winners, v.standings.filter((e) => e.chips === top).map((e) => e.id));
});

// ---------- the poisoned gift ----------

test('gift: matches with another player\'s card gift them the center card; fewest cards wins', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'gift' }, rng: lcg(3) });
  ready(g, 'p1'); ready(g, 'p2');
  let claims = 0;
  while (viewOf(g, 'p1').phase === 'play' && claims < 200) {
    const v = viewOf(g, 'p1');
    const p2 = seatOf(v, 'p2');
    assert.equal(claim(g, 'p1', sharedSym(p2.top, v.center), 'p2'), true,
      'p2 always shares a symbol with the center card');
    claims++;
  }
  const v = viewOf(g, 'p1');
  assert.equal(v.phase, 'over');
  assert.equal(claims, 55);
  const p1 = v.standings.find((e) => e.id === 'p1');
  const p2 = v.standings.find((e) => e.id === 'p2');
  assert.equal(p1.chips, 1, 'p1 never receives a gift');
  assert.equal(p2.chips, 56);
  assert.deepEqual(v.winners, ['p1'], 'fewest cards wins');
  assert.equal(v.unit, 'cards');
});

test('gift: a self-gift is rejected and locks the sender', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'gift' }, rng: lcg(4) });
  ready(g, 'p1'); ready(g, 'p2');
  const v = viewOf(g, 'p1');
  const p1 = seatOf(v, 'p1');
  assert.equal(claim(g, 'p1', sharedSym(p1.top, v.center), 'p1'), true); // resend so the lock shows
  const v2 = viewOf(g, 'p1');
  assert.ok(v2.lockedMs > 0, 'self-gift locks');
  assert.equal(seatOf(v2, 'p1').cards, 1, 'no card moved');
  assert.equal(v2.center.length, 8, 'center card unchanged');
});

// ---------- catch them all ----------

test('catch: rounds of reference + table cards; the reference card recycles; most grabbed wins', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'catch' }, rng: lcg(5) });
  ready(g, 'p1'); ready(g, 'p2');
  let claims = 0;
  while (viewOf(g, 'p1').phase === 'play' && claims < 200) {
    const v = viewOf(g, 'p1');
    assert.ok(v.periph.length >= 1, 'table cards are out');
    const idx = 0;
    assert.equal(claim(g, 'p1', sharedSym(v.periph[idx].card, v.center), idx), true);
    claims++;
  }
  const v = viewOf(g, 'p1');
  assert.equal(v.phase, 'over');
  assert.equal(claims, 56, '28 rounds x 2 table cards — the reference card keeps recycling');
  assert.deepEqual(v.winners, ['p1']);
  const p1 = v.standings.find((e) => e.id === 'p1');
  const p2 = v.standings.find((e) => e.id === 'p2');
  assert.equal(p1.chips, 56);
  assert.equal(p2.chips, 0);
  assert.equal(p1.chips + p2.chips + 1, 57, 'only the final reference card is stranded');
});

// ---------- hot potato ----------

test('potato: handing your pile over; last holder loses the round; fewest losses wins', () => {
  const g = makeSession(['p1', 'p2', 'p3'], { settings: { mode: 'potato', potatoRounds: 2 }, rng: lcg(6) });
  ready(g, 'p1'); ready(g, 'p2'); ready(g, 'p3');
  let v = viewOf(g, 'p1');
  assert.equal(v.mode, 'potato');
  assert.equal(v.round, 1);
  assert.equal(v.roundsTotal, 2);

  // Round 1: p1 -> p2, then p3 -> p2. p2 is stuck with all three cards.
  const handOf = (vv, id) => seatOf(vv, id).hand;
  const sharedAcross = (handA, handB) => {
    for (const card of handA) {
      const sym = card.find((x) => handB.some((c) => c.includes(x)));
      if (sym !== undefined) return sym;
    }
    assert.fail('two hands must share a symbol');
  };
  assert.equal(claim(g, 'p1', sharedAcross(handOf(v, 'p1'), handOf(v, 'p2')), 'p2'), true);
  v = viewOf(g, 'p1');
  assert.equal(seatOf(v, 'p1').hand.length, 0);
  assert.equal(seatOf(v, 'p2').hand.length, 2);
  assert.equal(claim(g, 'p3', sharedAcross(handOf(v, 'p3'), handOf(v, 'p2')), 'p2'), true);
  v = viewOf(g, 'p1');
  assert.equal(v.round, 2, 'round 2 is dealt the moment one player holds everything');
  assert.equal(seatOf(v, 'p2').losses, 1, 'p2 was stuck with all three cards');
  assert.ok(v.players.every((p) => p.hand.length === 1), 'fresh hand for round 2');

  // Round 2: p1 -> p3, then p2 -> p3. p3 is stuck.
  v = viewOf(g, 'p1');
  assert.equal(claim(g, 'p1', sharedAcross(handOf(v, 'p1'), handOf(v, 'p3')), 'p3'), true);
  v = viewOf(g, 'p1');
  assert.equal(claim(g, 'p2', sharedAcross(handOf(v, 'p2'), handOf(v, 'p3')), 'p3'), true);
  v = viewOf(g, 'p1');
  assert.equal(v.phase, 'over');
  assert.deepEqual(v.winners, ['p1'], 'p1 never lost a round');
  assert.equal(v.unit, 'losses');
  assert.equal(v.standings.find((e) => e.id === 'p2').chips, 1);
  assert.equal(v.standings.find((e) => e.id === 'p3').chips, 1);
});

// ---------- leavers ----------

test('well: a leaver\'s cards sink into the well and play continues', () => {
  const g = makeSession(['p1', 'p2', 'p3'], { settings: { mode: 'well' }, rng: lcg(8) });
  ready(g, 'p1'); ready(g, 'p2'); ready(g, 'p3');
  g.s.playerLeft('p3');
  const v = viewOf(g, 'p1');
  assert.equal(v.players.length, 2);
  assert.equal(seatOf(v, 'p1').cards, 18, 'p1 unaffected');
  // p1 can still race to victory.
  for (let i = 0; i < 40; i++) {
    const vv = viewOf(g, 'p1');
    if (vv.phase === 'over') break;
    assert.equal(claim(g, 'p1', sharedSym(seatOf(vv, 'p1').top, vv.center)), true);
  }
  assert.equal(viewOf(g, 'p1').phase, 'over');
  assert.deepEqual(viewOf(g, 'p1').winners, ['p1']);
  assert.ok(!viewOf(g, 'p1').standings.some((e) => e.id === 'p3'), 'leaver not in standings');
});

test('potato: a leaver cancels the round with no loss recorded', () => {
  const g = makeSession(['p1', 'p2', 'p3'], { settings: { mode: 'potato', potatoRounds: 2 }, rng: lcg(9) });
  ready(g, 'p1'); ready(g, 'p2'); ready(g, 'p3');
  g.s.playerLeft('p3');
  const v = viewOf(g, 'p1');
  assert.equal(v.players.length, 2, 'round re-dealt without p3');
  assert.equal(v.round, 1, 'same round number');
  assert.ok(v.players.every((p) => p.hand.length === 1), 'fresh one card each');
  assert.ok(v.players.every((p) => p.losses === 0), 'no loss recorded');
});

test('catch: a short breather separates rounds; claims pause during it', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'catch' }, rng: lcg(7), noTimer: false });
  ready(g, 'p1'); ready(g, 'p2');
  // Grab p2's card — one card left, no breather yet.
  let v = viewOf(g, 'p1');
  const p2Idx = v.periph.findIndex((e) => e.owner === 'p2');
  assert.equal(claim(g, 'p1', sharedSym(v.periph[p2Idx].card, v.center), p2Idx), true);
  v = viewOf(g, 'p1');
  assert.equal(v.breakMs, 0, 'no breather while table cards remain');
  // Grab the last card — the breather arms and claims pause.
  const lastIdx = v.periph.findIndex((e) => e.owner === 'p1');
  assert.equal(claim(g, 'p1', sharedSym(v.periph[lastIdx].card, v.center), lastIdx), true);
  v = viewOf(g, 'p1');
  assert.ok(v.breakMs > 0, 'breather armed after the last grab');
  assert.equal(v.periph.length, 0, 'the table is empty during the breather');
  assert.equal(claim(g, 'p1', 0), false, 'claims pause during the breather');
  const roundBefore = v.round;
  g.s.endBreak();
  v = viewOf(g, 'p1');
  assert.equal(v.round, roundBefore + 1, 'the breather deals the next round');
  assert.equal(v.periph.length, 2, 'fresh face-up cards dealt');
  assert.equal(v.breakMs, 0, 'breather cleared');
  // No live timer may outlive the test.
  g.s.timer.clear();
  g.s.breakUntil = 0;
});

test('potato: a short breather separates rounds', () => {
  const g = makeSession(['p1', 'p2', 'p3'], { settings: { mode: 'potato', potatoRounds: 2 }, rng: lcg(9), noTimer: false });
  ready(g, 'p1'); ready(g, 'p2'); ready(g, 'p3');
  // Each round: p1 and p3 hand their piles to p2 — only p2 holds cards, so
  // p2 loses the round.
  for (let k = 0; k < 2; k++) {
    const v = viewOf(g, 'p1');
    const sym = sharedSym(seatOf(v, 'p1').hand[0], seatOf(v, 'p2').hand[0]);
    assert.equal(claim(g, 'p1', sym, 'p2'), true);
    const v2 = viewOf(g, 'p3');
    const sym2 = sharedSym(seatOf(v2, 'p3').hand[0], seatOf(v2, 'p2').hand[0]);
    assert.equal(claim(g, 'p3', sym2, 'p2'), true);
    const v3 = viewOf(g, 'p1');
    if (k === 0) {
      assert.ok(v3.breakMs > 0, 'breather armed between potato rounds');
      g.s.endBreak();
      assert.equal(viewOf(g, 'p1').round, 2, 'the breather starts round 2');
    }
  }
  assert.ok(g.ended(), 'both rounds played — game over');
  assert.equal(g.s.standings.find((e) => e.id === 'p2').chips, 2, 'p2 lost both rounds');
});

test('catch: with two players a leaver aborts the game', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'catch' }, rng: lcg(10) });
  ready(g, 'p1'); ready(g, 'p2');
  assert.equal(claim(g, 'p1', sharedSym(viewOf(g, 'p1').periph[0].card, viewOf(g, 'p1').center), 0), true);
  g.s.playerLeft('p2');
  assert.ok(g.ended(), 'only one player left — abort called');
});

test('not enough players after a leave aborts the round', () => {
  const g = makeSession(['p1', 'p2'], { settings: { mode: 'well' }, rng: lcg(11) });
  ready(g, 'p1'); ready(g, 'p2');
  g.s.playerLeft('p2');
  assert.ok(g.ended(), 'abort called');
  assert.match(g.aborted(), /not enough players/i);
});

// ---------- over the wire ----------

test('dobble over WS: lobby lists it, settings+ready deal a potato round, claims move cards', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cid');
    const lobby = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobby.games.find((gm) => gm.id === 'dobble');
    assert.ok(meta, 'dobble listed in lobby');
    assert.equal(meta.name, 'Dobble');
    assert.equal(meta.minPlayers, 2);

    for (const cl of [a, b, c]) send(cl, { t: 'voteGame', gameId: 'dobble' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    await waitForView(a, (v) => v.phase === 'settings');
    send(a, { t: 'gameAction', action: 'setSettings', settings: { mode: 'potato', potatoRounds: 1 } });
    for (const cl of [a, b, c]) send(cl, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'play');
    const v = lastView(a.messages);
    assert.equal(v.mode, 'potato');
    assert.equal(v.roundsTotal, 1);
    const me = choice(a);
    const mine = v.players.find((p) => p.id === me);
    assert.equal(mine.hand.length, 1);
    const other = v.players.find((p) => p.id !== me);
    const sym = mine.hand[0].find((x) => other.hand.some((cd) => cd.includes(x)));
    assert.ok(sym !== undefined, 'my card shares a symbol with the other hand');
    send(a, { t: 'gameAction', action: 'claim', symbol: sym, target: other.id });
    await waitForView(b, (vv) => vv.players.find((p) => p.id === me).hand.length === 0);
    let bv = lastView(b.messages);
    assert.equal(bv.players.find((p) => p.id === other.id).hand.length, 2,
      'my pile went to the target');
    assert.equal(bv.players.find((p) => p.id === other.id).cards, 2,
      'the cards badge tracks the hand');
    // Third player finishes the round: c gifts their card too, other is stuck
    // with everything and — one round total — the game ends.
    const cid = choice(c);
    const cv = lastView(c.messages);
    const cMine = cv.players.find((p) => p.id === cid);
    const otherHand = bv.players.find((p) => p.id === other.id).hand;
    const sym2 = cMine.hand[0].find((x) => otherHand.some((cd) => cd.includes(x)));
    assert.ok(sym2 !== undefined);
    send(c, { t: 'gameAction', action: 'claim', symbol: sym2, target: other.id });
    await waitForView(a, (vv) => vv.phase === 'over');
    bv = lastView(a.messages);
    assert.deepEqual([...bv.winners].sort(), [me, cid].sort(), 'zero losses each');
    assert.equal(bv.unit, 'losses');
  } finally {
    await shutdown(s);
  }
});
