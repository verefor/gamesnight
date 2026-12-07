// End-to-end tests for the Net transport lifecycle against an in-memory
// relay (test/fake-rtdb.js) — the layer the loopback host tests never cover:
// open, hello/welcome, leave, and REJOIN with the same code in the same tab
// (the leave-button path), plus socket blips.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { Net } from '../client/js/net.js';
import { HostShadow } from '../client/js/shadow.js';
import { FakeStore, FakeClient } from './fake-rtdb.js';

// Node 18: global webcrypto not enabled by default — newRoomCode needs it.
if (!globalThis.crypto?.getRandomValues) globalThis.crypto = webcrypto;

const until = async (fn, ms = 3000) => {
  const dl = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > dl) throw new Error('until: timeout');
    await new Promise((r) => setTimeout(r, 5));
  }
};

// One room: a host Net and a joiner Net, each with its own fake socket over
// one shared store. Returns handles to drive and observe both sides.
async function makeRoom() {
  const store = new FakeStore();
  const hostClient = new FakeClient(store);
  const joinClient = new FakeClient(store);
  const hostMsgs = [];
  const joinMsgs = [];
  // The joiner mirrors the room exactly like the app does (main.js applies
  // every message to its shadow) — the last-out wipe decision reads it.
  const joinShadow = new HostShadow();
  const host = new Net({ onMessage: (m) => hostMsgs.push(m), onStatus: () => {}, shadow: null });
  host.dbFactory_ = () => ({ mod: hostClient, db: hostClient });
  const joiner = new Net({
    onMessage: (m) => { joinShadow.apply(m); joinMsgs.push(m); },
    onStatus: () => {},
    shadow: joinShadow,
  });
  joiner.dbFactory_ = () => ({ mod: joinClient, db: joinClient });

  await host.host({ name: 'Ann', clientId: 'client-aaaaaaaaaaaa' });
  await joiner.join({ code: host.code, name: 'Bob', clientId: 'client-bbbbbbbbbbbb' });
  await until(() => joinMsgs.some((m) => m.t === 'welcome'));
  return { store, host, joiner, hostClient, joinClient, hostMsgs, joinMsgs };
}

test('net: leave button then rejoin with the same code reconnects in place', async () => {
  const s = await makeRoom();
  try {
    const bobId = s.joinMsgs.find((m) => m.t === 'welcome').you;
    assert.equal(s.joiner.mode, 'join');
    assert.ok(s.joiner.hostPeerId, 'locked onto host');

    // --- leave button ---
    s.joiner.close();
    assert.equal(s.joiner.stopped, true);
    // Host saw the goodbye: player dropped, slot freed.
    await until(() => s.host.core && s.host.core.room.roster().length === 1);
    assert.ok(s.hostMsgs.some((m) => m.t === 'leave' && m.id === bobId), 'host UI saw the leave');
    assert.ok(s.host.core.room.departed.has('client-bbbbbbbbbbbb'), 'identity parked for reattach');

    // --- rejoin with the same code, same tab (same clientId) ---
    await s.joiner.join({ code: s.host.code, name: 'Bob', clientId: 'client-bbbbbbbbbbbb' });
    const welcomes = () => s.joinMsgs.filter((m) => m.t === 'welcome');
    await until(() => welcomes().length >= 2);
    const w2 = welcomes().at(-1);
    assert.equal(w2.you, bobId, 'reattached to the same player id');
    assert.ok(s.joiner.hostPeerId, 'locked onto host again');
    assert.equal(s.joiner.mode, 'join');
    assert.equal(s.joiner.stopped, false);
    assert.equal(s.host.core.room.roster().length, 2, 'no duplicate roster entry');
    assert.ok(s.hostMsgs.some((m) => m.t === 'lobby'), 'rejoiner got lobby state');

    // The reconnected session actually works end to end.
    s.joiner.send({ t: 'chat', text: 'round two' });
    await until(() => s.hostMsgs.some((m) => m.t === 'chat' && m.text === 'round two'));
    s.host.send({ t: 'chat', text: 'welcome back' });
    await until(() => s.joinMsgs.some((m) => m.t === 'chat' && m.text === 'welcome back'));
  } finally {
    s.host.close();
    s.joiner.close();
  }
});

test('net: leave while offline still rejoins cleanly (queued goodbye flushes late)', async () => {
  const s = await makeRoom();
  try {
    const bobId = s.joinMsgs.find((m) => m.t === 'welcome').you;
    // Leave while the joiner's socket is down: the goodbye and the teardown
    // writes queue up (SDK write queue). On reconnect they flush IN ORDER —
    // the host processes the goodbye (drop + departed) before anything else.
    await s.joinClient.setConnected(false);
    s.joiner.close();
    assert.equal(s.host.core.room.roster().length, 2, 'host unaware until the queue flushes');

    // Rejoin: socket back (queue flushes first), then a fresh session.
    await s.joinClient.setConnected(true);
    await until(() => s.host.core.room.roster().length === 1, 1000); // goodbye processed
    await s.joiner.join({ code: s.host.code, name: 'Bob', clientId: 'client-bbbbbbbbbbbb' });
    const welcomes = () => s.joinMsgs.filter((m) => m.t === 'welcome');
    await until(() => welcomes().length >= 2);
    assert.equal(welcomes().at(-1).you, bobId, 'reattached to the same player id');
    assert.equal(s.host.core.room.roster().length, 2, 'no duplicate');
    s.joiner.send({ t: 'chat', text: 'back again' });
    await until(() => s.hostMsgs.some((m) => m.t === 'chat' && m.text === 'back again'));
  } finally {
    s.host.close();
    s.joiner.close();
  }
});

test('net: relay blip mid-session self-heals without dropping the player', async () => {
  const s = await makeRoom();
  try {
    // Socket dies: the server executes the armed onDisconnect and the peer
    // entry vanishes. The host parks the player (grace), it does NOT drop.
    await s.joinClient.setConnected(false);
    await until(() => !s.store.get(`rooms/${s.host.code}/peers/client-bbbbbbbbbbbb`));
    assert.equal(s.hostMsgs.some((m) => m.t === 'leave'), false, 'no leave broadcast on a blip');
    assert.equal(s.host.core.room.roster().length, 2, 'slot parked');

    // Socket back: the presence keeper re-arms cleanup and republishes —
    // the host cancels the parked drop; nobody ever saw an interruption.
    await s.joinClient.setConnected(true);
    await until(() => s.store.get(`rooms/${s.host.code}/peers/client-bbbbbbbbbbbb`));
    await new Promise((r) => setTimeout(r, 30)); // allow any (cancelled) grace timer to prove itself
    assert.equal(s.hostMsgs.some((m) => m.t === 'leave'), false, 'still no leave');
    assert.equal(s.host.core.room.roster().length, 2);

    // Traffic flows again in both directions.
    s.joiner.send({ t: 'chat', text: 'still here' });
    await until(() => s.hostMsgs.some((m) => m.t === 'chat' && m.text === 'still here'));
    s.host.send({ t: 'chat', text: 'good as new' });
    await until(() => s.joinMsgs.some((m) => m.t === 'chat' && m.text === 'good as new'));
  } finally {
    s.host.close();
    s.joiner.close();
  }
});

test('net: in-flight presence keeper must not republish a ghost after leave', async () => {
  const store = new FakeStore();
  const client = new FakeClient(store);
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
  net.dbFactory_ = () => ({ mod: client, db: client });
  try {
    await net.host({ name: 'Ann', clientId: 'client-aaaaaaaaaaaa' });
    const peerPath = `rooms/${net.code}/peers/client-aaaaaaaaaaaa`;
    assert.ok(store.get(peerPath), 'presence published while connected');

    // A connect event fires the presence keeper; the user clicks leave
    // before its continuations land. Teardown must win: no re-published
    // presence, no re-armed disconnect cleanup on the dead session.
    const up = client.setConnected(true); // fires conn callbacks synchronously
    net.close();
    await up;
    assert.equal(store.get(peerPath), null, 'no ghost presence after leave');
    assert.equal(client.odArmed.size, 0, 'no disconnect ops armed on the closed session');
  } finally {
    net.close();
  }
});

test('waitConnected_ resolves when .info/connected is already true at attach', async () => {
  // The real SDK raises the current value SYNCHRONOUSLY inside onValue().
  // On a same-page rejoin the socket is up, so the first event is `true` and
  // fires before the listener handle is assigned — the old code detached the
  // listener right there, threw a TDZ ReferenceError, and the promise never
  // settled (stuck on "Connecting…" forever). Regression guard for that.
  const fires = [];
  const mod = {
    ref: (_db, path) => ({ path }),
    onValue: (_ref, cb) => {
      fires.push('attach');
      cb({ val: () => true }); // synchronous initial event, like Firebase
      return () => fires.push('detached');
    },
  };
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
  await net.waitConnected_(mod, {});
  assert.deepEqual(fires, ['attach', 'detached'], 'resolved synchronously and detached cleanly');
});

test('goodbye files the bye through the unload-proof REST channel', async () => {
  const beacons = [];
  // Node ≥21 defines `navigator` on globalThis as a getter-only property, so a
  // plain assignment throws "Cannot set property navigator ... only a getter".
  const navigatorDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const hadNavigator = navigatorDesc !== undefined;
  const prevNavigator = hadNavigator ? navigatorDesc.get
    ? undefined // getter-only (Node ≥21): value comes from the descriptor's getter
    : navigatorDesc.value : undefined;
  Object.defineProperty(globalThis, 'navigator', {
    value: { sendBeacon: (url, blob) => { beacons.push({ url, blob }); return true; } },
    configurable: true,
  });
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
  const relays = [];
  net.relaySend = (o) => relays.push(o);
  net.mode = 'join';
  net.stopped = false;
  net.code = 'ABC123';
  net.myPeerId = 'client-me';
  net.hostPeerId = 'client-host';
  try {
    net.goodbye();
    assert.deepEqual(relays, [{ to: 'client-host', msg: { t: 'bye' } }], 'normal channel still used');
    assert.equal(beacons.length, 1, 'beacon filed');
    assert.ok(beacons[0].url.endsWith('/rooms/ABC123/inbox/client-host.json'), 'beacon targets the host inbox via REST');
    const parsed = JSON.parse(await beacons[0].blob.text());
    assert.equal(parsed.from, 'client-me');
    assert.equal(parsed.to, 'client-host');
    assert.deepEqual(JSON.parse(parsed.msg), { t: 'bye' });
    // host mode / stopped sessions stay silent
    beacons.length = 0;
    net.mode = 'host';
    net.goodbye();
    assert.equal(beacons.length, 0);
  } finally {
    if (hadNavigator) {
      // Re-install the original descriptor verbatim (getter-only on Node ≥21).
      const restore = { configurable: true, enumerable: navigatorDesc.enumerable };
      if (navigatorDesc.get || navigatorDesc.set) {
        restore.get = navigatorDesc.get;
        restore.set = navigatorDesc.set;
      } else {
        restore.value = prevNavigator;
        restore.writable = navigatorDesc.writable;
      }
      Object.defineProperty(globalThis, 'navigator', restore);
    } else {
      delete globalThis.navigator;
    }
    net.hardClose_();
  }
});

// ---------- last-one-out wipes the room node ----------

test('close wipes the room node when the closer is the last one out', async () => {
  // Host + one joiner; the joiner leaves first (no wipe — the room continues
  // under the host, even while the leaver is parked), then the host leaves
  // (last out — wipe).
  const s = await makeRoom();
  try {
    s.joiner.close(); // host still live — room continues
    await until(() => s.host.core.room.roster().length === 1);
    assert.ok(s.store.get(`rooms/${s.host.code}`), 'room node still present');

    s.host.close(); // no live others (the leaver is parked, i.e. gone)
    assert.equal(s.store.get(`rooms/${s.host.code}`), null, 'room node wiped');
  } finally {
    s.host.close();
    s.joiner.close();
  }
});

test('close does not wipe while other peers are still live', async () => {
  const s = await makeRoom();
  try {
    // Ann (host player) + Bob; a second joiner keeps the room alive when
    // the host leaves; the last joiner out wipes it.
    const second = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
    second.dbFactory_ = () => ({ mod: s.joinClient, db: s.joinClient });
    await second.join({ code: s.host.code, name: 'Cara', clientId: 'client-cccccccccccc' });
    await until(() => s.store.get(`rooms/${s.host.code}/peers/client-cccccccccccc`));

    s.host.close(); // joiners still live — no wipe
    assert.ok(s.store.get(`rooms/${s.host.code}`), 'room survives the host leaving');

    // Cara leaves (not last — Bob still there) — no wipe.
    second.close();
    await until(() => !s.store.get(`rooms/${s.host.code}/peers/client-cccccccccccc`));
    assert.ok(s.store.get(`rooms/${s.host.code}`), 'room survives a non-last departure');

    // Bob (the original joiner) is now the last one out. Wait until his
    // transport view has settled (host gone, election started, Cara dropped)
    // so the last-out decision sees the post-departure world.
    await until(() => s.joiner.election !== null || s.joiner.hostPeerId === null);
    await until(() => !s.joiner.livePeers.has('client-cccccccccccc'));
    s.joiner.close();
    assert.equal(s.store.get(`rooms/${s.host.code}`), null, 'last one out wiped the room');
  } finally {
    s.host.close();
    s.joiner.close();
  }
});

test('wipeResidue_ clears tombstones and stale session on a dead code', async () => {
  const store = new FakeStore();
  store.set('rooms/DEAD001/departed/client-x', { id: 'p1', name: 'X', wins: 0, ts: 1 });
  store.set('rooms/DEAD001/session', { v: 1, game: 'uno', state: {}, quitVotes: [] });
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
  net.dbFactory_ = () => ({ mod: new FakeClient(store), db: new FakeClient(store) });
  net.mod = net.dbFactory_().mod; // store writes need a live relay handle
  net.db = net.mod;
  net.mode = 'join';
  net.stopped = false;
  net.code = 'DEAD001';
  try {
    net.wipeResidue_();
    assert.equal(store.get('rooms/DEAD001/departed'), null, 'tombstones cleared');
    assert.equal(store.get('rooms/DEAD001/session'), null, 'stale session cleared');
    assert.ok(store.get('rooms/DEAD001/peers') === null, 'peers untouched by residue wipe');
  } finally {
    net.hardClose_();
  }
});
