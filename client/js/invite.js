// Room-code helpers (client side).
//
// The code is the whole address: a short random key both the host and the
// joiners hand to the relay transport, which names the RTDB subtree after it
// (rooms/<code>/…). No IP, no port — the host's browser IS the server.

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford — no I, L, O, U
const CODE_LEN = 6;

// Random 6-char code from crypto randomness. 32^6 ≈ 1.07e9 combinations.
export function newRoomCode() {
  const c = globalThis.crypto;
  if (!c?.getRandomValues) throw new Error('Web crypto unavailable');
  const bytes = c.getRandomValues(new Uint8Array(CODE_LEN));
  let code = '';
  for (const b of bytes) code += ALPHABET[b % ALPHABET.length];
  return code;
}

// Uppercase, strip separators, fix look-alikes (O→0, I/L→1), cap at 6 chars.
export function normalizeCode(raw) {
  return String(raw ?? '')
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .slice(0, CODE_LEN);
}

// A code is joinable only once it is exactly 6 Crockford characters.
export function isValidCode(code) {
  return /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{6}$/.test(code);
}

// Live-format the code input: same normalization, dashed XXX-XXX.
export function formatCodeInput(raw) {
  const s = normalizeCode(raw);
  return s.length > 3 ? s.slice(0, 3) + '-' + s.slice(3) : s;
}
