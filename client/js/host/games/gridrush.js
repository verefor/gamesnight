// Grid Rush: real-time reflex free-for-all. Tiles light up on a shared grid —
// normal tiles are worth 1 point, gold tiles 3 — and the first player to click
// a lit tile claims it before it decays. Most points when the clock runs out
// wins.
//
// Same shape as Bomber: the server owns the whole simulation on a fixed tick
// and clients only report clicks. The tick interval is skipped when
// `ctx.noTimer` is set (tests drive `tick()` manually).
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'gridrush',
  name: 'Grid Rush',
  desc: 'Real-time reflex free-for-all: tiles light up on the shared grid — first click claims the points.',
  category: 'action',
  minPlayers: 2,
  maxPlayers: 12,
};

const W = 14;
const H = 9;
const TICK_MS = 100;
const COUNTDOWN_TICKS = 30;  // 3s "starting in…" before the round goes live
const ROUND_TICKS = 900;     // 90 seconds of play
const TILE_LIFE = 32;        // a normal tile stays lit ~3.2s
const GOLD_LIFE = 24;        // gold is rarer *and* shorter-lived
const GOLD_CHANCE = 0.2;     // 1 in 5 tiles is gold
const GAP_MIN = 8;           // ticks between spawns (avg one tile ~1.2s)
const GAP_MAX = 16;
const MAX_TILES = 8;         // cap on simultaneously lit tiles
const GRACE_TICKS = 2;       // claimable ~200ms after it stops rendering —
                             // covers view staleness so clicks never feel swallowed

const key = (x, y) => `${x},${y}`;

export function create(ctx) {
  const session = new GridRush(ctx, typeof ctx.rng === 'function' ? ctx.rng : Math.random);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class GridRush {
  constructor(ctx, rng) {
    this.ctx = ctx;
    this.rng = rng;
    this.phase = 'countdown';  // countdown | play | over
    this.tickN = 0;
    this.tiles = new Map();    // "x,y" -> { x, y, v, ttl, n }
    this.scores = new Map();   // id -> { points, claims }
    this.claims = [];          // recent claims, newest last (for client popups)
    this.nextSeq = 0;          // unique tile/claim ids for client-side effects
    this.nextSpawn = 0;        // tick when the next tile lights up
    this.spectators = [];      // ids of players who joined mid-round
    this.standings = null;
    this.winners = [];
    this.timer = null;
  }

  start() {
    for (const p of this.ctx.players()) this.scores.set(p.id, { points: 0, claims: 0 });
    this.nextSpawn = COUNTDOWN_TICKS + 3; // first tile just after GO
    this.arm();
    this.ctx.sendViews();
  }

  arm() {
    if (this.ctx.noTimer) return; // tests drive tick() by hand
    this.timer = setInterval(() => this.tick(), TICK_MS);
    this.timer.unref?.(); // a dying room must not be kept alive by its own game
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  action(player, msg) {
    if (msg.action !== 'claim') return false;
    if (this.phase !== 'play') return false;
    if (!this.scores.has(player.id)) return false; // mid-round joiner: spectating
    const x = msg.x;
    const y = msg.y;
    if (!Number.isInteger(x) || !Number.isInteger(y)) return false;
    if (x < 0 || y < 0 || x >= W || y >= H) return false;
    const tile = this.tiles.get(key(x, y));
    if (!tile) return false; // dark tile — free, but nothing happens
    this.tiles.delete(key(x, y));
    const s = this.scores.get(player.id);
    s.points += tile.v;
    s.claims += 1;
    this.nextSeq += 1;
    this.claims.push({ n: this.nextSeq, x, y, id: player.id, v: tile.v });
    if (this.claims.length > 12) this.claims.shift();
    return true;
  }

  // ---------- the tick ----------

  tick() {
    this.tickN += 1;
    if (this.phase === 'countdown') {
      if (this.tickN >= COUNTDOWN_TICKS) this.phase = 'play';
      this.ctx.sendViews();
      return;
    }
    if (this.phase !== 'play') return;
    if (this.tickN >= this.nextSpawn && this.tiles.size < MAX_TILES) this.spawn();
    for (const [k, tile] of this.tiles) {
      if (tile.ttl < -GRACE_TICKS) this.tiles.delete(k);
      else tile.ttl -= 1;
    }
    if (this.tickN - COUNTDOWN_TICKS >= ROUND_TICKS) {
      this.finish(false);
      return;
    }
    this.ctx.sendViews();
  }

  spawn() {
    const free = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!this.tiles.has(key(x, y))) free.push([x, y]);
      }
    }
    if (free.length === 0) return;
    const [x, y] = free[Math.floor(this.rng() * free.length)];
    const v = this.rng() < GOLD_CHANCE ? 3 : 1;
    this.nextSeq += 1;
    this.tiles.set(key(x, y), { x, y, v, ttl: v === 3 ? GOLD_LIFE : TILE_LIFE, n: this.nextSeq });
    this.nextSpawn = this.tickN + GAP_MIN + Math.floor(this.rng() * (GAP_MAX - GAP_MIN + 1));
  }

  finish(singleSurvivor = false) {
    this.phase = 'over';
    this.stop();
    const entries = [...this.scores.keys()]
      .map((id) => ({ id, points: this.scores.get(id).points, claims: this.scores.get(id).claims }));
    entries.sort((a, b) => b.points - a.points);
    let place = 0;
    entries.forEach((e, i) => {
      if (i === 0 || e.points < entries[i - 1].points) place = i + 1;
      e.place = place;
    });
    // A lone survivor wins even with zero points; a full round where nobody
    // scored is a "nobody wins" result.
    const top = entries.length ? entries[0].points : 0;
    this.winners = singleSurvivor && entries.length === 1
      ? [entries[0].id]
      : entries.filter((e) => e.points === top && top > 0).map((e) => e.id);
    this.standings = entries;
    this.ctx.sendViews(); // final views (result included) before ending
    this.ctx.end();
  }

  playerJoined(player) {
    if (this.phase === 'over') return;
    // Mid-round joiners wait for the next game — the board is already live.
    if (!this.spectators.includes(player.id)) this.spectators.push(player.id);
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    this.scores.delete(id);
    this.claims = this.claims.filter((c) => c.id !== id);
    this.spectators = this.spectators.filter((s) => s !== id);
    if (this.scores.size === 0) {
      this.stop();
      this.ctx.abort('Grid Rush cancelled — everyone left.');
      return;
    }
    if (this.phase === 'play' && this.scores.size === 1) this.finish(true);
  }

  // ---------- per-player view ----------

  // Re-arm the tick loop a migration froze (the raw interval handle never
  // survives the host change).
  resume() {
    if (this.phase !== 'over') this.arm();
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      w: W,
      h: H,
      tiles: [...this.tiles.values()].filter((t) => t.ttl > 0)
        .map((t) => ({ x: t.x, y: t.y, v: t.v, ttl: t.ttl })),
      scores: [...this.scores.entries()]
        .map(([pid, s]) => ({ id: pid, points: s.points, claims: s.claims }))
        .sort((a, b) => b.points - a.points || a.id.localeCompare(b.id)),
      claims: [...this.claims],
      countdown: this.phase === 'countdown' ? Math.ceil((COUNTDOWN_TICKS - this.tickN) / 10) : 0,
      timeLeft: this.phase === 'play'
        ? Math.max(0, Math.ceil((ROUND_TICKS - (this.tickN - COUNTDOWN_TICKS)) / 10))
        : null,
      spectators: [...this.spectators],
      // Everyone claims tiles at once while the round is live.
      turn: this.phase === 'play' ? [...this.scores.keys()] : null,
      master: null,
    };
    const me = this.scores.get(id);
    if (me) base.you = { points: me.points, claims: me.claims };
    if (this.phase === 'over') base.result = { standings: this.standings, winners: this.winners };
    return base;
  }
}
