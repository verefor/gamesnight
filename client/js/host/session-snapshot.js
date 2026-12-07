// Generic session snapshot support for the host's game sessions.
//
// Sessions are plain state classes (Maps, Sets, arrays, primitives) — this
// helper serializes them without each game knowing about persistence:
//
//   create(ctx) in every game wires it up:
//     session.snapshot = () => snapshotSession(session);
//     if (ctx.restore) restoreSession(session, ctx.restore.state);
//
// Serialization protocol (JSON-safe, survives the RTDB round trip):
//   Map  -> { __m: [[k, v], ...] }      Set -> { __s: [v, ...] }
//   GameTimer    -> { __gt: deadline }  (the live handle never survives a
//                                       host change — games re-arm via
//                                       GameTimer.rearm() in resume())
//   ReadyGate    -> { __rg: readyMap }
//   functions / undefined -> dropped
//
// Restore only assigns keys present in the snapshot: a field the old host
// never set keeps its fresh default, and `ctx` (closures) is never touched —
// the fresh instance keeps its own.

import { GameTimer, ReadyGate } from './games/shared.js';

export function snapshotSession(session) {
  const out = {};
  for (const [k, v] of Object.entries(session)) {
    if (k === 'ctx') continue; // per-instance plumbing (closures) — never migrates
    const s = ser(v);
    if (s !== undefined) out[k] = s;
  }
  return out;
}

export function restoreSession(session, state) {
  if (!state || typeof state !== 'object') return false;
  for (const [k, v] of Object.entries(state)) {
    if (k === 'ctx') continue;
    session[k] = deser(v);
  }
  return true;
}

function ser(v) {
  if (v === undefined || typeof v === 'function') return undefined;
  if (v === null || typeof v !== 'object') return v;
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'string') return v;
  // Node Timeout objects (raw setInterval handles) are opaque live handles —
  // games re-arm them in resume() instead.
  if (typeof v.unref === 'function' && typeof v.refresh === 'function') return undefined;
  if (v instanceof Map) return { __m: [...v.entries()].map(([k, val]) => [ser(k), ser(val)]) };
  if (v instanceof Set) return { __s: [...v.values()].map(ser) };
  if (v instanceof GameTimer) return { __gt: v.deadline };
  if (v instanceof ReadyGate) return { __rg: ser(v.ready) };
  if (Array.isArray(v)) return v.map((x) => ser(x) ?? null);
  const o = {};
  for (const [k, val] of Object.entries(v)) {
    const s = ser(val);
    if (s !== undefined) o[k] = s;
  }
  return o;
}

function deser(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(deser);
  if ('__m' in v) return new Map(v.__m.map(([k, val]) => [deser(k), deser(val)]));
  if ('__s' in v) return new Set(v.__s.map(deser));
  if ('__gt' in v) {
    const t = new GameTimer();
    t.deadline = Number(v.__gt) || 0;
    return t;
  }
  if ('__rg' in v) {
    const g = new ReadyGate();
    g.ready = deser(v.__rg);
    return g;
  }
  const o = {};
  for (const [k, val] of Object.entries(v)) o[k] = deser(val);
  return o;
}
