// Pure card-layout math for Dobble (no DOM — unit-testable in node).
//
// Position 0 sits in the center of the circular card, positions 1–7 are
// spaced evenly around it (like the printed cards). Each symbol's tilt and
// size derive from a hash of the card's own symbol list, so a card renders
// identically everywhere it appears (hand, table, pile) while the same
// symbol still looks different on different cards — spotting the match
// stays a symbol hunt, not a pattern match. The engine never reorders a
// card's symbols, so the layout survives every hand↔table move.

// FNV-1a over the symbol ids → a stable seed per card.
export function cardSeed(card) {
  let h = 2166136261 >>> 0;
  for (const s of card) {
    h ^= s + 1;
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

// Deterministic 32-bit scramble of (seed, k).
export function layoutRnd(seed, k) {
  let h = Math.imul(seed ^ Math.imul(k + 1, 2654435761), 2246822519) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 3266489917) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

// [x%, y%] of symbol k inside the circular card. Radius 34% + a max symbol
// size of 12% of the card width keeps every glyph inside the 50% rim.
export function symPos(k) {
  if (k === 0) return [50, 50];
  const a = ((-90 + (k - 1) * 360 / 7) * Math.PI) / 180;
  return [50 + 34 * Math.cos(a), 50 + 34 * Math.sin(a)];
}

// Per-glyph fit from canvas TextMetrics (measured at reference size R):
// fx — font-size as a fraction of the symbol box so the ink fills targetInk
// of the box's larger dimension; dx/dy — ink-center correction as fractions
// of the box size, derived from the line-layout baseline position
// (baseline = box/2 + k·(fa−fd)/2 in a line-height:1, grid-centered box).
// Emoji fonts have oversized, vertically asymmetric glyphs, so this is what
// keeps the ink centered in its box and on the card.
export function glyphFitFromMetrics(m, R = 100, targetInk = 0.85) {
  if (!m || m.actualBoundingBoxRight === undefined) return { fx: 0.78, dx: 0, dy: 0 };
  const aw = m.width;
  const il = m.actualBoundingBoxLeft ?? 0; // ink extent left of the origin
  const ir = m.actualBoundingBoxRight ?? 0; // ink extent right of the origin
  const ia = m.actualBoundingBoxAscent ?? 0; // ink extent above the baseline
  const idn = m.actualBoundingBoxDescent ?? 0; // ink extent below the baseline
  const fa = m.fontBoundingBoxAscent ?? 0;
  const fd = m.fontBoundingBoxDescent ?? 0;
  const inkMax = Math.max(ir + il, ia + idn) || R;
  const fx = (targetInk * R) / inkMax;
  return {
    fx,
    dx: (fx * (ir - il - aw)) / (2 * R),
    dy: (fx * (fa - fd + idn - ia)) / (2 * R),
  };
}

// CSS custom properties for one symbol: a full-circle 0–360° tilt and a size
// that starts from a doubled base (20% of the card width for the center
// symbol, 16% for the ring) scaled randomly between 75% and 150%. Expressed
// for `cqw` units.
export function symVars(seed, k) {
  const base = k === 0 ? 20 : 16;
  const scale = 0.75 + (layoutRnd(seed, k * 2 + 1) % 76) / 100; // 0.75–1.50
  return {
    tilt: layoutRnd(seed, k * 2) % 360,
    sz: Math.round(base * scale * 10) / 10,
  };
}
