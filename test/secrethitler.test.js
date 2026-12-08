import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  create as createSH, clampSettings, DEFAULT_SETTINGS, BOARDS,
} from '../client/js/host/games/secrethitler.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, choice, send, shutdown } from './helpers.js';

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
    ...extra, // turnSeconds / voteSeconds test hooks
  };
  const s = createSH(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const ready = (s, id) => assert.equal(s.action(P(id), { action: 'ready' }), true);
const readyAll = (s, ids) => { for (const id of ids) ready(s, id); };
const act = (s, id, action, data = {}) =>
  assert.equal(s.action(P(id), { action, ...data }), true, `${id} ${action}`);

const roleOf = (s, id) => s.view(id).role;
const livingIds = (s, ids) => ids.filter((id) => s.view(id).isAlive);
const hitlerOf = (s, ids) => ids.find((id) => roleOf(s, id) === 'hitler');
// Seed the deck so hands are known — deck order is secret state, safe to poke.
const seedDeck = (s, tiles) => { s.deck = [...tiles]; s.discard = []; };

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

// Run one full government: nominate the first eligible Chancellor, everyone
// votes Ja, the President keeps `want` in play if the hand allows, and the
// Chancellor enacts the best available tile. Returns the enacted tile.
function playGovernment(s, want = null) {
  assert.equal(s.view('p1').phase, 'election');
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  assert.ok(eligible.length, 'a Chancellor candidate exists');
  // Nominate anyone but Hitler — electing him at 3+ Fascist policies ends the
  // game, which most tests don't want.
  const candidate = eligible.find((id) => roleOf(s, id) !== 'hitler') ?? eligible[0];
  act(s, pres, 'nominate', { target: candidate });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  assert.equal(s.view('p1').phase, 'legislate');
  assert.equal(s.view(pres).step, 'president');

  const hand = s.view(pres).hand;
  assert.equal(hand.length, 3);
  // Discard a tile that keeps `want` in the Chancellor's pair when possible.
  const keep = want && hand.includes(want) ? want : null;
  const discardTile = (keep ? hand.find((t) => t !== keep) : undefined) ?? hand[0];
  act(s, pres, 'discard', { tile: discardTile });

  const chan = s.view('p1').chancellorId;
  const chanHand = s.view(chan).hand;
  assert.equal(chanHand.length, 2);
  const enactTile = (want && chanHand.includes(want)) ? want : (chanHand.includes('L') ? 'L' : chanHand[0]);
  act(s, chan, 'enact', { tile: enactTile });
  return enactTile;
}

// Resolve whatever executive action is pending (tests may pre-poke targets).
function resolvePower(s, target = null) {
  assert.equal(s.view('p1').phase, 'action');
  const pres = s.view('p1').presidentId;
  const power = s.view(pres).power;
  if (power === 'peek') {
    assert.equal(s.view(pres).peek.length, 3);
    act(s, pres, 'peekDone');
    return 'peek';
  }
  if (power === 'investigate') {
    const t = target || s.living().find((id) => id !== pres && !s.investigated.has(id));
    act(s, pres, 'powerTarget', { target: t });
    return 'investigate';
  }
  if (power === 'special') {
    const t = target || s.living().find((id) => id !== pres);
    act(s, pres, 'powerTarget', { target: t });
    return 'special';
  }
  if (power === 'execute') {
    // Prefer a quiet execution — killing Hitler ends the game.
    const t = target || s.living().find((id) => id !== pres && !s.fascists.has(id))
      || s.living().find((id) => id !== pres);
    act(s, pres, 'powerTarget', { target: t });
    return 'execute';
  }
  const t = target || s.living().find((id) => id !== pres);
  act(s, pres, 'powerTarget', { target: t });
  return 'execute';
}

test('clampSettings: timers clamped, junk dropped', () => {
  assert.deepEqual(clampSettings({ voteSeconds: -5 }), { voteSeconds: 0 });
  assert.deepEqual(clampSettings({ voteSeconds: 999 }), { voteSeconds: 240 });
  assert.deepEqual(clampSettings({ turnSeconds: 7 }), { turnSeconds: 7 });
  assert.deepEqual(clampSettings({ nonsense: 'x' }), {});
  assert.deepEqual(DEFAULT_SETTINGS, { voteSeconds: 60, turnSeconds: 90 });
  assert.deepEqual(BOARDS[5], [null, null, 'peek', 'execute', 'execute']);
  assert.deepEqual(BOARDS[7], [null, 'investigate', 'special', 'execute', 'execute']);
  assert.deepEqual(BOARDS[9], ['investigate', 'investigate', 'special', 'execute', 'execute']);
});

test('secrethitler: ready gate deals roles; team knowledge is private', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  assert.equal(s.view('p1').phase, 'settings');
  assert.equal(s.view('p1').game, 'secrethitler');
  assert.equal('role' in s.view('p1'), false, 'no roles before the deal');

  ready(s, 'p1');
  assert.equal(s.view('p2').phase, 'settings', 'one ready is not enough');
  readyAll(s, ['p2', 'p3', 'p4', 'p5']);

  // 5 players: 1 Hitler, 1 Fascist, 3 Liberals; the election is live.
  const roles = ids.map((id) => roleOf(s, id)).sort();
  assert.deepEqual(roles, ['fascist', 'hitler', 'liberal', 'liberal', 'liberal'].sort());
  assert.equal(s.view('p1').phase, 'election');
  assert.equal(s.view('p1').round, 1);
  assert.ok(s.view('p1').presidentId, 'a Presidential Candidate exists');

  // At 5 players Hitler and the Fascist see each other; Liberals see nobody.
  const hitler = hitlerOf(s, ids);
  const fascist = ids.find((id) => roleOf(s, id) === 'fascist');
  assert.deepEqual(s.view(hitler).fascistTeam, [...s.fascists]);
  assert.deepEqual(s.view(fascist).fascistTeam, [...s.fascists]);
  assert.deepEqual([...s.fascists].sort(), [hitler, fascist].sort());
  for (const id of ids.filter((x) => x !== hitler && x !== fascist)) {
    assert.equal('fascistTeam' in s.view(id), false, 'liberals never see the team list');
    assert.equal(s.view(id).role, 'liberal');
  }
});

test('secrethitler: at 7+ players the Fascists know Hitler but Hitler knows nobody', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  const hitler = hitlerOf(s, ids);
  const fascists = ids.filter((id) => roleOf(s, id) === 'fascist');
  assert.equal(fascists.length, 2, '7 players deal two Fascists');
  for (const f of fascists) {
    assert.deepEqual(s.view(f).fascistTeam, [...s.fascists], 'fascists see the whole team');
    assert.ok(s.view(f).fascistTeam.includes(hitler));
  }
  assert.equal('fascistTeam' in s.view(hitler), false, 'Hitler is blind to his allies');
  for (const id of ids.filter((x) => !s.fascists.has(x))) {
    assert.equal('fascistTeam' in s.view(id), false);
  }
});

test('secrethitler: a full government passes a policy; hands are private', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['L', 'L', 'F', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);

  const enacted = playGovernment(s, 'L');
  assert.equal(enacted, 'L', 'the seeded hand lets the table enact Liberal');
  const v = s.view('p1');
  assert.equal(v.liberal, 1);
  assert.equal(v.fascist, 0);
  assert.equal(v.tracker, 0, 'a face-up policy resets the tracker');
  assert.equal(v.phase, 'election');
  assert.equal(v.round, 2, 'the presidency moves on');
  assert.notEqual(v.presidentId, s.view(ids[0]).presidentId === v.presidentId ? null : v.presidentId);
  assert.equal(v.discardCount, 2, 'the discarded tile + the Chancellor\'s discard are hidden');

  // Hands existed only for their holders: no hand/peek fields in this phase.
  for (const id of ids) assert.equal('hand' in s.view(id), false);
});

test('secrethitler: term limits block the last elected pair (both at 7+)', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  const electedPres = s.view('p1').presidentId;
  playGovernment(s, 'L');
  const v = s.view('p1');
  assert.equal(v.lastPresident, electedPres);
  const newPres = v.presidentId;
  const eligible = s.view(newPres).eligible;
  assert.equal(eligible.includes(v.lastPresident), false, 'last President term-limited');
  assert.equal(eligible.includes(v.lastChancellor), false, 'last Chancellor term-limited');
  assert.equal(eligible.includes(newPres), false, 'never yourself');
});

test('secrethitler: at five living players only the last Chancellor is term-limited', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  const electedPres = s.view('p1').presidentId;
  playGovernment(s, 'L');
  const v = s.view('p1');
  assert.equal(v.lastPresident, electedPres);
  const eligible = s.view(v.presidentId).eligible;
  assert.equal(eligible.includes(v.lastChancellor), false, 'last Chancellor still term-limited');
  assert.equal(eligible.includes(v.lastPresident), true, 'last President may run again at 5 living');
});

test('secrethitler: rejected governments advance the tracker; chaos enacts the top tile', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);

  const failElection = () => {
    const pres = s.view('p1').presidentId;
    const eligible = s.view(pres).eligible;
    act(s, pres, 'nominate', { target: eligible[0] });
    for (const id of s.living()) act(s, id, 'vote', { vote: 'nein' });
  };

  failElection();
  assert.equal(s.view('p1').tracker, 1);
  assert.equal(s.view('p1').phase, 'election');
  failElection();
  assert.equal(s.view('p1').tracker, 2);
  failElection();

  const v = s.view('p1');
  assert.equal(v.tracker, 0, 'chaos resets the tracker');
  assert.equal(v.fascist, 1, 'the top tile was Fascist');
  assert.equal(v.lastPresident, null, 'term limits are forgotten');
  assert.equal(v.lastChancellor, null);
  assert.equal(v.phase, 'election', 'a chaos policy grants no power');
  assert.ok(v.log.some((l) => l.includes('Chaos')));
});

test('secrethitler: electing Hitler after three Fascist policies ends the game', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s, ended } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  // Six Fascist tiles on top: three rounds pass three Fascist policies
  // (each round burns three tiles from the deck).
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  for (let i = 0; i < 3; i++) {
    const tile = playGovernment(s, 'F');
    assert.equal(tile, 'F');
    if (s.view('p1').phase === 'action') resolvePower(s); // F3 peeks on the 5p board
    assert.equal(s.view('p1').phase, 'election');
  }
  assert.equal(s.view('p1').fascist, 3);

  // Now elect Hitler as Chancellor.
  const hitler = hitlerOf(s, ids);
  const pres = s.view('p1').presidentId;
  assert.notEqual(pres, hitler, 'the seeded rng keeps Hitler off the presidency here');
  act(s, pres, 'nominate', { target: hitler });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'fascist');
  assert.equal(v.result.reason, 'hitlerElected');
  assert.deepEqual(v.result.winners, [...s.fascists]);
  assert.equal(ended(), true);
});

test('secrethitler: electing Hitler before three Fascist policies is survivable', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  const hitler = hitlerOf(s, ids);
  const pres = s.view('p1').presidentId;
  if (pres === hitler) return; // seeded deal put Hitler up first — skip this run
  act(s, pres, 'nominate', { target: hitler });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  assert.equal(s.view('p1').phase, 'legislate', 'the government is elected');
  const v = s.view('p1');
  assert.equal(v.log.some((l) => l.includes('not Hitler')), false, 'no reveal below 3 Fascist policies');
  // The session plays out and the game continues.
  const hand = v.hand ?? s.view(pres).hand;
  act(s, pres, 'discard', { tile: hand[0] });
  act(s, hitler, 'enact', { tile: s.view(hitler).hand[0] });
  assert.equal(s.view('p1').phase, 'election');
});

test('secrethitler: Policy Peek shows the top three tiles to the President only', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'F', 'F', 'L', 'L', 'L', 'L', 'L']);
  assert.equal(playGovernment(s, 'F'), 'F'); // F1 — no power
  assert.equal(playGovernment(s, 'F'), 'F'); // F2 — no power
  assert.equal(playGovernment(s, 'F'), 'F'); // F3 — peek!
  assert.equal(s.view('p1').phase, 'action');
  const pres = s.view('p1').presidentId;
  const pv = s.view(pres);
  assert.equal(pv.power, 'peek');
  assert.deepEqual(pv.peek, ['L', 'F', 'F'], 'top three in order');
  for (const id of ids.filter((x) => x !== pres)) {
    assert.equal('peek' in s.view(id), false, 'the peek never leaks');
  }
  const deckTop = s.deck[0];
  act(s, pres, 'peekDone');
  assert.equal(s.deck[0], deckTop, 'the tiles go back untouched');
  assert.equal(s.view('p1').phase, 'election');
});

test('secrethitler: Investigate Loyalty reveals party, never the role; nobody twice', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  assert.equal(playGovernment(s, 'F'), 'F'); // F1 — investigate (9p board)
  assert.equal(s.view('p1').phase, 'action');
  let pres = s.view('p1').presidentId;
  assert.equal(s.view(pres).power, 'investigate');
  const hitler = hitlerOf(s, ids);
  // Prefer investigating Hitler — his Party Membership card reads Fascist.
  const firstTarget = hitler !== pres ? hitler
    : ids.find((id) => id !== pres && s.fascists.has(id))
    ?? ids.find((id) => id !== pres && !s.fascists.has(id));
  act(s, pres, 'powerTarget', { target: firstTarget });

  const pv = s.view(pres);
  assert.deepEqual(pv.investigations, [{ name: firstTarget.toUpperCase(), party: 'fascist' }],
    'Hitler\'s Party Membership card reads Fascist');
  for (const id of ids.filter((x) => x !== pres)) {
    assert.equal('investigations' in s.view(id), false, 'results never leak');
  }
  assert.equal(s.view('p1').phase, 'election');

  // F2 investigates again — a different President, a fresh target.
  assert.equal(playGovernment(s, 'F'), 'F');
  assert.equal(s.view('p1').phase, 'action');
  pres = s.view('p1').presidentId;
  assert.equal(s.action(P(pres), { action: 'powerTarget', target: firstTarget }), false,
    'nobody is investigated twice in one game');
  const liberal = ids.find((id) => id !== pres && !s.fascists.has(id) && id !== firstTarget);
  act(s, pres, 'powerTarget', { target: liberal });
  const mine = s.view(pres).investigations;
  assert.deepEqual(mine[mine.length - 1], { name: liberal.toUpperCase(), party: 'liberal' });
  assert.equal(s.view('p1').phase, 'election');
});

test('secrethitler: Special Election hands the presidency over and takes it back', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  assert.equal(playGovernment(s, 'F'), 'F'); // F1
  assert.equal(playGovernment(s, 'F'), 'F'); // F2 — investigate
  resolvePower(s);
  assert.equal(playGovernment(s, 'F'), 'F'); // F3 — special election
  const anchor = s.view('p1').presidentId;
  const chosen = s.living().find((id) => id !== anchor);
  act(s, anchor, 'powerTarget', { target: chosen });
  const v = s.view('p1');
  assert.equal(v.phase, 'election');
  assert.equal(v.presidentId, chosen, 'the special candidate holds the placard');
  assert.equal(v.log.some((l) => l.includes('Special Election')), true);

  // The special President's election fails: the placard returns left of the
  // President who called the Special Election, not left of the special one.
  const eligible = s.view(chosen).eligible;
  act(s, chosen, 'nominate', { target: eligible[0] });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'nein' });
  assert.equal(s.view('p1').phase, 'election');
  assert.equal(s.view('p1').presidentId, s.nextInRotation(anchor), 'back to the normal rotation');
});

test('secrethitler: Execution kills quietly, unless it kills Hitler', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L', 'L', 'L', 'L']);
  assert.equal(playGovernment(s, 'F'), 'F'); // F1
  assert.equal(playGovernment(s, 'F'), 'F'); // F2
  assert.equal(playGovernment(s, 'F'), 'F'); // F3 — peek
  resolvePower(s);
  assert.equal(playGovernment(s, 'F'), 'F'); // F4 — execution
  const pres = s.view('p1').presidentId;
  const hitler = hitlerOf(s, ids);
  // Poke the presidency onto a Liberal so the test can aim at Hitler.
  const liberal = ids.find((id) => !s.fascists.has(id));
  s.presidentId = liberal;
  s.power = 'execute';
  s.phase = 'action';
  act(s, liberal, 'powerTarget', { target: hitler });
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'liberal');
  assert.equal(v.result.reason, 'hitlerKilled');
  assert.equal(v.log.some((l) => l.includes('executed') && l.includes(hitler.toUpperCase())), true);
});

test('secrethitler: a quiet Execution reveals nothing about the victim', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L', 'L', 'L', 'L']);
  for (let i = 0; i < 3; i++) {
    assert.equal(playGovernment(s, 'F'), 'F');
    if (s.view('p1').phase === 'action') resolvePower(s);
  }
  assert.equal(playGovernment(s, 'F'), 'F'); // F4 — execution
  const pres = s.view('p1').presidentId;
  const victim = s.living().find((id) => id !== pres && !s.fascists.has(id));
  act(s, pres, 'powerTarget', { target: victim });
  const v = s.view('p1');
  assert.equal(v.phase, 'election', 'the game goes on');
  assert.equal(v.players.find((p) => p.id === victim).dead, true);
  assert.equal(v.log.some((l) => l.includes('executed') && l.includes('Liberal')), false,
    'the table never learns the victim\'s party');
});

test('secrethitler: the Veto Power discards the agenda and advances the tracker', () => {
  // 9 players: the two executions along the way can't thin the table enough
  // to force a Hitler nomination before the veto comes up.
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L']);
  for (let i = 0; i < 4; i++) {
    assert.equal(playGovernment(s, 'F'), 'F');
    if (s.view('p1').phase === 'action') resolvePower(s);
  }
  assert.equal(s.view('p1').fascist, 4);
  assert.equal(s.view('p1').vetoUnlocked, false);

  // F5: execution + veto. Use the execution, then veto the next agenda.
  assert.equal(playGovernment(s, 'F'), 'F');
  assert.equal(s.view('p1').phase, 'action');
  resolvePower(s); // the F5 execution
  assert.equal(s.view('p1').vetoUnlocked, true);
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  const candidate = eligible.find((id) => roleOf(s, id) !== 'hitler') ?? eligible[0];
  act(s, pres, 'nominate', { target: candidate });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  const hand = s.view(pres).hand;
  act(s, pres, 'discard', { tile: hand[0] });
  const afterPresDiscard = s.view('p1').discardCount;
  const chan = s.view('p1').chancellorId;
  assert.equal(s.view(chan).canVeto, true, 'the Chancellor may propose a veto');
  act(s, chan, 'veto');
  assert.equal(s.view('p1').step, 'vetoAnswer');
  act(s, pres, 'vetoAnswer', { accept: true });
  const v = s.view('p1');
  assert.equal(v.phase, 'election');
  assert.equal(v.tracker, 1, 'a veto is an inactive government');
  assert.equal(v.discardCount, afterPresDiscard + 2, 'both policies went to the discard');
  assert.ok(v.log.some((l) => l.includes('vetoed')));
});

test('secrethitler: refusing the veto forces an enactment', () => {
  // 9 players again — executions must not thin the table into a Hitler nom.
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L']);
  for (let i = 0; i < 4; i++) {
    assert.equal(playGovernment(s, 'F'), 'F');
    if (s.view('p1').phase === 'action') resolvePower(s);
  }
  assert.equal(playGovernment(s, 'F'), 'F'); // F5
  resolvePower(s);
  assert.equal(s.view('p1').vetoUnlocked, true);

  // Fresh Liberal deck so the vetoed/enacted agendas stay predictable.
  seedDeck(s, Array(17).fill('L'));
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  const candidate = eligible.find((id) => roleOf(s, id) !== 'hitler') ?? eligible[0];
  act(s, pres, 'nominate', { target: candidate });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  const hand = s.view(pres).hand;
  act(s, pres, 'discard', { tile: hand[0] });
  const chan = s.view('p1').chancellorId;
  assert.equal(s.view(chan).canVeto, true, 'the Chancellor may propose a veto');
  act(s, chan, 'veto');
  assert.equal(s.view('p1').step, 'vetoAnswer');
  act(s, pres, 'vetoAnswer', { accept: false });
  const v = s.view('p1');
  assert.ok(v.log.some((l) => l.includes('refused the veto')));
  // The Chancellor must now enact one of their two tiles.
  assert.equal(s.view(chan).canVeto, false, 'one veto offer per agenda');
  assert.equal(s.view(chan).step, 'chancellor');
  const chanHand = s.view(chan).hand;
  assert.equal(chanHand.length, 2);
  act(s, chan, 'enact', { tile: chanHand[0] });
  assert.equal(['election', 'action'].includes(s.view('p1').phase), true,
    'the policy was enacted and the game moves on');
});

test('secrethitler: five Liberal policies win the game', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s, ended } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, Array(17).fill('L'));
  let guard = 0;
  while (s.view('p1').phase !== 'over' && guard++ < 8) {
    assert.equal(playGovernment(s, 'L'), 'L');
  }
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'liberal');
  assert.equal(v.result.reason, 'policies');
  assert.equal(v.liberal, 5);
  assert.equal(ended(), true);
});

test('secrethitler: ballot timer, silence counts Nein and fails the election', async () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0, voteSeconds: 0.2 });
  readyAll(s, ids);
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  act(s, pres, 'nominate', { target: eligible[0] });
  // Only one ballot arrives; the timer resolves the rest as Nein.
  act(s, ids.find((id) => id !== pres), 'vote', { vote: 'ja' });
  const v = await until(() => (s.view('p1').phase === 'election' && s.view('p1').tracker === 1 ? s.view('p1') : null));
  assert.ok(v.log.some((l) => l.includes('silent')), 'the log shows who stayed silent');
  assert.ok(v.log.some((l) => l.includes('failed')));
});

test('secrethitler: decision timer, a stalled President fails the election', async () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0, turnSeconds: 0.2 });
  readyAll(s, ids);
  assert.equal(s.view('p1').phase, 'election');
  const v = await until(() => (s.view('p1').tracker === 1 ? s.view('p1') : null));
  assert.ok(v.log.some((l) => l.includes('did not nominate')));
});

test('secrethitler: decision timer, a stalled President discards automatically', async () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0, turnSeconds: 0.2, voteSeconds: 0.2 });
  readyAll(s, ids);
  seedDeck(s, ['L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  act(s, pres, 'nominate', { target: eligible[0] });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  assert.equal(s.view('p1').phase, 'legislate');
  // Nobody discards — the timer plays the first tile for the President, then
  // the Chancellor stalls too and the first tile is enacted.
  const v = await until(() => (s.view('p1').phase === 'election' && s.view('p1').round === 2 ? s.view('p1') : null));
  assert.ok(v.log.some((l) => l.includes('hesitated')));
  assert.equal(v.liberal + v.fascist, 1);
});

test('secrethitler: Hitler leaving hands the Liberals the win', () => {
  const roster = ['p1', 'p2', 'p3', 'p4', 'p5'].map(P);
  const { s, ended } = makeSession(roster, { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
  const hitler = hitlerOf(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
  s.playerLeft(hitler);
  const v = s.view('p1');
  assert.equal(v.phase, 'over');
  assert.equal(v.result.winner, 'liberal');
  assert.equal(v.result.reason, 'fled');
  assert.equal(ended(), true);
});

test('secrethitler: a candidate leaving mid-vote voids the election cleanly', () => {
  const roster = ['p1', 'p2', 'p3', 'p4', 'p5'].map(P);
  const { s } = makeSession(roster, { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
  seedDeck(s, ['L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  // Nominate (and later oust) an ordinary Liberal — Hitler or the Fascist
  // leaving would end the game by flight instead.
  const candidate = eligible.find((id) => roleOf(s, id) === 'liberal');
  assert.ok(candidate, 'a Liberal candidate exists');
  act(s, pres, 'nominate', { target: candidate });
  assert.equal(s.view('p1').phase, 'vote');
  const trackerBefore = s.view('p1').tracker;
  s.playerLeft(candidate); // the Chancellor candidate walks out
  const v = s.view('p1');
  assert.equal(v.phase, 'election');
  assert.equal(v.tracker, trackerBefore, 'a void election costs no tracker');
  assert.notEqual(v.presidentId, pres, 'the presidency moves on');
  assert.ok(v.log.some((l) => l.includes('void')));
});

test('secrethitler: a legislator leaving collapses the session, tiles unseen', () => {
  const roster = ['p1', 'p2', 'p3', 'p4', 'p5'].map(P);
  const { s } = makeSession(roster, { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3', 'p4', 'p5']);
  seedDeck(s, ['L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  const pres = s.view('p1').presidentId;
  const eligible = s.view(pres).eligible;
  const candidate = eligible.find((id) => roleOf(s, id) === 'liberal');
  assert.ok(candidate, 'a Liberal candidate exists');
  act(s, pres, 'nominate', { target: candidate });
  for (const id of s.living()) act(s, id, 'vote', { vote: 'ja' });
  assert.equal(s.view('p1').phase, 'legislate');
  const deckBefore = s.deck.length;
  s.playerLeft(s.view('p1').chancellorId);
  const v = s.view('p1');
  assert.equal(v.phase, 'election');
  assert.equal(s.deck.length, deckBefore + 3, 'the drawn tiles went back to the deck');
  assert.equal(s.presHand, null);
  assert.equal(s.chanHand, null);
});

test('secrethitler: the President leaving mid-action loses the power', () => {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const { s } = makeSession(ids.map(P), { rng: () => 0 });
  readyAll(s, ids);
  seedDeck(s, ['F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'F', 'L', 'L', 'L', 'L', 'L', 'L', 'L', 'L']);
  assert.equal(playGovernment(s, 'F'), 'F');
  assert.equal(playGovernment(s, 'F'), 'F');
  assert.equal(playGovernment(s, 'F'), 'F'); // F3 — peek
  assert.equal(s.view('p1').phase, 'action');
  // Make sure the departing President is a Liberal — a Fascist President
  // leaving would end the game by flight instead.
  const pres = s.view('p1').presidentId;
  if (!s.fascists.has(pres)) {
    s.presidentId = ids.find((id) => !s.fascists.has(id));
  }
  s.playerLeft(s.view('p1').presidentId);
  const v = s.view('p1');
  assert.equal(v.phase, 'election', 'the power died with its President');
  assert.equal(v.power ?? null, undefined ?? null, 'no pending power in the view');
});

// ---------- WS integration test ----------

// Drive a full game over the loopback protocol: nominate the first eligible
// Chancellor, vote Ja, enact the best tile available, resolve powers sensibly.
// The game ends one way or another — this validates the whole message path.
test('secrethitler over WS: lobby meta, full game to a result', async () => {
  const s = await makeRoom();
  try {
    const clients = [];
    for (const name of ['Ann', 'Bob', 'Cyd', 'Dee', 'Eve']) clients.push(await join(s, name));
    const [a] = clients;

    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const meta = lobbyA.games.find((g) => g.id === 'secrethitler');
    assert.ok(meta, 'secrethitler listed in the lobby');
    assert.equal(meta.name, 'Secret Hitler');
    assert.equal(meta.category, 'social');
    assert.equal(meta.minPlayers, 5);
    assert.equal(meta.maxPlayers, 10);

    for (const cl of clients) send(cl, { t: 'voteGame', gameId: 'secrethitler' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'secrethitler');

    // The table readies up before the deal.
    for (const cl of clients) send(cl, { t: 'gameAction', action: 'ready' });
    await waitForView(a, (v) => v.phase === 'election');

    // Roles are private: every client has one, Liberals get no team list.
    const roleOf = (cl) => lastView(cl.messages).role;
    assert.ok(clients.every((cl) => ['liberal', 'fascist', 'hitler'].includes(roleOf(cl))));
    const teamViews = clients.filter((cl) => Array.isArray(lastView(cl.messages).fascistTeam));
    assert.equal(teamViews.length, 2, 'at 5 players exactly Hitler + the Fascist see the team');

    let guard = 0;
    for (;;) {
      const view = lastView(a.messages);
      assert.ok(view, 'a game view exists');
      if (view.phase === 'over') break;
      assert.ok(guard++ < 80, 'the game terminated');
      const ids = clients.map(choice);
      const byId = (id) => clients[ids.indexOf(id)];
      const living = view.players.filter((p) => !p.dead).map((p) => p.id);

      if (view.phase === 'election') {
        const pres = byId(view.presidentId);
        const pv = lastView(pres.messages);
        const eligible = pv.eligible;
        assert.ok(eligible?.length, 'a candidate exists');
        send(pres, { t: 'gameAction', action: 'nominate', target: eligible[0] });
      } else if (view.phase === 'vote') {
        for (const cl of clients) {
          if (living.includes(choice(cl))) send(cl, { t: 'gameAction', action: 'vote', vote: 'ja' });
        }
      } else if (view.phase === 'legislate') {
        const pv = lastView(a.messages);
        if (pv.step === 'president') {
          const pres = byId(view.presidentId);
          const hand = lastView(pres.messages).hand;
          assert.equal(hand?.length, 3);
          const keep = hand.includes('L') ? 'L' : null;
          send(pres, { t: 'gameAction', action: 'discard', tile: (keep ? hand.find((t) => t !== keep) : undefined) ?? hand[0] });
        } else if (pv.step === 'chancellor') {
          const chan = byId(view.chancellorId);
          const hand = lastView(chan.messages).hand;
          assert.equal(hand?.length, 2);
          const tile = hand.includes('L') ? 'L' : hand[0];
          send(chan, { t: 'gameAction', action: 'enact', tile });
        } else {
          send(byId(view.presidentId), { t: 'gameAction', action: 'vetoAnswer', accept: true });
        }
      } else if (view.phase === 'action') {
        const pres = byId(view.presidentId);
        const pv = lastView(pres.messages);
        if (pv.power === 'peek') send(pres, { t: 'gameAction', action: 'peekDone' });
        else {
          const target = living.find((id) => id !== view.presidentId);
          send(pres, { t: 'gameAction', action: 'powerTarget', target });
        }
      }
      await waitForView(a, (v) => v !== view);
    }

    const over = lastView(a.messages);
    assert.ok(['liberal', 'fascist'].includes(over.result.winner));
    assert.ok(over.result.roles && Object.keys(over.result.roles).length === 5, 'all roles revealed');
    await waitFor(a.messages, (m) => m.t === 'gameOver' && m.aborted === false);
  } finally {
    await shutdown(s);
  }
});

// ---------- migration: the ballot timer survives a host hand-off ----------

// Drive a game into the vote phase and return { s, ids }.
function votePhase({ voteSeconds = 90 } = {}) {
  const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
  const h = makeSession(ids.map(P), { rng: () => 0, voteSeconds });
  readyAll(h.s, ids);
  assert.equal(h.s.view('p1').phase, 'election');
  const pres = h.s.view('p1').presidentId;
  const candidate = h.s.view(pres).eligible[0];
  act(h.s, pres, 'nominate', { target: candidate });
  assert.equal(h.s.view('p1').phase, 'vote');
  return { ...h, ids };
}

// Fresh session from a snapshot, the hand-off path (restoreSession + resume).
function restoreFrom(snap, extra = {}) {
  const players = ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({ id, name: id.toUpperCase(), color: '#ffffff' }));
  const s2 = createSH({
    players: () => players,
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => {},
    abort: () => {},
    restore: { v: 1, game: 'secrethitler', state: snap, quitVotes: [] },
    ...extra,
  });
  return s2;
}

test('secrethitler migration: mid-vote hand-off re-arms the ballot timer', () => {
  const { s, voteSeconds } = votePhase();
  const snap = s.snapshot();
  const s2 = restoreFrom(snap, { voteSeconds });
  assert.equal(s2.phase, 'vote', 'vote phase restored');
  s2.resume();
  assert.ok(s2.voteTimer.handle, 'the ballot clock is armed again');
  assert.ok(Math.abs(s2.voteTimer.deadline - s.voteTimer.deadline) < 1000, 'deadline preserved across the migration');
  assert.equal(s2.turnTimer.deadline, 0, 'the cleared turn timer no longer carries a stale deadline');
  s.voteTimer.clear();
  s2.voteTimer.clear();
});

test('secrethitler migration: a ballot that expired mid-migration resolves immediately', async () => {
  const { s, voteSeconds } = votePhase();
  const snap = s.snapshot();
  const s2 = restoreFrom(snap, { voteSeconds });
  s2.voteTimer.deadline = Date.now() - 1000; // expired while the host was gone
  assert.doesNotThrow(() => s2.resume());
  await until(() => (s2.phase !== 'vote' ? s2.phase : null));
  assert.notEqual(s2.phase, 'vote', 'silence counted Nein — the election resolved');
  s.voteTimer.clear();
  s2.turnTimer.clear();
  s2.voteTimer.clear();
});

test('secrethitler migration: timer-less vote (voteSeconds 0) stays timer-less', () => {
  const { s } = votePhase({ voteSeconds: 0 });
  assert.equal(s.voteTimer.deadline, 0);
  const snap = s.snapshot();
  const s2 = restoreFrom(snap, { voteSeconds: 0 });
  s2.resume();
  assert.equal(s2.phase, 'vote');
  assert.equal(s2.voteTimer.handle, null, 'no timer before or after migration');
  assert.equal(s2.voteTimer.deadline, 0);
});
