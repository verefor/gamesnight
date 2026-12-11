// Free Draw: a shared whiteboard. Everyone draws on the same canvas in real
// time — the server stores every stroke (capped), validates the geometry and
// relays incremental updates as `gameEvent` broadcasts instead of resending
// per-player views (a full view would carry the whole canvas on every point).
//
// Clearing the canvas is a vote: when EVERY player currently in the room has
// voted, the canvas wipes for everyone — one player can't nuke the shared art.
// The session never ends by itself: free draw is a sandbox, so the room leaves
// via the unanimous vote-quit button in the top bar. Mid-round joiners get the
// full canvas in their first view and can draw right away; departed players'
// art stays on the canvas.
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'freedraw',
  name: 'Free Draw',
  desc: 'A shared canvas for everyone — pick a color and doodle together live.',
  category: 'drawing',
  minPlayers: 1,
  maxPlayers: 12,
};

const BATCH_POINTS = 32;       // max points per stroke action
const MAX_STROKE_POINTS = 600; // cap per stroke — a held-down pointer can't run away
const MAX_TOTAL_POINTS = 5000; // rolling canvas: oldest strokes drop first
const MAX_GHOST_POINTS = 5000; // undone/trimmed walls kept for fill replay
const STROKE_ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const COLOR_RE = /^#[0-9a-f]{6}$/;

export function create(ctx) {
  const session = new FreeDraw(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class FreeDraw {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'live';
    this.strokes = [];     // confirmed strokes in draw order (incl. ghosts)
    this.byId = new Map(); // stroke id -> stroke
    this.points = 0;       // total points across visible strokes
    this.undoes = 0;       // monotonic counter: ghosts/fills stamp it, so a
                           // ghost bounds exactly the fills drawn before its undo
    this.ghostPoints = 0;  // points stored in ghost walls
    this.clearVotes = new Map(); // playerId -> true (clear-the-canvas vote)
  }

  start() {
    this.ctx.sendViews();
  }

  // Incremental updates ride a generic `gameEvent` broadcast; action() always
  // returns false so the manager skips the (expensive) full-view resend.
  // A client that misses an event can ask for a fresh view with `resync`.
  emit(ev) {
    this.ctx.broadcast({ t: 'gameEvent', game: meta.id, ev });
  }

  action(player, msg) {
    if (msg.action === 'stroke') this.stroke(player, msg);
    else if (msg.action === 'fill') this.fill(player, msg);
    else if (msg.action === 'undo') this.undo(player);
    else if (msg.action === 'clear') this.voteClear(player);
    else if (msg.action === 'resync') return true; // manager resends views
    return false;
  }

  stroke(player, msg) {
    const pts = sanitizePoints(msg.points);
    if (!pts) return;
    const id = typeof msg.id === 'string' && STROKE_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) return;
    const color = typeof msg.color === 'string' && COLOR_RE.test(msg.color) ? msg.color.toLowerCase() : null;
    const size = clampSize(msg.size);
    const mode = msg.mode === 'erase' ? 'erase' : 'draw';

    const existing = this.byId.get(id);
    if (existing) {
      // Appending to a stroke already on the canvas — only its owner may,
      // and the stroke keeps the color/size it was created with. Ghosted
      // (undone/trimmed) strokes are closed for good.
      if (existing.pid !== player.id || existing.mode !== mode || existing.ghost) return;
      const room = MAX_STROKE_POINTS - existing.pts.length;
      const add = pts.slice(0, Math.max(0, room));
      if (!add.length) return;
      existing.pts.push(...add);
      this.points += add.length;
      this.emit({ type: 'points', id, pts: add });
      this.trim();
      return;
    }

    const stroke = { id, pid: player.id, color, size, mode, pts: pts.slice(0, MAX_STROKE_POINTS) };
    if (!stroke.pts.length || (mode === 'draw' && !color)) return;
    this.strokes.push(stroke);
    this.byId.set(id, stroke);
    this.points += stroke.pts.length;
    this.emit({ type: 'stroke', stroke });
    this.trim();
  }

  // Flood fill: stored as a marker stroke (seed point + color + undo stamp).
  // Each client re-runs the fill on its own canvas pixels, so only a tiny
  // marker is relayed; it replays in stroke order like any other stroke.
  fill(player, msg) {
    const seed = sanitizePoints([msg.pt]);
    if (!seed) return;
    const id = typeof msg.id === 'string' && STROKE_ID_RE.test(msg.id) ? msg.id : null;
    if (!id) return;
    const color = typeof msg.color === 'string' && COLOR_RE.test(msg.color) ? msg.color.toLowerCase() : null;
    if (!color || this.byId.has(id)) return; // fills are one-shot: no appends
    const stroke = { id, pid: player.id, color, fill: true, pts: seed, undoneSeq: this.undoes };
    this.strokes.push(stroke);
    this.byId.set(id, stroke);
    this.points += 1; // a fill stores just its seed point, so it is cheap
    this.emit({ type: 'stroke', stroke });
    this.trim();
  }

  // Undo the player's most recent visible stroke (others' art is untouchable).
  // Wall strokes become ghosts: they stay in the replay, invisible, so fills
  // painted against them keep their frozen shape — while fills seeded after
  // the undo (stamped with a later undo counter) ignore them. Fills vanish
  // entirely: the replay repaints the canvas without them.
  undo(player) {
    for (let i = this.strokes.length - 1; i >= 0; i--) {
      const s = this.strokes[i];
      if (s.pid !== player.id || s.ghost) continue;
      if (s.fill) {
        // Fills vanish: the replay repaints the canvas without them.
        this.strokes.splice(i, 1);
        this.byId.delete(s.id);
        this.points -= 1;
        this.emit({ type: 'undo', id: s.id });
      } else {
        s.ghost = true;
        s.undoneSeq = ++this.undoes;
        this.emit({ type: 'undo', id: s.id, seq: s.undoneSeq });
      }
      return;
    }
  }

  // Wipe vote: toggling announces the new tally; when every player currently
  // in the room has voted, the canvas clears for everyone.
  voteClear(player) {
    if (this.clearVotes.has(player.id)) this.clearVotes.delete(player.id);
    else this.clearVotes.set(player.id, true);
    this.emit({ type: 'clearVotes', votes: Object.fromEntries(this.clearVotes) });
    this.maybeClear();
  }

  maybeClear() {
    const n = this.ctx.players().length;
    if (this.clearVotes.size === 0 || this.clearVotes.size < n) return;
    this.doClear();
  }

  doClear() {
    this.strokes = [];
    this.byId.clear();
    this.points = 0;
    this.ghostPoints = 0;
    this.clearVotes.clear();
    this.emit({ type: 'clear' });
    this.emit({ type: 'clearVotes', votes: {} });
  }

  // Rolling canvas: once the cap is hit, oldest strokes fall off first so the
  // canvas stays bounded no matter how long the session runs. Like undo,
  // trimmed walls become ghosts so fills keep their frozen shape.
  trim() {
    const dropped = [];
    let seq = 0;
    while (this.points > MAX_TOTAL_POINTS) {
      const s = this.strokes.find((x) => !x.ghost && !x.fill);
      if (!s) break;
      if (!seq) seq = ++this.undoes; // one stamp per trim batch
      s.ghost = true;
      s.undoneSeq = seq;
      this.points -= s.pts.length;
      this.ghostPoints += s.pts.length;
      dropped.push(s.id);
    }
    // Ghost walls are cheap but not free: cap the pool, oldest out first.
    // Fills bounded by a hardened ghost re-flood on replay — the price of a
    // very long session.
    const hardened = [];
    while (this.ghostPoints > MAX_GHOST_POINTS) {
      const g = this.strokes.find((x) => x.ghost);
      if (!g) break;
      this.strokes.splice(this.strokes.indexOf(g), 1);
      this.byId.delete(g.id);
      this.ghostPoints -= g.pts.length;
      hardened.push(g.id);
    }
    if (dropped.length) this.emit({ type: 'drop', ids: dropped, seq });
    if (hardened.length) this.emit({ type: 'gdrop', ids: hardened });
  }

  playerJoined() {} // joiners get the full canvas in their first view

  playerLeft(id) {
    // A leaver's clear vote is dropped; the remaining players may now all have
    // voted (the room's roster shrank), so re-check — same rule as vote-quit.
    const had = this.clearVotes.delete(id);
    const n = this.ctx.players().length;
    if (this.clearVotes.size > 0 && this.clearVotes.size >= n) this.doClear();
    else if (had) this.emit({ type: 'clearVotes', votes: Object.fromEntries(this.clearVotes) });
  }

  view() {
    return {
      game: meta.id,
      phase: this.phase,
      strokes: this.strokes,
      undoes: this.undoes,
      playerCount: this.ctx.players().length,
      clearVotes: Object.fromEntries(this.clearVotes),
      // A shared canvas — everyone holds the turn for as long as it is live.
      turn: this.ctx.players().map((p) => p.id),
      master: null,
    };
  }
}

// [[x, y], …] with finite numbers, clamped to the canvas and rounded to
// 3 decimals (~1px on a 1000px-wide canvas) to keep messages small.
function sanitizePoints(raw) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BATCH_POINTS) return null;
  const pts = [];
  for (const p of raw) {
    if (!Array.isArray(p) || p.length !== 2) return null;
    const x = quantize(p[0]);
    const y = quantize(p[1]);
    if (x === null || y === null) return null;
    pts.push([x, y]);
  }
  return pts;
}

function quantize(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return null;
  return Math.round(Math.min(1, Math.max(0, v)) * 1000) / 1000;
}

// Brush width at the 1000px reference canvas, 0.1 precision, 1–48.
function clampSize(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return 6;
  return Math.min(48, Math.max(1, Math.round(v * 10) / 10));
}
