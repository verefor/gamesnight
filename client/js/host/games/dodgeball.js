// Dodgeball: real-time team dodgeball played with the shared mouse cursors.
// Two teams face off across a center line — your cursor IS your player,
// confined to your own half. Balls spawn on the center line; glide over a
// stationary ball to pick it up, click to throw it along your movement
// direction. A flying ball that touches an opposing player knocks them out.
// Last team standing wins (or most survivors when the clock runs out).
//
// A settings phase precedes the countdown: the table configures friendly
// fire, everyone readies up, then the round begins (ReadyGate, shared with
// the table games). Self-damage is not configurable — a ricochet can always
// knock its thrower out.
//
// Same shape as Bomber/Grid Rush: the host owns the whole simulation on a
// fixed tick and clients only report input. The input here is the pointer
// itself — host.js forwards every (rate-limited) `cursor` message into the
// session via `cursor(id, x, y)`, so no extra per-tick traffic exists beyond
// the ordinary cursor stream. Positions are host-authoritative: each incoming
// cursor sample is clamped into the player's own half before it is stored, so
// a tampered client can never reach across the line. The tick interval is
// skipped when `ctx.noTimer` is set (tests drive `tick()` manually).
import { ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'dodgeball',
  name: 'Dodgeball',
  desc: 'Cursor dodgeball: grab a ball off the center line, click to throw, dodge the rest. Last team standing wins.',
  category: 'action',
  minPlayers: 2,
  maxPlayers: 12,
};

const W = 14;               // court units (cursor 0..1 maps to 0..W / 0..H)
const H = 9;
const TICK_MS = 100;
const COUNTDOWN_TICKS = 30; // 3s "starting in…" before the round goes live
const ROUND_TICKS = 1500;   // 2.5 min of play, then most survivors wins
const MAX_BALLS = 8;        // cap on balls in play (any state)
const SPAWN_EVERY = 75;     // ticks between ball spawns (~7.5s)
const SPAWN_JITTER = 16;    // ±1.6s of jitter on the spawn cadence
const THROW_SPEED = 1.5;    // court units per tick
const BOUNCE_DAMP = 0.72;   // speed kept per wall bounce
const IDLE_SPEED = 0.45;    // below this a ball settles and becomes grabbable
const AVATAR_R = 0.35;      // player avatar radius (matches the rendered dot)
const BALL_R = 0.28;        // ball radius (matches the rendered ball + wall bounce)
const CONTACT_R = AVATAR_R + BALL_R; // hit & pickup radius: exactly visual touch
const GRACE_TICKS = 4;      // the thrower can't be hit by their own ball for ~0.4s
const SUBSTEP = 0.3;        // max ball movement per collision check (no tunneling)
const MARGIN = 0.4;         // avatar confinement inset (walls + center line)
const AIM_WINDOW_MS = 280;  // cursor history used to aim a throw
const MIN_AIM_SPEED = 2.0;  // court units/s — slower aims at the enemy court
const MAX_EVENTS = 12;      // knockout events kept for client popups

// Center-line spawn spots: center first, then alternating depths.
const SPAWN_SPOTS = [
  [W / 2, H / 2], [W / 2, 1.5], [W / 2, H - 1.5], [W / 2, 2.9], [W / 2, H - 2.9],
];

export const TEAM_NAME = ['West', 'East'];

export const DEFAULT_SETTINGS = {
  friendlyFire: false, // teammates are safe unless the table turns this on
};

// Validate a partial settings patch (never trust the client). friendlyFire
// accepts a real boolean or the 'on'/'off' strings a <select> sends.
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.friendlyFire !== undefined) {
    out.friendlyFire =
      patch.friendlyFire === true || patch.friendlyFire === 'on' || patch.friendlyFire === 'true';
  }
  return out;
}

export function create(ctx) {
  const session = new Dodgeball(ctx, typeof ctx.rng === 'function' ? ctx.rng : Math.random);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Dodgeball {
  constructor(ctx, rng) {
    this.ctx = ctx;
    this.rng = rng;
    this.phase = 'settings'; // settings | countdown | play | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.colors = new Map(); // id -> player color (balls fly in thrower colors)
    this.tickN = 0;
    this.players = new Map(); // id -> { id, team, x, y, spawn, out, kos, samples }
    this.balls = [];          // { n, x, y, vx, vy, state: fly|idle|carried, owner, team, bounces }
    this.events = [];         // recent knockouts, newest last (client popups)
    this.deaths = [];         // ids in death order (worst first)
    this.left = new Map();    // id -> { team, kos } snapshot for players who left
    this.nextBall = 1;
    this.nextSpawn = 0;       // tick when the next ball spawns
    this.spectators = [];     // ids of players who joined mid-round
    this.standings = null;
    this.winners = [];
    this.timer = null;
  }

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  // Settings done — seat the teams and start the countdown.
  beginCountdown() {
    // Teams alternate by join order: even index = West (left), odd = East.
    // Players are stored in join order so views keep a stable roster order.
    const roster = this.ctx.players();
    const teamCount = [Math.ceil(roster.length / 2), Math.floor(roster.length / 2)];
    const seen = [0, 0];
    roster.forEach((p, i) => {
      const team = i % 2;
      const idx = seen[team]++;
      // Back-line spawn spots, spread evenly over the team's depth.
      const y = MARGIN + ((idx + 1) * (H - 2 * MARGIN)) / (teamCount[team] + 1);
      const x = team === 0 ? 1.2 : W - 1.2;
      this.players.set(p.id, {
        id: p.id, team, x, y, spawn: { x, y }, out: false, kos: 0, samples: [],
      });
      this.colors.set(p.id, p.color);
    });
    this.nextSpawn = COUNTDOWN_TICKS + SPAWN_EVERY;
    this.readyGate.clear();
    this.phase = 'countdown';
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

  // Pointer stream from host.js (already validated + rate-limited there).
  // Samples feed throw aiming; from the countdown onward the sample also
  // moves the avatar, clamped into the player's own half — the court line is
  // host-enforced. Moving during the countdown lets everyone take up their
  // position in full view before the round goes live.
  cursor(id, x, y) {
    const p = this.players.get(id);
    if (!p || p.out || this.phase === 'over') return;
    const cx = this.clampX(p.team, x * W);
    const cy = Math.min(H - MARGIN, Math.max(MARGIN, y * H));
    const now = Date.now();
    p.samples.push({ x: cx, y: cy, t: now });
    while (p.samples.length > 8 || (p.samples.length > 2 && now - p.samples[0].t > 500)) {
      p.samples.shift();
    }
    if (this.phase === 'play' || this.phase === 'countdown') {
      p.x = cx;
      p.y = cy;
    }
  }

  clampX(team, x) {
    const min = team === 0 ? MARGIN : W / 2 + MARGIN;
    const max = team === 0 ? W / 2 - MARGIN : W - MARGIN;
    return Math.min(max, Math.max(min, x));
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'throw': {
        if (this.phase !== 'play') return false;
        const p = this.players.get(player.id);
        if (!p || p.out) return false;
        const ball = this.balls.find((b) => b.state === 'carried' && b.owner === p.id);
        if (!ball) return false; // nothing to throw
        this.throwBall(p, ball);
        return true;
      }
      default:
        return false;
    }
  }

  // ---------- settings phase ----------

  actionSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    Object.assign(this.settings, clampSettings(patch, this.settings));
    return true; // manager re-sends views to everyone
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.readyGate.toggle(player.id);
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.beginCountdown();
    return true;
  }

  throwBall(p, ball) {
    ball.state = 'fly';
    ball.owner = p.id;
    ball.team = p.team;
    ball.x = p.x;
    ball.y = p.y;
    ball.bounces = 0;
    ball.grace = GRACE_TICKS; // the thrower can't be hit by their own ball yet
    ball.color = this.colors.get(p.id) ?? null; // balls fly in the thrower's color
    const dir = this.aimDir(p);
    ball.vx = dir[0] * THROW_SPEED;
    ball.vy = dir[1] * THROW_SPEED;
  }

  // Aim = recent cursor movement direction (smoothed over AIM_WINDOW_MS).
  // A still cursor throws toward the middle of the enemy court instead.
  aimDir(p) {
    const now = Date.now();
    const s = p.samples;
    if (s.length >= 2) {
      let a = s[0];
      for (const sample of s) {
        if (now - sample.t <= AIM_WINDOW_MS) { a = sample; break; }
      }
      const b = s[s.length - 1];
      const dt = Math.max(1, b.t - a.t);
      // No minimum-dt gate: a fast flick over a few ms is a real aim, and the
      // speed threshold below already filters cursor jitter.
      const vx = ((b.x - a.x) / dt) * 1000;
      const vy = ((b.y - a.y) / dt) * 1000;
      const speed = Math.hypot(vx, vy);
      if (speed >= MIN_AIM_SPEED) return [vx / speed, vy / speed];
    }
    const tx = p.team === 0 ? (3 * W) / 4 : W / 4;
    const dx = tx - p.x;
    const dy = H / 2 - p.y;
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
  }

  carrying(pid) {
    return this.balls.some((b) => b.state === 'carried' && b.owner === pid);
  }

  spawnBall() {
    const [x, y] = SPAWN_SPOTS[Math.floor(this.rng() * SPAWN_SPOTS.length)];
    this.balls.push({
      n: this.nextBall++, x, y, vx: 0, vy: 0,
      state: 'idle', owner: null, team: null, bounces: 0,
    });
    this.nextSpawn = this.tickN + SPAWN_EVERY + Math.floor(this.rng() * (2 * SPAWN_JITTER + 1)) - SPAWN_JITTER;
  }

  // ---------- the tick ----------

  tick() {
    this.tickN += 1;
    if (this.phase === 'countdown') {
      if (this.tickN >= COUNTDOWN_TICKS) {
        this.phase = 'play';
        this.spawnBall(); // first ball drops on the center line at GO
      }
      this.ctx.sendViews();
      return;
    }
    if (this.phase !== 'play') return;
    this.moveBalls();
    this.pickups();
    if (this.tickN >= this.nextSpawn && this.balls.length < MAX_BALLS) this.spawnBall();
    this.events = this.events.slice(-MAX_EVENTS);

    const alive = [[], []];
    for (const p of this.players.values()) if (!p.out) alive[p.team].push(p.id);
    if (alive[0].length === 0 || alive[1].length === 0) {
      this.finish(alive[0].length > 0 ? alive[0] : alive[1]);
      return;
    }
    const t = this.tickN - COUNTDOWN_TICKS;
    if (t >= ROUND_TICKS) {
      // Clock ran out: the bigger surviving team wins, a tie is a draw.
      if (alive[0].length === alive[1].length) this.finish([], true);
      else this.finish(alive[0].length > alive[1].length ? alive[0] : alive[1]);
      return;
    }
    this.ctx.sendViews();
  }

  moveBalls() {
    for (const b of this.balls) {
      if (b.state !== 'fly') continue;
      if (b.grace > 0) b.grace -= 1;
      // Substep the flight so a fast ball can never tunnel through a player:
      // each substep moves ≤ SUBSTEP units along the current velocity and runs
      // its own contact test (direction refreshes after every bounce).
      const steps = Math.max(1, Math.ceil(Math.hypot(b.vx, b.vy) / SUBSTEP));
      for (let i = 0; i < steps && b.state === 'fly'; i++) {
        const sp = Math.hypot(b.vx, b.vy) || 1;
        const k = Math.min(SUBSTEP, sp) / sp;
        b.x += b.vx * k;
        b.y += b.vy * k;
        let bounced = false;
        if (b.x < BALL_R) { b.x = BALL_R + (BALL_R - b.x); b.vx = Math.abs(b.vx) * BOUNCE_DAMP; bounced = true; }
        else if (b.x > W - BALL_R) { b.x = (W - BALL_R) - (b.x - (W - BALL_R)); b.vx = -Math.abs(b.vx) * BOUNCE_DAMP; bounced = true; }
        if (b.y < BALL_R) { b.y = BALL_R + (BALL_R - b.y); b.vy = Math.abs(b.vy) * BOUNCE_DAMP; bounced = true; }
        else if (b.y > H - BALL_R) { b.y = (H - BALL_R) - (b.y - (H - BALL_R)); b.vy = -Math.abs(b.vy) * BOUNCE_DAMP; bounced = true; }
        if (bounced) b.bounces += 1;
        this.hitCheck(b);
      }
      if (b.state === 'fly' && Math.hypot(b.vx, b.vy) < IDLE_SPEED) {
        b.state = 'idle';
        b.vx = 0;
        b.vy = 0;
        b.owner = null;
        b.team = null;
      }
    }
  }

  // Contact test for one flying ball against every alive player. Teammates
  // are safe; the thrower is safe only during their post-throw grace window —
  // after that a ricochet can knock them out too. Returns true on a hit
  // (the ball drops where it landed).
  hitCheck(b) {
    for (const p of this.players.values()) {
      if (p.out) continue;
      if (!this.settings.friendlyFire && p.team === b.team && p.id !== b.owner) continue; // teammates safe unless FF
      if (p.id === b.owner && b.grace > 0) continue;        // thrower grace (self-damage always on)
      if (Math.hypot(p.x - b.x, p.y - b.y) < CONTACT_R) {
        p.out = true;
        this.deaths.push(p.id);
        const thrower = this.players.get(b.owner);
        if (thrower) thrower.kos += 1; // a self-KO still counts as your KO
        this.events.push({ n: this.nextBall++, x: b.x, y: b.y, kind: 'ko', id: b.owner });
        b.state = 'idle'; // the ball drops where the hit landed
        b.vx = 0;
        b.vy = 0;
        b.owner = null;
        b.team = null;
        return true;
      }
    }
    return false;
  }

  pickups() {
    for (const b of this.balls) {
      if (b.state !== 'idle') continue;
      let best = null;
      let bestD = CONTACT_R;
      for (const p of this.players.values()) {
        if (p.out || this.carrying(p.id)) continue;
        const d = Math.hypot(p.x - b.x, p.y - b.y);
        if (d < bestD) { bestD = d; best = p; } // map order breaks ties
      }
      if (best) {
        b.state = 'carried';
        b.owner = best.id;
        b.team = best.team;
      }
    }
  }

  finish(winnerIds, draw = false) {
    this.phase = 'over';
    this.stop();
    this.winners = [...winnerIds];
    // Winners (or, on a draw, every survivor) share place 1; surviving losers
    // come next; the rest rank by death order, most recent first.
    const winnerSet = new Set(this.winners);
    const survivors = [...this.players.values()].filter((p) => !p.out).map((p) => p.id);
    const survivorLosers = survivors.filter((id) => !winnerSet.has(id));
    const deadStart = draw ? 2 : 3;
    const order = [
      ...this.winners.map((id) => ({ id, place: 1 })),
      ...(draw ? survivors : survivorLosers).map((id) => ({ id, place: draw ? 1 : 2 })),
      ...[...this.deaths].reverse().map((id, i) => ({ id, place: deadStart + i })),
    ];
    this.standings = order.map((e) => {
      const p = this.players.get(e.id) ?? this.left.get(e.id);
      return { ...e, team: p ? p.team : 0, kos: p ? p.kos : 0 };
    });
    this.ctx.sendViews(); // final views (result included) before ending
    this.ctx.end();
  }

  playerJoined(player) {
    if (this.phase === 'over') return;
    this.colors.set(player.id, player.color);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers ready up themselves
      return;
    }
    // Mid-round joiners wait for the next game — the court is already live.
    if (!this.spectators.includes(player.id)) this.spectators.push(player.id);
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    this.readyGate.drop(id);
    if (this.phase === 'settings') {
      if (this.ctx.players().length === 0) {
        this.ctx.abort('Dodgeball cancelled — everyone left.');
      }
      return;
    }
    const p = this.players.get(id);
    if (p) {
      if (!p.out) {
        p.out = true;
        this.deaths.push(id);
        const ball = this.balls.find((b) => b.state === 'carried' && b.owner === id);
        if (ball) {
          ball.state = 'idle';
          ball.x = p.x;
          ball.y = p.y;
          ball.owner = null;
          ball.team = null;
        }
      }
      // Keep standings data (team, KOs) for the leaver, then free the seat.
      this.left.set(id, { team: p.team, kos: p.kos });
      this.players.delete(id);
    }
    this.spectators = this.spectators.filter((s) => s !== id);
    if (this.players.size === 0) {
      this.stop();
      this.ctx.abort('Dodgeball cancelled — everyone left.');
      return;
    }
    if (this.phase === 'play' || this.phase === 'countdown') {
      const alive = [[], []];
      for (const q of this.players.values()) if (!q.out) alive[q.team].push(q.id);
      if (alive[0].length === 0 || alive[1].length === 0) {
        this.finish(alive[0].length > 0 ? alive[0] : alive[1]);
      }
    }
  }

  // ---------- per-player view ----------

  // Re-arm the tick loop a migration froze (the raw interval handle never
  // survives the host change).
  resume() {
    if (this.phase !== 'over') this.arm();
  }

  view(id) {
    const carriedBy = new Map();
    for (const b of this.balls) {
      if (b.state === 'carried') carriedBy.set(b.owner, b.n);
    }
    const base = {
      game: meta.id,
      phase: this.phase,
      w: W,
      h: H,
      settings: { ...this.settings },
      players: [...this.players.values()].map((p) => ({
        id: p.id, team: p.team, x: p.x, y: p.y, out: p.out,
        carry: carriedBy.has(p.id), kos: p.kos,
      })),
      balls: this.balls.filter((b) => b.state !== 'carried')
        .map((b) => ({ n: b.n, x: b.x, y: b.y, s: b.state, color: b.color })),
      events: [...this.events],
      countdown: this.phase === 'countdown' ? Math.ceil((COUNTDOWN_TICKS - this.tickN) / 10) : 0,
      timeLeft: this.phase === 'play'
        ? Math.max(0, Math.ceil((ROUND_TICKS - (this.tickN - COUNTDOWN_TICKS)) / 10))
        : null,
      spectators: [...this.spectators],
      // The court is shared — every player still in holds the turn from the
      // positioning countdown through the round.
      turn: this.phase === 'play' || this.phase === 'countdown'
        ? [...this.players.values()].filter((p) => !p.out).map((p) => p.id)
        : null,
      master: null,
    };
    if (this.phase === 'settings') {
      // Settings screen payload: the roster count drives the ready counter.
      return {
        ...base,
        players: this.ctx.players().length,
        ready: this.readyGate.toObject(),
        balls: [],
        events: [],
      };
    }
    const me = this.players.get(id);
    if (me) {
      base.you = {
        team: me.team, out: me.out, carry: carriedBy.has(me.id), kos: me.kos,
      };
    }
    if (this.phase === 'over') base.result = { standings: this.standings, winners: this.winners };
    return base;
  }
}
