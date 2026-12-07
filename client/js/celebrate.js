// Fireworks for winners. canvas-confetti is the vendored UMD build;
// importing it sets window.confetti.
import './vendor/canvas-confetti-1.9.3.js';

// Room accent (#06d6a0) + danger (#ff6b6b) from style.css, plus gold/blue/white.
const COLORS = ['#06d6a0', '#ff6b6b', '#ffd166', '#4cc9f0', '#ffffff'];

let lastSig = '';
let lastTime = 0;

// celebrate(winners, me, key) — fireworks on the winner's own client only.
// `key` scopes the result (game id). Re-renders of an already-celebrated
// result stay silent for 60s, so vote-driven re-renders on an over screen
// never re-fire, while a fresh win in a later game does.
export function celebrate(winners, me, key = '') {
  if (typeof window.confetti !== 'function') return;
  if (!Array.isArray(winners) || !winners.includes(me)) return;
  const sig = `${key}:${[...winners].sort().join('|')}`;
  const now = Date.now();
  if (sig === lastSig && now - lastTime < 60000) return;
  lastSig = sig;
  lastTime = now;
  fireworks();
}

// 2s fireworks loop — random bursts across the upper half of the screen.
function fireworks() {
  const end = Date.now() + 2000;
  (function frame() {
    window.confetti({
      particleCount: 6, startVelocity: 30, spread: 360, ticks: 60,
      origin: { x: Math.random(), y: Math.random() - 0.2 },
      colors: COLORS,
    });
    if (Date.now() < end) requestAnimationFrame(frame);
  })();
}
