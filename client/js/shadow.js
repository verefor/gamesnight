// HostShadow: every joiner mirrors the room state from the host's broadcasts.
// When the host tab disappears, the elected successor promotes its shadow to
// a real HostCore (see net.js adoption) — same room code, no re-join, roster,
// chat and votes survive. A round that was running continues under the
// successor from the session checkpoint the host persisted to the relay (see
// session-snapshot.js); the shadow itself carries no game state.

// Deterministic successor election: lowest player id among the players that
// are neither the dead host, nor known-failed, and are either us or still
// connected at the transport level. Pure function so tests can drive it.
export function pickHost(players, youId, hostId, livePeerIds, failedIds) {
  const candidates = players
    .filter((p) => p.id !== hostId)
    .filter((p) => !failedIds.has(p.id))
    .filter((p) => p.id === youId || (p.peerId && livePeerIds.has(p.peerId)))
    .sort((a, b) => numericId(a.id) - numericId(b.id));
  return candidates[0] ?? null;
}

function numericId(id) {
  const n = parseInt(String(id).slice(1), 10);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

export class HostShadow {
  constructor() {
    this.reset();
  }

  reset() {
    this.you = null;      // our own player id
    this.hostId = null;   // current host's player id
    this.players = new Map(); // id -> { id, name, color, peerId }
    this.chat = [];       // mirror of the chat history
    this.phase = 'lobby'; // lobby | game | ended
    this.votes = {};      // lobby game votes
    this.endVotes = {};   // results-screen votes
    this.quitVotes = {};
    this.lastGameId = null;
  }

  apply(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case 'welcome': {
        this.you = msg.you;
        this.hostId = msg.hostId ?? null;
        this.players = new Map((msg.players ?? []).map((p) => [p.id, { ...p }]));
        this.chat = [...(msg.chat ?? [])];
        this.phase = 'lobby';
        this.votes = {};
        this.endVotes = {};
        this.quitVotes = {};
        break;
      }
      case 'join':
        if (msg.player?.id) this.players.set(msg.player.id, { ...msg.player });
        break;
      case 'leave':
        this.players.delete(msg.id);
        // Rides along on the host-hand-off leave: the departing host's
        // successor announces itself, so the NEXT election names the right
        // host (a second hand-off must park the SECOND host's identity, not
        // the first one's).
        if (msg.hostId) this.hostId = msg.hostId;
        break;
      case 'update':
        if (msg.player?.id) {
          const p = this.players.get(msg.player.id);
          if (p) {
            p.name = msg.player.name;
            p.color = msg.player.color;
            p.wins = msg.player.wins ?? p.wins ?? 0;
          }
        }
        break;
      case 'pings':
        // The pings broadcast carries the host's player id, so the star and
        // the election stay correct even if a leave broadcast was missed.
        if (msg.hostId) this.hostId = msg.hostId;
        break;
      case 'chat':
        this.chat.push({ id: msg.id, name: msg.name, text: msg.text, ts: msg.ts });
        if (this.chat.length > 50) this.chat.splice(0, this.chat.length - 50);
        break;
      case 'lobby':
        this.phase = 'lobby';
        this.votes = { ...(msg.votes ?? {}) };
        this.quitVotes = {};
        this.endVotes = {};
        break;
      case 'gameStart':
        this.phase = 'game';
        this.lastGameId = msg.game;
        this.votes = {};
        this.quitVotes = {};
        this.endVotes = {};
        break;
      case 'game':
        this.phase = 'game';
        break;
      case 'quitVotes':
        this.quitVotes = { ...(msg.votes ?? {}) };
        break;
      case 'gameOver':
        this.phase = msg.aborted ? 'lobby' : 'ended';
        if (msg.aborted) this.quitVotes = {};
        break;
      case 'ended':
        this.phase = 'ended';
        this.lastGameId = msg.game;
        this.endVotes = { ...(msg.votes ?? {}) };
        break;
      default:
        break; // cursors/game/warn/... — nothing the shadow needs
    }
  }

  // Snapshot for adoption: everything the successor needs to rebuild the
  // room. Game-phase snapshots report the lobby phase — game state is not
  // mirrored here (a running round's state arrives separately, from the
  // relay's session checkpoint).
  snapshot() {
    const hadGame = this.phase === 'game';
    const phase = hadGame ? 'lobby' : this.phase;
    return {
      selfId: this.you,
      oldHostId: this.hostId,
      oldHostName: this.players.get(this.hostId)?.name ?? 'The host',
      players: [...this.players.values()].map((p) => ({
        id: p.id,
        name: p.name,
        color: p.color,
        wins: p.wins ?? 0,
        peerId: p.peerId ?? null,
      })),
      chat: [...this.chat],
      phase,
      hadGame,
      votes: phase === 'lobby' ? { ...this.votes } : {},
      endVotes: phase === 'ended' ? { ...this.endVotes } : {},
      lastGameId: phase === 'ended' ? this.lastGameId : null,
    };
  }
}
