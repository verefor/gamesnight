import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickHost, HostShadow } from '../client/js/shadow.js';
import { startHost } from '../client/js/host/host.js';
import { makeRoom, connect, join, waitFor, send, shutdown, choice } from './helpers.js';

// ---------- pickHost (election rule) ----------

const P = (id, peerId) => ({ id, name: id.toUpperCase(), color: '#fff', peerId });

test('pickHost: lowest live non-host player id wins (numeric, not lexicographic)', () => {
  const players = [P('p1', 'a'), P('p2', 'b'), P('p10', 'c')];
  // p10 must beat p2? NO — numeric: p2 < p10. p10 must NOT win over p2.
  const live = new Set(['b', 'c']);
  assert.equal(pickHost(players, 'p10', 'p1', live, new Set()).id, 'p2');
});

test('pickHost: skips dead peers, failed candidates, and the dead host', () => {
  const players = [P('p1', 'a'), P('p2', 'b'), P('p3', 'c')];
  // p2 offline → p3 wins
  assert.equal(pickHost(players, 'p9', 'p1', new Set(['c']), new Set()).id, 'p3');
  // p3 has failed too → nobody left (caller falls back)
  assert.equal(pickHost(players, 'p9', 'p1', new Set(['c']), new Set(['p3'])), null);
});

test('pickHost: self is always a candidate even if not in the live set', () => {
  const players = [P('p1', 'a'), P('p2', 'b')];
  assert.equal(pickHost(players, 'p2', 'p1', new Set(), new Set()).id, 'p2');
});

// ---------- HostShadow (joiner-side state mirror) ----------

test('HostShadow: mirrors roster, chat, votes and phases from broadcasts', () => {
  const s = new HostShadow();
  s.apply({ t: 'welcome', you: 'p2', hostId: 'p1', players: [{ id: 'p1', name: 'Ann', color: '#111', peerId: 'pa' }, { id: 'p2', name: 'Bob', color: '#222', peerId: 'pb' }], chat: [] });
  s.apply({ t: 'join', player: { id: 'p3', name: 'Cara', color: '#333', peerId: 'pc' } });
  s.apply({ t: 'chat', id: 'p1', name: 'Ann', text: 'hi', ts: 1 });
  s.apply({ t: 'lobby', games: [], votes: { p2: 'hangman' } });
  s.apply({ t: 'leave', id: 'p3' });

  const snap = s.snapshot();
  assert.equal(snap.selfId, 'p2');
  assert.equal(snap.oldHostId, 'p1');
  assert.deepEqual(snap.players.map((p) => p.id), ['p1', 'p2']);
  assert.equal(snap.chat.length, 1);
  assert.equal(snap.phase, 'lobby');
  assert.deepEqual(snap.votes, { p2: 'hangman' });
});

test('HostShadow: a live game degrades to the lobby with hadGame flag', () => {
  const s = new HostShadow();
  s.apply({ t: 'welcome', you: 'p2', hostId: 'p1', players: [{ id: 'p1', name: 'A', color: '#111', peerId: 'pa' }, { id: 'p2', name: 'B', color: '#222', peerId: 'pb' }], chat: [] });
  s.apply({ t: 'gameStart', game: 'boggle', name: 'Boggle' });
  const snap = s.snapshot();
  assert.equal(snap.phase, 'lobby');
  assert.equal(snap.hadGame, true);
  assert.deepEqual(snap.votes, {});
});

// ---------- HostCore adoption (successor promotes the shadow) ----------

async function adoptHarness(snapshot, inboxes = new Map()) {
  const sent = inboxes; // inboxes must exist BEFORE startHost (it broadcasts immediately)
  const local = [];
  const core = await startHost({
    name: 'Bob',
    clientId: 'client-bob',
    joinAsPlayer: false,
    adopt: snapshot,
    sendTo: (peerId, obj) => sent.get(peerId)?.push(obj),
    onMessage: (obj) => local.push(obj),
    pingPeer: async () => 1,
  });
  return { core, sent, local };
}

test('adoption: roster, chat and lobby votes survive; the old host is removed', async () => {
  const snap = {
    selfId: 'p2',
    oldHostId: 'p1',
    oldHostName: 'Ann',
    players: [
      { id: 'p1', name: 'Ann', color: '#e63946', peerId: 'peer-ann' },
      { id: 'p2', name: 'Bob', color: '#f77f00', peerId: 'peer-bob' },
      { id: 'p3', name: 'Cara', color: '#ffd166', peerId: 'peer-cara' },
    ],
    chat: [{ id: 'p1', name: 'Ann', text: 'hello all', ts: 1 }],
    phase: 'lobby',
    hadGame: false,
    votes: { p1: 'hangman', p2: 'hangman', p3: 'boggle' },
    endVotes: {},
    lastGameId: null,
  };
  const inboxes = new Map([['peer-ann', []], ['peer-cara', []]]);
  const { core, sent, local } = await adoptHarness(snap, inboxes);

  // local loopback got the new welcome with Bob as host
  const w = local.find((m) => m.t === 'welcome');
  assert.equal(w.you, 'p2');
  assert.equal(w.hostId, 'p2');
  assert.deepEqual(w.players.map((p) => p.id), ['p2', 'p3']); // Ann gone
  assert.equal(w.chat.length, 1); // chat history preserved

  // everyone was told Ann left + Bob is the host now
  const caraInbox = sent.get('peer-cara');
  assert.ok(caraInbox.some((m) => m.t === 'leave' && m.id === 'p1'));
  assert.ok(caraInbox.some((m) => m.t === 'system' && /Ann left/.test(m.text)));
  assert.ok(caraInbox.some((m) => m.t === 'system' && /Bob is now the host/.test(m.text)));

  // lobby restored with the surviving votes (Ann's vote dropped)
  const lobby = caraInbox.find((m) => m.t === 'lobby');
  assert.deepEqual(lobby.votes, { p2: 'hangman', p3: 'boggle' });

  // room is live: Cara chats, Bob (host) relays to everyone incl. self
  core.handleRemote('peer-cara', { t: 'chat', text: 'new host works' });
  assert.ok(local.some((m) => m.t === 'chat' && m.text === 'new host works'));
  assert.ok(sent.get('peer-cara').some((m) => m.t === 'chat' && m.text === 'new host works'));

  // a brand-new joiner is welcome
  sent.set('peer-dave', []);
  core.handleRemote('peer-dave', { t: 'hello', name: 'Dave', clientId: 'client-dave' });
  const dave = sent.get('peer-dave');
  const wD = dave.find((m) => m.t === 'welcome');
  assert.equal(wD.players.length, 3);
  await shutdown();
});

test('adoption: a running game is cancelled back to the lobby', async () => {
  const snap = {
    selfId: 'p2',
    oldHostId: 'p1',
    oldHostName: 'Ann',
    players: [
      { id: 'p1', name: 'Ann', color: '#e63946', peerId: 'peer-ann' },
      { id: 'p2', name: 'Bob', color: '#f77f00', peerId: 'peer-bob' },
    ],
    chat: [],
    phase: 'lobby',
    hadGame: true,
    votes: {},
    endVotes: {},
    lastGameId: 'hangman',
  };
  const { sent, local } = await adoptHarness(snap);
  assert.ok(local.some((m) => m.t === 'system' && /cancelled/.test(m.text)));
  assert.ok(local.some((m) => m.t === 'gameOver' && m.aborted === true));
  assert.ok(local.some((m) => m.t === 'lobby'));
  await shutdown();
});

test('adoption: results-screen phase is restored with the end votes', async () => {
  const snap = {
    selfId: 'p2',
    oldHostId: 'p1',
    oldHostName: 'Ann',
    players: [
      { id: 'p1', name: 'Ann', color: '#e63946', peerId: 'peer-ann' },
      { id: 'p2', name: 'Bob', color: '#f77f00', peerId: 'peer-bob' },
    ],
    chat: [],
    phase: 'ended',
    hadGame: false,
    votes: {},
    endVotes: { p2: 'again' },
    lastGameId: 'hangman',
  };
  const { local } = await adoptHarness(snap);
  const ended = local.find((m) => m.t === 'ended');
  assert.equal(ended.game, 'hangman');
  assert.deepEqual(ended.votes, { p2: 'again' });
  await shutdown();
});

// ---------- full hand-off through the loopback harness ----------

test('hand-off e2e: host player leaves, successor adopts, play continues', async () => {
  const s = await makeRoom();
  try {
    // p1 = the host's own player (joinAsPlayer false here, so simulate the
    // host as a regular player leaving — the successor flow is identical).
    const a = await join(s, 'Ann');   // will "leave" (was the host)
    const b = await join(s, 'Bob');   // successor
    const c = await join(s, 'Cara');

    // Build Bob's shadow from the same messages his UI would have seen.
    const shadow = new HostShadow();
    for (const m of b.messages) shadow.apply(m);
    // A real joiner learns the host's player id from its welcome; the harness
    // host has no player of its own, so set it the way production would.
    shadow.hostId = choice(a);

    // The host disappears without a leave broadcast (tab closed).
    a.close();

    // Bob adopts: rebuild a core from his shadow on the same "room".
    const snap = shadow.snapshot();
    assert.equal(snap.oldHostId, choice(a));
    const sent = new Map([[c.peerId, []]]);
    const local = [];
    const core = await startHost({
      name: 'Bob',
      clientId: 'client-bob',
      joinAsPlayer: true,
      adopt: snap,
      sendTo: (peerId, obj) => sent.get(peerId)?.push(obj),
      onMessage: (obj) => local.push(obj),
      pingPeer: async () => 1,
    });
    s.core = core; // future harness sends go to the new host
    s.room = core.room;

    const b2 = { messages: local, send: (obj) => core.localHandle(obj), close: () => {} };
    const c2 = { messages: sent.get(c.peerId), send: (obj) => core.handleRemote(c.peerId, obj), close: () => core.peerLeft(c.peerId) };

    // Everyone sees Ann left and the lobby is back with the votes kept.
    const lobby = await waitFor(c2.messages, (m) => m.t === 'lobby');
    assert.deepEqual(lobby.votes, {});
    assert.ok(c2.messages.some((m) => m.t === 'leave' && m.id === choice(a)));

    // Bob (new host) and Cara vote → hangman starts under the new host.
    send(b2, { t: 'voteGame', gameId: 'hangman' });
    send(c2, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(c2.messages, (m) => m.t === 'gameStart' && m.game === 'hangman');
    assert.ok(b2.messages.some((m) => m.t === 'gameStart'));

    // Chat still relays through the new host.
    send(c2, { t: 'chat', text: 'all hail bob' });
    await waitFor(b2.messages, (m) => m.t === 'chat' && m.text === 'all hail bob');
  } finally {
    await shutdown();
  }
});

test('adoption parks the old host identity: refreshing host reattaches with id, color, wins', async () => {
  // A host REFRESH reloads the page and auto-joins with the same client id.
  // The adopter must park that identity so the reattach keeps the same
  // player id, color and win count instead of minting a stranger.
  const shadow = new HostShadow();
  shadow.apply({
    t: 'welcome',
    you: 'p2',
    hostId: 'p1',
    // In relay transport the host's roster entry carries its relay address
    // (= clientId); the loopback harness has none, so it is set by hand the
    // way production would see it.
    players: [
      { id: 'p1', name: 'Ann', color: '#111111', wins: 3, peerId: 'client-aaaaaaaaaaaa' },
      { id: 'p2', name: 'Bob', color: '#222222', wins: 0, peerId: 'client-bbbbbbbbbbbb' },
    ],
    chat: [],
  });
  const snap = shadow.snapshot();
  assert.equal(snap.oldHostId, 'p1');

  const sent = new Map([
    ['client-aaaaaaaaaaaa', []],
    ['client-bbbbbbbbbbbb', []],
  ]);
  const local = [];
  const core = await startHost({
    name: 'Bob',
    clientId: 'client-bbbbbbbbbbbb',
    joinAsPlayer: true,
    adopt: { ...snap, oldHostPeerId: 'client-aaaaaaaaaaaa' },
    sendTo: (peerId, obj) => sent.get(peerId)?.push(obj),
    onMessage: (obj) => local.push(obj),
    pingPeer: async () => 1,
  });
  try {
    // Ann's page came back and helloes with her client id.
    core.handleRemote('client-aaaaaaaaaaaa', { t: 'hello', name: 'Ann', clientId: 'client-aaaaaaaaaaaa' });
    const w = await waitFor(sent.get('client-aaaaaaaaaaaa'), (m) => m.t === 'welcome');
    assert.equal(w.you, 'p1', 'same player id after the refresh');
    const ann = w.players.find((p) => p.id === 'p1');
    assert.equal(ann.wins, 3, 'win count restored');
    assert.equal(ann.color, '#111111', 'color restored');
    assert.equal(core.room.roster().length, 2, 'no duplicate roster entry');
  } finally {
    // loopback core: nothing to tear down
  }
});

// ---------- regression: hostId must survive the hand-off (second hand-off) ----------

test('HostShadow: the hand-off leave broadcast moves hostId to the successor', () => {
  const s = new HostShadow();
  s.apply({ t: 'welcome', you: 'p3', hostId: 'p1', players: [
    { id: 'p1', name: 'Ann', color: '#111111', peerId: 'pa' },
    { id: 'p2', name: 'Bob', color: '#222222', peerId: 'pb' },
    { id: 'p3', name: 'Cara', color: '#333333', peerId: 'pc' },
  ], chat: [] });
  // Bob (p2) adopts and broadcasts the hand-off leave (host.js adopt_).
  s.apply({ t: 'leave', id: 'p1', hostId: 'p2' });
  // The next election must name BOB the departed host — a stale p1 would
  // rebuild the dead second host as a live player instead of parking them.
  assert.equal(s.hostId, 'p2');
  assert.equal(s.snapshot().oldHostId, 'p2');
});

test('HostShadow: the pings broadcast keeps hostId current after a hand-off', () => {
  const s = new HostShadow();
  s.apply({ t: 'welcome', you: 'p2', hostId: 'p1', players: [
    { id: 'p1', name: 'Ann', color: '#111111', peerId: 'pa' },
    { id: 'p2', name: 'Bob', color: '#222222', peerId: 'pb' },
  ], chat: [] });
  s.apply({ t: 'leave', id: 'p1' }); // no hostId — the leave was missed
  assert.equal(s.hostId, 'p1', 'leave without hostId does not move it');
  s.apply({ t: 'pings', pings: { p2: 5 }, hostId: 'p2' });
  assert.equal(s.hostId, 'p2', 'the next pings broadcast corrects it');
});

test('adoption: the ACTUAL departed host is parked, not a stale earlier one', async () => {
  // Second hand-off: Ann (p1) hosted, Bob (p2) took over, Bob's tab died.
  // Cara's shadow must name Bob oldHostId so Bob is parked (not rebuilt).
  const s = new HostShadow();
  s.apply({ t: 'welcome', you: 'p3', hostId: 'p1', players: [
    { id: 'p1', name: 'Ann', color: '#111111', peerId: 'pa' },
    { id: 'p2', name: 'Bob', color: '#222222', peerId: 'pb' },
    { id: 'p3', name: 'Cara', color: '#333333', peerId: 'pc' },
  ], chat: [] });
  s.apply({ t: 'leave', id: 'p1', hostId: 'p2' });
  const snap = s.snapshot();
  assert.equal(snap.oldHostId, 'p2');

  const sent = new Map([['pc', []]]);
  const local = [];
  const core = await startHost({
    name: 'Cara',
    clientId: 'client-caracara0000',
    joinAsPlayer: true,
    adopt: { ...snap, oldHostPeerId: 'pb', departed: {} },
    sendTo: (peerId, obj) => sent.get(peerId)?.push(obj),
    onMessage: (obj) => local.push(obj),
    pingPeer: async () => 1,
  });
  try {
    const ids = [...core.room.players.keys()];
    assert.ok(!ids.includes('p2'), 'the dead second host is not rebuilt as a live player');
    assert.deepEqual(ids, ['p3'], 'only Cara remains seated');
    assert.ok(core.room.departed.get('pb'), "Bob's identity is parked for a refresh reattach");
  } finally {
    // loopback core: nothing to tear down
  }
});
