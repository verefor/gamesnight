// Regenerates the brand assets under client/img/: the in-app wordmark logo
// and the 1200×630 social preview card. Pure node — no image libraries. The
// wordmark is a 5×7 pixel font rendered into an RGBA buffer; PNGs are encoded
// with zlib. The die artwork lives in client/img/dice.svg; the app icons are
// rasterized from it out-of-band (browser canvas), and the og card recolors
// the rasterized icon-512.png to white so it reads on the dark backdrop.
//
// Usage: node scripts/make-assets.mjs

import zlib from 'node:zlib';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'client', 'img');

const BG = [16, 19, 25];        // #101319 — og-card backdrop only
const PANEL = [26, 32, 48];     // og-card gradient top #1a2030
const TEXT = [232, 236, 243];   // #e8ecf3
const ACCENT = [6, 214, 160];   // #06d6a0 — wordmark "NIGHT" + card glow

// ---------- tiny RGBA canvas ----------

function canvas(w, h) {
  return { w, h, px: new Uint8Array(w * h * 4) };
}

function blend(c, x, y, [r, g, b], a) {
  if (x < 0 || y < 0 || x >= c.w || y >= c.h || a <= 0) return;
  const i = (y * c.w + x) * 4;
  const ia = 1 - a;
  c.px[i] = r * a + c.px[i] * ia;
  c.px[i + 1] = g * a + c.px[i + 1] * ia;
  c.px[i + 2] = b * a + c.px[i + 2] * ia;
  c.px[i + 3] = Math.max(c.px[i + 3], a * 255);
}

function fillRect(c, x0, y0, w, h, color, a = 1) {
  for (let y = Math.max(0, y0 | 0); y < Math.min(c.h, y0 + h); y++)
    for (let x = Math.max(0, x0 | 0); x < Math.min(c.w, x0 + w); x++)
      blend(c, x, y, color, a);
}

// Copies src onto dst with alpha compositing. Offsets are rounded once —
// fractional coordinates would spill into the flat pixel index and smear.
function blit(dst, src, dx, dy) {
  dx = Math.round(dx); dy = Math.round(dy);
  for (let y = 0; y < src.h; y++)
    for (let x = 0; x < src.w; x++) {
      const i = (y * src.w + x) * 4;
      if (src.px[i + 3] === 0) continue;
      blend(dst, dx + x, dy + y, [src.px[i], src.px[i + 1], src.px[i + 2]], src.px[i + 3] / 255);
    }
}

// Box-average downscale — smooths supersampled renders and the og gradient.
function downscale(src, nw, nh) {
  const out = canvas(nw, nh);
  const sx = src.w / nw, sy = src.h / nh;
  for (let y = 0; y < nh; y++)
    for (let x = 0; x < nw; x++) {
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = Math.floor(y * sy); yy < Math.floor((y + 1) * sy); yy++)
        for (let xx = Math.floor(x * sx); xx < Math.floor((x + 1) * sx); xx++) {
          const i = (yy * src.w + xx) * 4;
          r += src.px[i]; g += src.px[i + 1]; b += src.px[i + 2]; a += src.px[i + 3]; n++;
        }
      const o = (y * nw + x) * 4;
      out.px[o] = r / n; out.px[o + 1] = g / n; out.px[o + 2] = b / n; out.px[o + 3] = a / n;
    }
  return out;
}

// Decodes a simple RGBA8 non-interlaced PNG (what browsers write for canvas
// exports) into an RGBA canvas — used to reuse the rasterized die.
function readPNG(file) {
  const buf = fs.readFileSync(file);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error(`${file}: not a PNG`);
  let off = 8, w = 0, h = 0, idat = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    if (type === 'IHDR') {
      w = buf.readUInt32BE(off + 8); h = buf.readUInt32BE(off + 12);
      if (buf[off + 16] !== 8 || buf[off + 17] !== 6 || buf[off + 20] !== 0)
        throw new Error(`${file}: expected 8-bit RGBA, non-interlaced`);
    } else if (type === 'IDAT') idat.push(buf.slice(off + 8, off + 8 + len));
    off += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const recon = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const filter = raw[y * (stride + 1)];
    const rowStart = y * (stride + 1) + 1;
    for (let x = 0; x < stride; x++) {
      const a = x >= 4 ? recon[y * stride + x - 4] : 0;
      const b = y > 0 ? recon[(y - 1) * stride + x] : 0;
      const c = x >= 4 && y > 0 ? recon[(y - 1) * stride + x - 4] : 0;
      let val = raw[rowStart + x];
      if (filter === 1) val += a;
      else if (filter === 2) val += b;
      else if (filter === 3) val += (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        val += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      recon[y * stride + x] = val & 0xff;
    }
  }
  const out = canvas(w, h);
  out.px.set(recon);
  return out;
}

// Keeps the alpha mask, flattens every color to `color` — the og card shows
// the dice.svg die in the theme green so it matches the wordmark on the dark
// backdrop.
function recolor(src, color) {
  const out = canvas(src.w, src.h);
  out.px.set(src.px);
  for (let i = 0; i < out.px.length; i += 4)
    if (out.px[i + 3] > 0) {
      out.px[i] = color[0]; out.px[i + 1] = color[1]; out.px[i + 2] = color[2];
    }
  return out;
}

// ---------- 5×7 pixel wordmark ----------

const GLYPHS = {
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
};

// Draws "text" in scaled 5×7 blocks; colorFn(i) picks the color per letter.
function drawWordmark(c, text, x, y, scale, gap, colorFn) {
  for (let i = 0; i < text.length; i++) {
    const rows = GLYPHS[text[i]];
    if (!rows) throw new Error(`no glyph for ${text[i]}`);
    const color = colorFn(i);
    for (let gy = 0; gy < 7; gy++)
      for (let gx = 0; gx < 5; gx++)
        if (rows[gy][gx] === '1') fillRect(c, x + i * (5 * scale + gap) + gx * scale, y + gy * scale, scale, scale, color);
  }
}

// The same wordmark as a standalone SVG (in-app logo): "GAMES" in text color,
// "NIGHT" in accent, one <rect> per filled glyph cell, 1-unit gaps between
// letters. The PNG rasterizer above and this SVG share GLYPHS, so both stay
// in sync.
function wordmarkSvg() {
  const text = 'GAMESNIGHT';
  const w = text.length * 6 - 1;
  const group = (from, to, fill) => {
    let rects = '';
    for (let i = from; i < to; i++)
      for (let gy = 0; gy < 7; gy++)
        for (let gx = 0; gx < 5; gx++)
          if (GLYPHS[text[i]][gy][gx] === '1')
            rects += `<rect x="${i * 6 + gx}" y="${gy}" width="1" height="1"/>`;
    return `<g fill="${fill}">${rects}</g>`;
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} 7">\n` +
    group(0, 5, '#e8ecf3') + '\n' + group(5, 10, '#06d6a0') + '\n</svg>\n';
}

// ---------- PNG encoding ----------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function writePNG(file, c) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(c.w, 0);
  ihdr.writeUInt32BE(c.h, 4);
  ihdr[8] = 8;  // bit depth
  ihdr[9] = 6;  // color type RGBA
  const raw = Buffer.alloc((c.w * 4 + 1) * c.h);
  for (let y = 0; y < c.h; y++) {
    raw[y * (c.w * 4 + 1)] = 0; // filter: none
    Buffer.from(c.px.buffer, y * c.w * 4, c.w * 4).copy(raw, y * (c.w * 4 + 1) + 1);
  }
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  fs.writeFileSync(file, png);
}

// ---------- renders ----------

// Social card: 1200×630, gradient backdrop, the dice.svg die (recolor of the
// rasterized icon-512.png), GAMESNIGHT wordmark (GAMES in text color, NIGHT
// in accent — matches the in-app logo).
function renderOgCard() {
  const W = 1200, H = 630;
  const c = canvas(W * 2, H * 2);
  for (let y = 0; y < c.h; y++) {
    const t = y / c.h;
    const col = PANEL.map((v, i) => v + (BG[i] - v) * t);
    for (let x = 0; x < c.w; x++) blend(c, x, y, col, 1);
  }
  // Soft accent glow behind the die.
  for (let y = 0; y < c.h; y++)
    for (let x = 0; x < c.w; x++) {
      const d = Math.hypot(x - c.w / 2, y - c.h * 0.32) / (c.w * 0.42);
      if (d < 1) blend(c, x, y, ACCENT, 0.10 * (1 - d) ** 2);
    }
  const die = downscale(recolor(readPNG(path.join(OUT, 'icon-512.png')), ACCENT), 480, 480);
  blit(c, die, (c.w - die.w) / 2, c.h * 0.32 - die.h / 2);
  const scale = 12 * 2, gap = 2 * 2;
  const wordW = 10 * (5 * scale + gap) - gap;
  drawWordmark(c, 'GAMESNIGHT', (c.w - wordW) / 2, c.h * 0.60, scale, gap,
    (i) => (i < 5 ? TEXT : ACCENT));
  return downscale(c, W, H);
}

fs.mkdirSync(OUT, { recursive: true });
writePNG(path.join(OUT, 'og-card.png'), renderOgCard());
fs.writeFileSync(path.join(OUT, 'logo.svg'), wordmarkSvg());
console.log('wrote og-card.png, logo.svg to', OUT);
