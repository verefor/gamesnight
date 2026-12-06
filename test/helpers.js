// Loopback test harness for the host core.
//
// The host runs the room entirely in-process, so tests drive it without any
// network: each "player" is a peer id with an inbox, and `send` feeds
// messages straight into the same handleRemote() path real peers go through.
// The shape of a client ({ messages, send, close }) matches what the old
// WebSocket-based tests used, so the test bodies stay unchanged.

import { startHost } from '../client/js/host/host.js';

// Create a host room. The host itself does NOT join as a player here — tests
// connect explicit players, mirroring the old server where only ws clients
// were players.
export async function makeRoom({ maxPlayers = 12, pingPeer, presenceGraceMs = 0 } = {}) {
  // Loopback default presenceGraceMs = 0: client.close() IS a real departure
  // here (no relay presence layer), so drops must stay immediate. The grace
  // window itself is exercised by the dedicated tests in rejoin.test.js.
  const inboxes = new Map(); // peerId -> message array
  const core = await startHost({
    name: 'Host',
    clientId: 'client-host-00000001',
    joinAsPlayer: false,
    maxPlayers,
    presenceGraceMs,
    sendTo: (peerId, obj) => inboxes.get(peerId)?.push(obj),
    onMessage: () => {},
    pingPeer: pingPeer ?? (async () => 1),
  });
  const s = { core, room: core.room, inboxes };
  core._peerN = 0;
  return s;
}

// Connect a fake peer: hello is sent immediately (like the old connect()
// helper did after open). Returns { peerId, messages, send, close }.
export function connect(s, name, clientId = null) {
  const peerId = 'peer-' + ++s.core._peerN;
  s.inboxes.set(peerId, []);
  const client = {
    peerId,
    messages: s.inboxes.get(peerId),
    send: (obj) => s.core.handleRemote(peerId, obj),
    close: () => s.core.peerLeft(peerId),
  };
  client.send({ t: 'hello', name, ...(clientId ? { clientId } : {}) });
  return client;
}

export async function join(s, name, clientId = null) {
  const c = connect(s, name, clientId);
  await waitFor(c.messages, (m) => m.t === 'welcome');
  return c;
}

export async function waitFor(messages, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = messages.find(pred);
    if (found) return found;
    if (Date.now() > deadline) throw new Error('waitFor: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Last message matching pred (game states accumulate; the latest wins).
export function lastOf(messages, pred) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (pred(messages[i])) return messages[i];
  }
  return null;
}

export function lastView(messages) {
  return lastOf(messages, (m) => m.t === 'game')?.state ?? null;
}

export const send = (cl, obj) => cl.send(obj);

export const choice = (cl) => cl.messages.find((m) => m.t === 'welcome').you;
export const rosterOf = (cl) => cl.messages.find((m) => m.t === 'welcome').players;
export const colorOfId = (cl, id) => rosterOf(cl).find((p) => p.id === id)?.color ?? null;
export const endVotesOf = (cl) => lastOf(cl.messages, (m) => m.t === 'ended')?.votes ?? null;

// Poll the LATEST game view until it matches (states accumulate, so
// first-match helpers would hit stale rounds).
export async function waitForView(cl, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = lastView(cl.messages);
    if (v && pred(v)) return v;
    if (Date.now() > deadline) throw new Error('waitForView: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Poll the LATEST quitVotes message (they accumulate: gameStart broadcasts an
// empty one, so first-match helpers would hit stale states).
export async function waitForQuitVotes(cl, pred, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = lastOf(cl.messages, (m) => m.t === 'quitVotes')?.votes ?? null;
    if (v && pred(v)) return v;
    if (Date.now() > deadline) throw new Error('waitForQuitVotes: timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

// The loopback room needs no teardown — kept so the old
// `finally { await shutdown(s); }` blocks stay valid.
export async function shutdown() {}
