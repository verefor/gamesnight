// In-memory room state for the host's browser: players, colors, chat history.
// Ported from the old Node server (server/src/room.js) — identical behavior,
// but a player's outbound transport is a plain `send(obj)` function instead
// of a WebSocket (remote peers → Trystero data channel, the host itself →
// loopback into the local message handler).

import { PALETTE, PLAYER_PALETTE, isLegalPlayerColor } from '../palette.js';

export { PALETTE, PLAYER_PALETTE, isLegalPlayerColor }; // re-exported: host.js and tests import them from here

export class Room {
  constructor({ maxPlayers = 12, chatHistoryLimit = 50, imageBudget = 2_000_000, onDeparted = null } = {}) {
    this.maxPlayers = maxPlayers;
    this.chatHistoryLimit = chatHistoryLimit;
    // Total chars of embedded base64 image payloads kept in chat history.
    // Oldest images are stripped (captions kept) once exceeded, so long
    // sessions with pasted pictures can't grow host memory unbounded.
    this.imageBudget = imageBudget;
    this.players = new Map(); // id -> { id, name, color, wins, send, clientId, peerId }
    // Identities of departed clients, keyed by their client-generated id: a
    // returning client is reattached to the SAME player (id + color + wins) so
    // votes and scores stay attributed to one person — wins included, so a
    // leave+rejoin keeps the player's tally. Cleared per entry on rejoin;
    // capped so long sessions don't grow unbounded. Mirrored to the relay
    // through `onDeparted` so the map survives a host hand-off.
    this.departed = new Map(); // clientId -> { id, name, color, wins, ts }
    this.onDeparted = onDeparted; // (clientId, entry | null) — null = cleared
    this.chat = [];           // last N chat entries: { id, name, text, ts }
    this.nextId = 1;
    this.colorCursor = 0;
  }

  get count() {
    return this.players.size;
  }

  isFull() {
    return this.players.size >= this.maxPlayers;
  }

  add(name, send, clientId = null) {
    // A returning client keeps its previous identity (same player id) — the
    // new hello only refreshes the name. The departed entry carries the win
    // count so a leave+rejoin picks up the player's tally. Skip the reattach
    // when a LIVE player already claims this clientId (e.g. the same browser
    // opened twice): the newcomer is then just another player.
    const prior = clientId && !this.claimsClientId(clientId) ? this.departed.get(clientId) : null;
    if (prior) {
      this.departed.delete(clientId);
      this.onDeparted?.(clientId, null); // identity is live again — tombstone cleared
      const used = new Set([...this.players.values()].map((p) => p.color));
      // Keep the old color unless someone took it in the meantime.
      const color = used.has(prior.color)
        ? (PLAYER_PALETTE.find((c) => !used.has(c)) ?? PLAYER_PALETTE[this.colorCursor++ % PLAYER_PALETTE.length])
        : prior.color;
      const player = { id: prior.id, name, color, wins: prior.wins ?? 0, send, clientId, peerId: null };
      this.players.set(player.id, player);
      return player;
    }
    const id = 'p' + this.nextId++;
    // First unused palette color; fall back to round-robin if all 11 are taken.
    const used = new Set([...this.players.values()].map((p) => p.color));
    const color = PLAYER_PALETTE.find((c) => !used.has(c)) ?? PLAYER_PALETTE[this.colorCursor++ % PLAYER_PALETTE.length];
    const player = { id, name, color, wins: 0, send, clientId, peerId: null };
    this.players.set(id, player);
    return player;
  }

  claimsClientId(clientId) {
    for (const p of this.players.values()) {
      if (p.clientId === clientId) return true;
    }
    return false;
  }

  remove(id) {
    const p = this.players.get(id);
    const had = this.players.delete(id);
    if (had && p?.clientId) {
      // Remember the identity AND the win count so a rejoin (same clientId or
      // just the same name) picks up where the player left off.
      this.parkIdentity(p.clientId, p);
    }
    return had;
  }

  // Remember a departed client's identity, keyed by their client-generated
  // id: a returning hello reattaches to the SAME player — id, color and win
  // count survive the round trip. Capped so long sessions stay bounded.
  parkIdentity(clientId, { id, name, color, wins }) {
    if (!clientId) return;
    const entry = { id, name, color, wins: wins ?? 0, ts: Date.now() };
    this.departed.set(clientId, entry);
    this.onDeparted?.(clientId, entry);
    if (this.departed.size > 50) {
      const oldest = this.departed.keys().next().value;
      this.departed.delete(oldest);
      this.onDeparted?.(oldest, null);
    }
  }

  publicPlayer(p) {
    // peerId rides along so joiners can map player ids to transport peers
    // (needed for host hand-off election + the successor's send targets).
    return { id: p.id, name: p.name, color: p.color, wins: p.wins ?? 0, peerId: p.peerId ?? null };
  }

  // Bump the win counter for each listed player (duplicates ignored). Returns
  // the updated player objects so callers can broadcast their new public shape.
  addWins(ids) {
    const updated = [];
    for (const id of new Set(ids ?? [])) {
      const p = this.players.get(id);
      if (!p) continue;
      p.wins = (p.wins ?? 0) + 1;
      updated.push(p);
    }
    return updated;
  }

  roster() {
    return [...this.players.values()].map((p) => this.publicPlayer(p));
  }

  addChat(entry) {
    this.chat.push(entry);
    if (this.chat.length > this.chatHistoryLimit) {
      this.chat.splice(0, this.chat.length - this.chatHistoryLimit);
    }
    let used = 0;
    for (const e of this.chat) if (e.image) used += e.image.length;
    for (const e of this.chat) {
      if (used <= this.imageBudget) break;
      if (e.image) {
        used -= e.image.length;
        delete e.image;
      }
    }
  }

  broadcast(obj, { except = null } = {}) {
    for (const p of this.players.values()) {
      if (p !== except) p.send(obj);
    }
  }
}
