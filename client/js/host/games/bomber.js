// Bomber: real-time bomberman-style grid battle. Players move on a tiled
// board, drop bombs that explode in a cross, blow up soft blocks (which may
// drop power-ups) and each other. Last player standing wins.
//
// The server owns the whole simulation and runs it on a fixed tick. Clients
// only report input (held direction + bomb presses) and draw whatever the
// per-player view says. The tick interval is skipped when `ctx.noTimer` is
// set (tests drive `tick()` manually — same pattern as blackjack's shoe).
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'bomber',
  name: 'Bomber',
  desc: 'Real-time grid battle: bomb the blocks, grab power-ups, last player standing wins.',
  category: 'action',
  minPlayers: 2,
  maxPlayers: 8,
};

const W = 17;
const H = 13;
const TICK_MS = 100;
const COUNTDOWN_TICKS = 30; // 3s "starting in…" before the round goes live
const FUSE_TICKS = 22;      // ~2.2s from drop to boom
const FLAME_TICKS = 5;      // flames linger ~0.5s
const BASE_MOVE_MS = 210;   // ms per grid step at speed level 0
const MIN_MOVE_MS = 110;
const MOVE_STEP_MS = 25;    // speed-up per ⚡ power-up
const MAX_BOMBS = 8;
const MAX_RANGE = 8;
const MAX_SPEED = 5;
const SOFT_CHANCE = 0.62;   // of the free cells that become soft blocks
const DROP_CHANCE = 0.3;    // a destroyed soft block drops a power-up
const SUDDEN_TICKS = 1200;  // 2 min of play, then walls start closing in
const SUDDEN_EVERY = 30;    // one new hard block every 3s from then on

const DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
const key = (x, y) => `${x},${y}`;

// Open cells next to the border; players spawn here, first come first served.
const SPAWNS = [
  [1, 1], [W - 2, 1], [1, H - 2], [W - 2, H - 2],
  [(W - 1) / 2, 1], [(W - 1) / 2, H - 2], [1, (H - 1) / 2], [W - 2, (H - 1) / 2],
];

export function create(ctx) {
  const session = new Bomber(ctx, typeof ctx.rng === 'function' ? ctx.rng : Math.random);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

function shuffle(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

class Bomber {
  constructor(ctx, rng) {
    this.ctx = ctx;
    this.rng = rng;
    this.phase = 'countdown'; // countdown | play | over
    this.tickN = 0;
    this.grid = null;         // H rows of W chars: '#' hard, '*' soft, '.' floor
    this.players = new Map(); // id -> { id, x, y, alive, dir, lastMove, moveMs, bombsMax, range, speedLvl }
    this.bombs = [];          // { x, y, owner, ticks, range }
    this.flames = new Map();  // "x,y" -> ticks left
    this.powerups = new Map(); // "x,y" -> 'bomb' | 'flame' | 'speed'
    this.deaths = [];         // ids in death order (worst first)
    this.spectators = [];     // ids of players who joined mid-round
    this.drawOffers = new Set(); // alive players offering a mutual draw (sudden death only)
    this.draw = false;
    this.standings = null;
    this.winners = [];
    this.endAt = null; // tick when a decided round flips to 'over' (lets flames render)
    this.timer = null;
  }

  start() {
    this.buildGrid();
    const spots = shuffle([...SPAWNS], this.rng);
    this.ctx.players().forEach((p, i) => {
      const [x, y] = spots[i % spots.length];
      this.players.set(p.id, {
        id: p.id, x, y, alive: true, dir: null, lastMove: 0,
        moveMs: BASE_MOVE_MS, bombsMax: 1, range: 2, speedLvl: 1,
      });
    });
    this.arm();
    this.ctx.sendViews();
  }

  buildGrid() {
    this.grid = [];
    for (let y = 0; y < H; y++) {
      const row = [];
      for (let x = 0; x < W; x++) {
        if (x === 0 || y === 0 || x === W - 1 || y === H - 1) row.push('#');
        else if (x % 2 === 0 && y % 2 === 0) row.push('#'); // pillar grid
        else if (this.rng() < SOFT_CHANCE) row.push('*');
        else row.push('.');
      }
      this.grid.push(row);
    }
    // Spawn zones: the spot plus its open neighbours stay clear.
    for (const [sx, sy] of SPAWNS) {
      for (const [x, y] of [[sx, sy], [sx + 1, sy], [sx - 1, sy], [sx, sy + 1], [sx, sy - 1]]) {
        if (this.grid[y]?.[x] === '*') this.grid[y][x] = '.';
      }
    }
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
    const p = this.players.get(player.id);
    if (!p || this.phase !== 'play') return false;
    switch (msg.action) {
      case 'dir': {
        if (msg.dir !== null && !DIRS[msg.dir]) return false;
        if (!p.alive) return false;
        p.dir = msg.dir;
        return true;
      }
      case 'bomb': {
        if (!p.alive) return false;
        if (this.bombAt(p.x, p.y)) return false;
        const owned = this.bombs.filter((b) => b.owner === p.id).length;
        if (owned >= p.bombsMax) return false;
        this.bombs.push({ x: p.x, y: p.y, owner: p.id, ticks: FUSE_TICKS, range: p.range });
        return true;
      }
      case 'draw': {
        // Sudden death can stall into a stand-off — alive players may offer a
        // mutual draw once it begins. Every alive player offering ends the
        // round as a draw; clicking again takes the offer back.
        if (this.endAt !== null || !p.alive) return false;
        if (!this.suddenActive()) return false;
        const aliveIds = [...this.players.values()].filter((q) => q.alive).map((q) => q.id);
        if (aliveIds.length < 2) return false;
        if (this.drawOffers.has(p.id)) this.drawOffers.delete(p.id);
        else this.drawOffers.add(p.id);
        if (aliveIds.every((id) => this.drawOffers.has(id))) {
          this.finish(aliveIds, true);
        }
        return true;
      }
      default:
        return false;
    }
  }

  bombAt(x, y) {
    return this.bombs.some((b) => b.x === x && b.y === y);
  }

  canEnter(x, y) {
    return this.grid[y]?.[x] === '.' && !this.bombAt(x, y);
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
    this.movePlayers();
    for (const b of this.bombs) b.ticks -= 1;
    this.explodeDue();
    this.ageFlames();
    this.reapDead();
    this.suddenDeath();
    const alive = [...this.players.values()].filter((p) => p.alive);
    if (alive.length <= 1) {
      // Round decided: keep ticking for a moment so the killing flames are
      // actually rendered before the results screen takes over.
      if (this.endAt === null) this.endAt = this.tickN + FLAME_TICKS + 11;
      else if (this.tickN >= this.endAt) {
        this.finish(alive.map((p) => p.id));
        return;
      }
    }
    this.ctx.sendViews();
  }

  movePlayers() {
    const now = Date.now();
    for (const p of this.players.values()) {
      if (!p.alive || !p.dir) continue;
      if (now - p.lastMove < p.moveMs) continue;
      const [dx, dy] = DIRS[p.dir];
      const nx = p.x + dx;
      const ny = p.y + dy;
      if (!this.canEnter(nx, ny)) continue; // bumping a wall costs no cooldown
      p.x = nx;
      p.y = ny;
      p.lastMove = now;
      const pu = this.powerups.get(key(nx, ny));
      if (pu) {
        this.powerups.delete(key(nx, ny));
        this.applyPowerup(p, pu);
      }
    }
  }

  applyPowerup(p, type) {
    if (type === 'bomb') p.bombsMax = Math.min(MAX_BOMBS, p.bombsMax + 1);
    else if (type === 'flame') p.range = Math.min(MAX_RANGE, p.range + 1);
    else if (type === 'speed') {
      p.speedLvl = Math.min(MAX_SPEED, p.speedLvl + 1);
      p.moveMs = Math.max(MIN_MOVE_MS, p.moveMs - MOVE_STEP_MS);
    }
  }

  explodeDue() {
    for (;;) {
      const due = this.bombs.filter((b) => b.ticks <= 0);
      if (due.length === 0) break;
      for (const b of due) this.bombs.splice(this.bombs.indexOf(b), 1);
      for (const b of due) this.explode(b); // chains set ticks=0 → next sweep
    }
  }

  explode(bomb) {
    this.addFlame(bomb.x, bomb.y);
    for (const [dx, dy] of Object.values(DIRS)) {
      for (let i = 1; i <= bomb.range; i++) {
        const x = bomb.x + dx * i;
        const y = bomb.y + dy * i;
        const c = this.grid[y]?.[x];
        if (c === undefined || c === '#') break;
        if (c === '*') {
          this.grid[y][x] = '.';
          if (this.rng() < DROP_CHANCE && !this.powerups.has(key(x, y))) {
            this.powerups.set(key(x, y), ['bomb', 'flame', 'speed'][Math.floor(this.rng() * 3)]);
          }
          this.addFlame(x, y);
          break; // soft blocks absorb the blast
        }
        this.addFlame(x, y);
        const other = this.bombs.find((b) => b.x === x && b.y === y);
        if (other) other.ticks = 0; // chain reaction
      }
    }
  }

  addFlame(x, y) {
    this.flames.set(key(x, y), FLAME_TICKS);
  }

  ageFlames() {
    for (const [k, ticks] of this.flames) {
      if (ticks <= 1) this.flames.delete(k);
      else this.flames.set(k, ticks - 1);
    }
  }

  reapDead() {
    for (const p of this.players.values()) {
      if (p.alive && this.flames.has(key(p.x, p.y))) {
        p.alive = false;
        this.deaths.push(p.id);
      }
    }
  }

  suddenDeath() {
    const t = this.tickN - COUNTDOWN_TICKS; // play time, countdown excluded
    if (t < SUDDEN_TICKS || (t - SUDDEN_TICKS) % SUDDEN_EVERY !== 0) return;
    const spots = [];
    for (let y = 1; y < H - 1; y++) {
      for (let x = 1; x < W - 1; x++) {
        if (this.grid[y][x] !== '.') continue;
        if ([...this.players.values()].some((p) => p.x === x && p.y === y)) continue;
        if (this.bombAt(x, y) || this.powerups.has(key(x, y))) continue;
        spots.push([x, y]);
      }
    }
    if (spots.length === 0) return;
    const [x, y] = spots[Math.floor(this.rng() * spots.length)];
    this.grid[y][x] = '#';
  }

  suddenActive() {
    return this.phase === 'play' && this.tickN - COUNTDOWN_TICKS >= SUDDEN_TICKS;
  }

  finish(aliveIds, draw = false) {
    this.phase = 'over';
    this.stop();
    // Winners (or, on a draw, every survivor) share place 1; the rest rank by
    // how long they survived.
    const order = [...aliveIds, ...[...this.deaths].reverse()];
    this.standings = order.map((id, i) => ({ id, place: i < aliveIds.length ? 1 : i + 1 }));
    this.winners = draw ? [] : aliveIds;
    this.draw = draw;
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
    const p = this.players.get(id);
    if (p) {
      if (p.alive) {
        p.alive = false;
        this.deaths.push(id);
      }
      this.players.delete(id);
    }
    this.spectators = this.spectators.filter((s) => s !== id);
    if (this.players.size === 0) {
      this.stop();
      this.ctx.abort('Bomber cancelled — everyone left.');
      return;
    }
    if (this.phase === 'play') {
      const alive = [...this.players.values()].filter((q) => q.alive);
      if (alive.length <= 1) this.finish(alive.map((q) => q.id));
    }
  }

  // ---------- per-player view ----------

  // Re-arm the tick loop a migration froze (the raw interval handle never
  // survives the host change).
  resume() {
    if (this.phase !== 'over') this.arm();
  }

  view(id) {
    const me = this.players.get(id);
    const base = {
      game: meta.id,
      phase: this.phase,
      w: W,
      h: H,
      grid: this.grid.map((row) => row.join('')),
      players: [...this.players.values()].map((p) => ({
        id: p.id, x: p.x, y: p.y, alive: p.alive,
        bombs: p.bombsMax, range: p.range, speed: p.speedLvl,
      })),
      bombs: this.bombs.map((b) => ({ x: b.x, y: b.y, owner: b.owner })),
      flames: [...this.flames.keys()].map((k) => {
        const [x, y] = k.split(',').map(Number);
        return { x, y };
      }),
      powerups: [...this.powerups].map(([k, type]) => {
        const [x, y] = k.split(',').map(Number);
        return { x, y, type };
      }),
      countdown: this.phase === 'countdown' ? Math.ceil((COUNTDOWN_TICKS - this.tickN) / 10) : 0,
      sudden: this.suddenActive(),
      suddenIn: this.phase === 'play'
        ? Math.max(0, Math.ceil((SUDDEN_TICKS - (this.tickN - COUNTDOWN_TICKS)) / 10))
        : null,
      drawOffers: [...this.drawOffers],
      spectators: [...this.spectators],
      // The arena is shared — every living player holds the turn from the
      // positioning countdown through the round.
      turn: this.phase === 'play' || this.phase === 'countdown'
        ? [...this.players.values()].filter((p) => p.alive).map((p) => p.id)
        : null,
      master: null,
    };
    if (me) base.you = { alive: me.alive, bombs: me.bombsMax, range: me.range, speed: me.speedLvl };
    if (this.phase === 'over') base.result = { standings: this.standings, winners: this.winners, draw: this.draw };
    return base;
  }
}
