// Session persistence + migration tests.
//
// Layer 1: every game's state must survive a snapshot -> restore round trip
// byte-for-byte (deterministic, noTimer contexts).
// Layer 2: the manager/host hand-off path restores a live round end-to-end.
// Layer 3: identity tombstones survive a host hand-off in the relay store,
// and a dropped player's ghost inbox is cleaned up.
//
// The loopback hosts here get the real store callbacks pointed at an
// in-memory FakeStore — host.js writes tombstones/checkpoints with paths
// relative to rooms/<code>/, so the test tree mirrors production shape.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GAMES } from '../client/js/host/games/registry.js';
import { startHost } from '../client/js/host/host.js';
import { snapshotSession, restoreSession } from '../client/js/host/session-snapshot.js';
import { GameTimer, ReadyGate } from '../client/js/host/games/shared.js';
import { FakeStore, FakeClient } from './fake-rtdb.js';

// ---------- layer 1: per-game snapshot round trips ----------

test('sweep: every game snapshot survives a restore round trip', async (t) => {
  for (const [gameId, mod] of GAMES) {
    await t.test(`game: ${gameId}`, () => {
      const roster = [
        { id: 'p1', name: 'Ann', color: '#111111' },
        { id: 'p2', name: 'Bob', color: '#222222' },
        { id: 'p3', name: 'Cara', color: '#333333' },
      ];
      const ctx = {
        noTimer: true, // deterministic: no live clocks during the round trip
        players: () => roster,
        sendTo: () => {},
        broadcast: () => {},
        sendViews: () => {},
        end: () => {},
        abort: () => {},
      };
      const s1 = mod.create(ctx);
      s1.start();
      const snap1 = s1.snapshot();
      assert.ok(snap1 && typeof snap1 === 'object', 'snapshot produced');

      const s2 = mod.create({ ...ctx, restore: { v: 1, game: gameId, state: snap1, quitVotes: [] } });
      s2.resume?.();
      const snap2 = s2.snapshot();
      assert.deepEqual(snap2, snap1, 'snapshot is idempotent across restore');

      for (const p of roster) {
        assert.deepEqual(s2.view(p.id), s1.view(p.id), `view restored for ${p.id}`);
      }
    });
  }
});

test('session-snapshot: Maps, Sets, gates and timers round-trip', () => {
  const state = {
    m: new Map([['p1', { a: 1 }], ['p2', [1, 2]]]),
    s: new Set(['x', 'y']),
    gate: new ReadyGate(),
    timer: new GameTimer(),
    nested: { deep: [{ ok: true }] },
    fn: () => {}, // dropped
  };
  state.gate.toggle('p1');
  state.timer.deadline = Date.now() + 5000;
  const out = snapshotSession({ ...state, ctx: { players: () => [] } });
  assert.equal(out.fn, undefined, 'functions dropped');
  assert.equal(out.ctx, undefined, 'ctx dropped');
  const restored = {};
  restoreSession(restored, out);
  assert.deepEqual([...restored.m.entries()], [...state.m.entries()]);
  assert.deepEqual([...restored.s.values()], [...state.s.values()]);
  assert.ok(restored.gate instanceof ReadyGate);
  assert.ok(restored.gate.isReady('p1'));
  assert.ok(restored.timer instanceof GameTimer);
  assert.equal(restored.timer.deadline, state.timer.deadline);
  assert.deepEqual(restored.nested, state.nested);
});

// ---------- loopback host with the relay store attached ----------

async function makeStoredRoom() {
  const store = new FakeStore();
  const client = new FakeClient(store);
  const core = await startHost({
    name: 'Host',
    clientId: 'client-host-00000001',
    joinAsPlayer: false,
    presenceGraceMs: 0, // close() is a real departure in the loopback
    store,
    sendTo: () => {},
    onMessage: () => {},
    pingPeer: async () => 1,
  });
  core._peerN = 0;
  const joinClient = (name, clientId) => {
    const peerId = 'peer-' + (++core._peerN);
    core.handleRemote(peerId, { t: 'hello', name, clientId });
    const id = core.room.roster().find((p) => p.name === name).id;
    return { peerId, clientId, id };
  };
  return { store, client, core, joinClient };
}

// ---------- layer 2: live hand-off restores the running round ----------

test('hand-off restores a live uno hand mid-game', async () => {
  const s = await makeStoredRoom();
  const a = s.joinClient('Ann', 'client-aaaaaaaaaaaa');
  const b = s.joinClient('Bob', 'client-bbbbbbbbbbbb');
  const c = s.joinClient('Cara', 'client-cccccccccccc');
  for (const p of [a, b, c]) s.core.handleRemote(p.peerId, { t: 'voteGame', gameId: 'uno' });
  assert.equal(s.core.games.phase, 'game', 'uno started');
  // uno's settings phase: everyone readies up before the deal.
  for (const p of [a, b, c]) s.core.handleRemote(p.peerId, { t: 'gameAction', action: 'ready' });
  // Whoever leads plays a playable card so the hand is genuinely mid-game.
  const ann = s.core.games.session;
  assert.equal(ann.phase, 'play', 'uno is in play');
  const actor = [a, b, c].find((p) => p.id === ann.turn);
  const hand = ann.hands.get(ann.turn);
  const top = ann.topCard();
  const card =
    hand.find((k) => k === top) ??
    hand.find((k) => k[0] === ann.activeColor && k[0] !== 'W') ??
    hand.find((k) => top && k[1] === top[1] && k[0] !== 'W') ??
    hand.find((k) => k === 'W');
  if (card) {
    s.core.handleRemote(actor.peerId, { t: 'gameAction', action: 'play', card, color: card[0] === 'W' ? 'R' : undefined });
  } else {
    s.core.handleRemote(actor.peerId, { t: 'gameAction', action: 'draw' });
    s.core.handleRemote(actor.peerId, { t: 'gameAction', action: 'pass' });
  }

  const ids = [b.id, c.id];
  const oldViews = ids.map((id) => JSON.stringify(s.core.games.session.view(id)));
  // Departure flush (what a pagehide does): the host leaves the SESSION,
  // then the snapshot carries post-departure state with hostGone: true.
  s.core.checkpointNow();
  const snap = s.store.get('session');
  assert.ok(snap, 'migration snapshot captured');
  assert.equal(snap.hostGone, true, 'departure folded into the snapshot');
  const postDepartureViews = ids.map((id) => JSON.stringify(s.core.games.session.view(id)));

  const core2 = await startHost({
    name: 'Bob',
    clientId: 'client-bbbbbbbbbbbb',
    joinAsPlayer: true,
    adopt: {
      selfId: b.id,
      oldHostId: a.id,
      oldHostName: 'Ann',
      players: s.core.room.roster(),
      chat: [],
      phase: 'game',
      hadGame: true,
      votes: {},
      oldHostPeerId: a.peerId,
      departed: {},
      session: snap,
    },
    sendTo: () => {},
    onMessage: () => {},
    pingPeer: async () => 1,
  });
  assert.equal(core2.games.phase, 'game', 'round continued, not cancelled');
  assert.equal(core2.games.session.phase, ann.phase, 'session phase restored');
  for (const [i, id] of ids.entries()) {
    assert.equal(JSON.stringify(core2.games.session.view(id)), postDepartureViews[i], `view identical after migration for ${id}`);
  }
});

// ---------- layer 3: tombstones + litter ----------

test('tombstones mirror to the relay and survive a hand-off', async () => {
  const s = await makeStoredRoom();
  const a = s.joinClient('Ann', 'client-aaaaaaaaaaaa');
  const b = s.joinClient('Bob', 'client-bbbbbbbbbbbb');
  s.core.room.addWins([b.id]); // Bob has a win to remember

  // Bob's tab dies -> immediate drop (grace 0) -> tombstone written.
  s.core.peerLeft(b.peerId);
  const tombstone = s.store.get(`departed/${b.clientId}`);
  assert.ok(tombstone, 'tombstone written to the relay');
  assert.equal(tombstone.wins, 1, 'win count in the tombstone');
  assert.equal(tombstone.id, b.id, 'player id in the tombstone');

  // A new host adopts, loading tombstones from the relay; Bob rejoins.
  const core2 = await startHost({
    name: 'Ann',
    clientId: 'client-aaaaaaaaaaaa',
    joinAsPlayer: true,
    presenceGraceMs: 0,
    store: s.store,
    adopt: {
      selfId: a.id,
      oldHostId: 'p0',
      oldHostName: 'Old',
      players: [{ id: a.id, name: 'Ann', color: '#111111', wins: 0, peerId: a.peerId }],
      chat: [],
      phase: 'lobby',
      hadGame: false,
      votes: {},
      oldHostPeerId: 'peer-old',
      departed: s.store.get('departed') ?? {},
    },
    sendTo: () => {},
    onMessage: () => {},
    pingPeer: async () => 1,
  });
  core2.handleRemote(b.peerId, { t: 'hello', name: 'Bob', clientId: 'client-bbbbbbbbbbbb' });
  const bob = core2.room.roster().find((p) => p.name === 'Bob');
  assert.equal(bob.wins, 1, 'wins restored across the hand-off via tombstone');
  assert.equal(s.store.get(`departed/${b.clientId}`), null, 'tombstone cleared on reattach');
});

test('dropped player ghost inbox is cleaned from the relay', async () => {
  const s = await makeStoredRoom();
  const a = s.joinClient('Ann', 'client-aaaaaaaaaaaa');
  const b = s.joinClient('Bob', 'client-bbbbbbbbbbbb');
  // a late ping lands in Bob's inbox after his socket died
  s.store.set(`inbox/${b.peerId}/k9`, { from: a.clientId, to: b.peerId, msg: '{"t":"__ping"}' });
  const bob = s.core.room.players.get(b.id);
  s.core.peerLeft(b.peerId);
  assert.equal(s.store.get(`inbox/${b.peerId}`), null, 'ghost inbox removed');
});

// ---------- regression: deadlines that expired mid-migration must still fire ----------

test('GameTimer.rearm: a deadline that expired during migration fires immediately (phase-guarded)', async () => {
  let fired = 0;
  let phase = 'play';
  const t = new GameTimer();
  t.deadline = Date.now() - 5; // expired while the old host was still up
  assert.equal(t.rearm(() => phase === 'play', () => fired++), true);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fired, 1, 'expired deadline fires once, immediately');

  // A timer whose phase moved on while the host was away is a no-op.
  phase = 'over';
  const t2 = new GameTimer();
  t2.deadline = Date.now() - 5;
  t2.rearm(() => phase === 'play', () => fired++);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fired, 1, 'samePhase guard still applies');
});

test('boggle: round clock that ran out during a hand-off ends the round on resume', async () => {
  const roster = [
    { id: 'p1', name: 'Ann', color: '#111111' },
    { id: 'p2', name: 'Bob', color: '#222222' },
  ];
  let ended = false;
  const ctx = {
    players: () => roster,
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: () => {},
  };
  const s1 = GAMES.get('boggle').create(ctx);
  s1.start();
  const snap = s1.snapshot();
  // Simulate a slow hand-off: the deadline expired before the successor
  // restored the session.
  snap.timer = { __gt: Date.now() - 5 };
  const s2 = GAMES.get('boggle').create({ ...ctx, restore: { v: 1, game: 'boggle', state: snap, quitVotes: [] } });
  s2.resume();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(s2.phase, 'over', 'the round finished instead of stalling');
  assert.equal(ended, true, 'ctx.end() fired — the results screen takes over');
});
