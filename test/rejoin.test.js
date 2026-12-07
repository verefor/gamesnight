import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRoom, join, waitFor, lastOf, send, shutdown } from './helpers.js';
import { GAMES } from '../client/js/host/games/registry.js';
import { Net } from '../client/js/net.js';
import { HostShadow } from '../client/js/shadow.js';

// ---------- host core: leaving + rejoining keeps the game live ----------

test('sweep: leave+rejoin keeps every game live', async (t) => {
  for (const gameId of GAMES.keys()) {
    await t.test(`game: ${gameId}`, async () => {
      const s = await makeRoom();
      try {
        const clients = [];
        // Five players: every game's minimum (Secret Hitler needs five).
        for (const [i, nm] of ['Ann', 'Bob', 'Cara', 'Dan', 'Eve'].entries()) {
          clients.push(await join(s, nm, `client-${gameId}-${i}000000`));
        }
        for (const c of clients) send(c, { t: 'voteGame', gameId });
        await waitFor(clients[0].messages, (m) => m.t === 'gameStart');
        assert.equal(s.core.games.phase, 'game');

        // Pick a leaver whose departure cannot legitimately end the round:
        // hangman keeps running as long as two players remain (the leaver
        // just loses their turn at setting a word).
        const leaver = 1;
        const leaverClient = clients[leaver];
        const leaverClientId = `client-${gameId}-${leaver}000000`;

        // The leaver leaves mid-game
        leaverClient.close();
        await waitFor(clients[0].messages, (m) => m.t === 'leave');
        assert.equal(s.core.games.phase, 'game', 'leave should not abort');

        // They rejoin with the same clientId
        const b2 = await join(s, 'Bob', leaverClientId);
        assert.equal(s.core.games.phase, 'game', 'rejoin should not abort');
        assert.equal(lastOf(b2.messages, (m) => m.t === 'gameOver'), null, 'no gameOver to rejoiner');
        const view = lastOf(b2.messages, (m) => m.t === 'game');
        assert.ok(view, 'rejoiner receives a game view');
        assert.equal(view.state.game, gameId);
      } finally {
        await shutdown(s);
      }
    });
  }
});

// ---------- host core: re-hello from the same transport address ----------

// Poll until fn() is true — arrival is synchronous but keep the shape uniform.
const until = async (fn, ms = 2000) => {
  const dl = Date.now() + ms;
  for (;;) {
    if (fn()) return;
    if (Date.now() > dl) throw new Error('until: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
};

test('re-hello from the same peer reattaches in place (no duplicate player)', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann', 'client-aaaaaaaaaaaa');
    const b = await join(s, 'Bob', 'client-bbbbbbbbbbbb');
    send(a, { t: 'voteGame', gameId: 'freedraw' });
    send(b, { t: 'voteGame', gameId: 'freedraw' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    const bobId = b.messages.find((m) => m.t === 'welcome').you;

    // Bob's relay rebuilds and he helloes again from the same address.
    const welcomes = () => b.messages.filter((m) => m.t === 'welcome').length;
    const joins = () => a.messages.filter((m) => m.t === 'join').length;
    const before = welcomes();
    b.send({ t: 'hello', name: 'Bobby', clientId: 'client-bbbbbbbbbbbb' });

    await until(() => welcomes() > before);
    const w2 = b.messages.filter((m) => m.t === 'welcome').at(-1);
    assert.equal(w2.you, bobId, 'same player id after re-hello');

    // Game state re-delivered — Bob is back in the running round.
    const view = lastOf(b.messages, (m) => m.t === 'game');
    assert.ok(view, 'game view re-sent');
    assert.equal(view.state.game, 'freedraw');

    // No duplicate roster entry, no second join broadcast.
    assert.equal(s.room.roster().length, 2);
    assert.equal(joins(), 1);
    assert.ok(a.messages.some((m) => m.t === 'update' && m.player.name === 'Bobby'), 'rename broadcast');

    // Bob's actions still work under the same identity.
    send(b, { t: 'chat', text: 'still here' });
    const chat = await waitFor(a.messages, (m) => m.t === 'chat' && m.text === 'still here');
    assert.equal(chat.id, bobId);
  } finally {
    await shutdown(s);
  }
});

test('re-hello re-delivers lobby state (before and after an aborted round)', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann', 'client-aaaaaaaaaaaa');
    const b = await join(s, 'Bob', 'client-bbbbbbbbbbbb');
    const bobId = b.messages.find((m) => m.t === 'welcome').you;

    // Lobby: re-hello gets a fresh lobby message.
    const lobbyMsgs = () => b.messages.filter((m) => m.t === 'lobby').length;
    const lobbyBefore = lobbyMsgs();
    b.send({ t: 'hello', name: 'Bob', clientId: 'client-bbbbbbbbbbbb' });
    await until(() => lobbyMsgs() > lobbyBefore);
    assert.ok(lastOf(b.messages, (m) => m.t === 'lobby').games.length > 0);

    // Aborted round (unanimous quit vote) → back to lobby: re-hello still
    // gets lobby state, and the identity survives.
    send(a, { t: 'voteGame', gameId: 'freedraw' });
    send(b, { t: 'voteGame', gameId: 'freedraw' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    send(a, { t: 'voteQuit' });
    send(b, { t: 'voteQuit' });
    await waitFor(a.messages, (m) => m.t === 'gameOver' && m.aborted === true);

    const lobNow = lobbyMsgs();
    b.send({ t: 'hello', name: 'Bob', clientId: 'client-bbbbbbbbbbbb' });
    await until(() => b.messages.filter((m) => m.t === 'welcome').length >= 3);
    assert.ok(lobbyMsgs() > lobNow, 'lobby message re-delivered');
    assert.equal(b.messages.filter((m) => m.t === 'welcome').at(-1).you, bobId);
  } finally {
    await shutdown(s);
  }
});

// ---------- host core: presence flicker must not kick players out ----------

// A relay blip deletes a peer's presence entry server-side seconds before the
// client reconnects and re-publishes it. The host parks the room slot for a
// grace window (PRESENCE_GRACE_MS) instead of dropping it on the flicker.

test('presence flicker: parked player survives; peerBack cancels the drop', async () => {
  const s = await makeRoom({ presenceGraceMs: 80 });
  try {
    const a = await join(s, 'Ann', 'client-aaaaaaaaaaaa');
    const b = await join(s, 'Bob', 'client-bbbbbbbbbbbb');

    // Bob's presence vanishes (relay blip) — but no leave broadcast yet.
    b.close();
    await wait(30);
    assert.equal(s.room.roster().length, 2, 'slot parked, not dropped');
    assert.equal(a.messages.some((m) => m.t === 'leave'), false, 'no leave broadcast');

    // Presence comes back before the window elapses — the player never left.
    s.core.peerBack(b.peerId);
    await wait(120); // past the grace window
    assert.equal(s.room.roster().length, 2, 'still in the room');
    assert.equal(a.messages.some((m) => m.t === 'leave'), false, 'still no leave broadcast');

    // And their session still works under the same identity.
    send(b, { t: 'chat', text: 'still here' });
    const chat = await waitFor(a.messages, (m) => m.t === 'chat' && m.text === 'still here');
    assert.equal(chat.id, lastOf(b.messages, (m) => m.t === 'welcome').you);
  } finally {
    await shutdown(s);
  }
});

test('presence grace expiry drops a genuinely gone player', async () => {
  const s = await makeRoom({ presenceGraceMs: 60 });
  try {
    const a = await join(s, 'Ann', 'client-aaaaaaaaaaaa');
    const b = await join(s, 'Bob', 'client-bbbbbbbbbbbb');
    b.close();
    const leave = await waitFor(a.messages, (m) => m.t === 'leave', 2000);
    assert.equal(leave.id, lastOf(b.messages, (m) => m.t === 'welcome').you);
    assert.equal(s.room.roster().length, 1);
  } finally {
    await shutdown(s);
  }
});

test('re-hello during the grace window reattaches in place (no drop, same id)', async () => {
  const s = await makeRoom({ presenceGraceMs: 80 });
  try {
    const a = await join(s, 'Ann', 'client-aaaaaaaaaaaa');
    const b = await join(s, 'Bob', 'client-bbbbbbbbbbbb');
    const bobId = b.messages.find((m) => m.t === 'welcome').you;

    b.close(); // presence gone, slot parked
    send(b, { t: 'hello', name: 'Bob', clientId: 'client-bbbbbbbbbbbb' }); // reconnects within the window
    const w2 = await waitFor(b.messages, (m) => m.t === 'welcome' && m.you === bobId);
    assert.equal(w2.you, bobId, 'same player id');
    await wait(120); // past the grace window
    assert.equal(s.room.roster().length, 2, 'no duplicate, no drop');
    assert.equal(a.messages.some((m) => m.t === 'leave'), false, 'no leave broadcast');
  } finally {
    await shutdown(s);
  }
});

test('bye drops immediately, bypassing the grace window (leave button)', async () => {
  const s = await makeRoom({ presenceGraceMs: 60_000 });
  try {
    const a = await join(s, 'Ann', 'client-aaaaaaaaaaaa');
    const b = await join(s, 'Bob', 'client-bbbbbbbbbbbb');
    send(b, { t: 'bye' });
    const leave = await waitFor(a.messages, (m) => m.t === 'leave', 2000);
    assert.equal(leave.id, lastOf(b.messages, (m) => m.t === 'welcome').you);
    assert.equal(s.room.roster().length, 1);
  } finally {
    await shutdown(s);
  }
});

// ---------- transport: host presence flicker must not depose a live host ----------

// RTDB peer snapshot stand-in: rooms/<code>/peers is a map of clientId → {ts}.
const fakePeersSnap = (pids) => ({
  val: () => {
    const st = {};
    for (const pid of pids) st[pid] = { ts: 1 };
    return st;
  },
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function electionNet(sent) {
  const shadow = new HostShadow();
  shadow.apply({
    t: 'welcome',
    you: 'p2',
    hostId: 'p1',
    players: [
      { id: 'p1', name: 'Host', color: '#111111', peerId: null },
      { id: 'p2', name: 'Bob', color: '#222222', peerId: 'client-bob' },
      { id: 'p3', name: 'Cara', color: '#333333', peerId: 'client-cara' },
    ],
    chat: [],
  });
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow });
  // Join-mode wiring without opening a relay connection.
  net.mode = 'join';
  net.stopped = false;
  net.name = 'Bob';
  net.clientId = 'client-bob';
  net.myPeerId = 'client-bob';
  net.relaySend = (obj) => sent.push(obj);
  net.hostPeerId = 'client-host'; // the host's relay address (its clientId)
  net.livePeers = new Set(['client-host', 'client-cara']);
  net.lastSeen = Date.now();
  return net;
}

test('election: host presence flicker probes instead of deposing; live core re-locks', async () => {
  const sent = [];
  const net = electionNet(sent);
  try {
    // Host's presence vanishes → election begins, host pointer released.
    net.onPeersSync_(fakePeersSnap(['client-cara']));
    assert.ok(net.election, 'election running');
    assert.equal(net.hostPeerId, null);

    // Presence returns (relay rebuilt) — a probe hello goes out immediately.
    net.onPeersSync_(fakePeersSnap(['client-host', 'client-cara']));
    assert.ok(sent.some((m) => m.msg?.t === 'hello' && m.msg?.clientId === 'client-bob'), 'probe hello sent');

    // The live core answers with a welcome → re-lock, election dissolved.
    net.onData_({ t: 'welcome', you: 'p2', hostId: 'p1', players: [], chat: [] }, 'client-host', null);
    assert.equal(net.hostPeerId, 'client-host');
    assert.equal(net.election, null);
    assert.equal(sent.some((m) => m.msg?.t === 'adopted'), false, 'no hand-off happened');
  } finally {
    net.hardClose_();
  }
});

test('election: presence back + dead core, one probe then elect (host refresh)', async () => {
  const sent = [];
  const net = electionNet(sent);
  try {
    net.onPeersSync_(fakePeersSnap(['client-cara'])); // host gone
    net.onPeersSync_(fakePeersSnap(['client-host', 'client-cara'])); // presence back (refreshing page)

    // Exactly ONE probe: a live core answers its first probe (its socket is
    // up — that is why presence returned); silence means the core is dead and
    // the election must not burn ~4.5 s on two more probes.
    assert.equal(net.election.probes, 1);
    await wait(1600); // probe timeout → budget exhausted → pickHost
    assert.equal(net.election.probes, 1, 'no second probe');
    assert.equal(sent.filter((m) => m.msg?.t === 'hello').length, 1, 'exactly one probe');
    // pickHost picks the lowest live id after the host — ourselves (p2) — and
    // parks on the self-adoption guard window. No adopted broadcast yet.
    assert.equal(sent.some((m) => m.msg?.t === 'adopted'), false);
    assert.ok(net.election, 'election pending (self-adoption guard)');
  } finally {
    net.hardClose_();
  }
});

test('election: host gone without presence return, straight to election (no probes)', async () => {
  const sent = [];
  const net = electionNet(sent);
  try {
    net.onPeersSync_(fakePeersSnap(['client-cara'])); // host gone (tab closed), never comes back
    await wait(1400); // initial delay -> pickHost directly; probing is pointless
    assert.equal(net.election.probes, 0, 'no probes without presence');
    assert.equal(sent.filter((m) => m.msg?.t === 'hello').length, 0, 'no probe hellos');
    // pickHost picks the lowest live id after the host — ourselves (p2) — and
    // parks on the self-adoption guard window (adopting at ~1.7 s total).
    assert.equal(sent.some((m) => m.msg?.t === 'adopted'), false);
    assert.ok(net.election, 'election pending (self-adoption guard)');
  } finally {
    net.hardClose_();
  }
});

// ---------- transport: presence keeper (re-arm on every relay reconnect) ----------

test('keepPresence_ re-arms onDisconnect cleanup, then republishes presence', async () => {
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
  const calls = [];
  net.stopped = false;
  net.code = 'ABC123';
  net.myPeerId = 'client-me';
  net.db = {}; // guard only checks presence
  net.inboxRef_ = { path: 'rooms/ABC123/inbox/client-me' };
  net.mod = {
    ref: (_db, path) => ({ path }),
    onDisconnect: (ref) => ({ remove: () => calls.push(['onDisconnect', ref.path]) }),
    set: (ref, val) => calls.push(['set', ref.path, typeof val?.ts === 'number']),
  };
  try {
    await net.keepPresence_();
    assert.deepEqual(calls, [
      ['onDisconnect', 'rooms/ABC123/peers/client-me'],
      ['onDisconnect', 'rooms/ABC123/inbox/client-me'],
      ['set', 'rooms/ABC123/peers/client-me', true],
    ]);
  } finally {
    net.hardClose_();
  }
});

test('host mode: presence return cancels the parked drop via core.peerBack', () => {
  const calls = [];
  const net = new Net({ onMessage: () => {}, onStatus: () => {}, shadow: null });
  net.mode = 'host';
  net.stopped = false;
  net.myPeerId = 'client-host';
  net.core = {
    peerLeft: (pid) => calls.push(['left', pid]),
    peerBack: (pid) => calls.push(['back', pid]),
  };
  net.livePeers = new Set(['client-bob']);
  try {
    net.onPeersSync_(fakePeersSnap([])); // bob's presence vanished → parked
    net.onPeersSync_(fakePeersSnap(['client-bob'])); // back before the drop fired
    assert.deepEqual(calls, [['left', 'client-bob'], ['back', 'client-bob']]);
  } finally {
    net.hardClose_();
  }
});
