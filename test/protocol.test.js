import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeName, sanitizeChat, sanitizeChatImage, clampCoord, TokenBucket, SlidingWindow } from '../client/js/host/protocol.js';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

test('sanitizeName trims, collapses whitespace, caps length', () => {
  assert.equal(sanitizeName('  Ben  '), 'Ben');
  assert.equal(sanitizeName('a   b'), 'a b');
  assert.equal(sanitizeName('x'.repeat(20)), 'x'.repeat(16));
  assert.equal(sanitizeName('bad\u0000name'), 'bad name');
  assert.equal(sanitizeName('   '), null);
  assert.equal(sanitizeName(''), null);
  assert.equal(sanitizeName(42), null);
  assert.equal(sanitizeName(undefined), null);
});

test('sanitizeChat strips control chars, caps 300, drops empty', () => {
  assert.equal(sanitizeChat(' hello\nworld '), 'hello world');
  assert.equal(sanitizeChat('x'.repeat(400)), 'x'.repeat(300));
  assert.equal(sanitizeChat('   '), null);
  assert.equal(sanitizeChat(7), null);
});

test('sanitizeChatImage accepts raster data URLs, refuses others and oversize', () => {
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const jpeg = 'data:image/jpeg;base64,/9j/4AAQ';
  const gif = 'data:image/gif;base64,R0lGODlh';
  const webp = 'data:image/webp;base64,UklGRhIA';
  assert.equal(sanitizeChatImage(png), png);
  assert.equal(sanitizeChatImage(jpeg), jpeg);
  assert.equal(sanitizeChatImage(gif), gif);
  assert.equal(sanitizeChatImage(webp), webp);
  // SVG carries scripts — refused. So are non-data URLs and junk.
  assert.equal(sanitizeChatImage('data:image/svg+xml;base64,PHN2Zy8+'), null);
  assert.equal(sanitizeChatImage('https://example.com/pic.png'), null);
  assert.equal(sanitizeChatImage('data:text/html;base64,PHNjcmlwdD4='), null);
  assert.equal(sanitizeChatImage('data:image/png;base64,not base64!!'), null);
  assert.equal(sanitizeChatImage('data:image/png;base64,'), null);
  assert.equal(sanitizeChatImage(42), null);
  assert.equal(sanitizeChatImage(undefined), null);
  // Char cap enforced.
  const big = 'data:image/png;base64,' + 'A'.repeat(200_000);
  assert.equal(sanitizeChatImage(big), null);
  assert.equal(sanitizeChatImage(big, 300_000), big);
});

test('clampCoord clamps to 0..1 and rejects non-numbers', () => {
  assert.equal(clampCoord(0.5), 0.5);
  assert.equal(clampCoord(0), 0);
  assert.equal(clampCoord(1), 1);
  assert.equal(clampCoord(-1), 0);
  assert.equal(clampCoord(2), 1);
  assert.equal(clampCoord('x'), null);
  assert.equal(clampCoord(NaN), null);
  assert.equal(clampCoord(Infinity), null);
});

test('TokenBucket bursts then refills over time', () => {
  const b = new TokenBucket(2, 10, 0); // 2 burst, 10 tokens/sec
  assert.equal(b.tryTake(0), true);
  assert.equal(b.tryTake(0), true);
  assert.equal(b.tryTake(0), false);
  assert.equal(b.tryTake(50), false); // 0.5 accrued
  assert.equal(b.tryTake(100), true); // 1.0 accrued
  assert.equal(b.tryTake(100), false);
});

test('SlidingWindow limits within window and lets it slide', () => {
  const w = new SlidingWindow(3, 1000);
  assert.equal(w.tryTake(0), true);
  assert.equal(w.tryTake(1), true);
  assert.equal(w.tryTake(2), true);
  assert.equal(w.tryTake(3), false);
  assert.equal(w.tryTake(1000), true); // t=0 expired (1000-0 >= 1000)
  assert.equal(w.tryTake(1001), true);
  assert.equal(w.tryTake(1002), true);
  assert.equal(w.tryTake(1003), false); // 1000,1001,1002 all in window
});

test('GameTimer: deadline is 0 whenever no handle is armed', async () => {
  const { GameTimer } = await import('../client/js/host/games/shared.js');
  const t = new GameTimer();
  assert.equal(t.deadline, 0);
  t.arm(50, () => true, () => {});
  assert.ok(t.deadline > 0, 'arm() sets a deadline');
  assert.ok(t.handle);
  t.clear();
  assert.equal(t.deadline, 0, 'clear() resets the deadline — it means "armed", not "was armed"');
  assert.equal(t.handle, null);
  // arm(ms <= 0) is the "timer off" case: nothing armed, deadline 0.
  t.arm(0, () => true, () => {});
  assert.equal(t.deadline, 0);
  // rearm() re-arms from a restored snapshot deadline and keeps it readable.
  t.deadline = Date.now() + 50;
  assert.equal(t.rearm(() => true, () => {}), true);
  assert.ok(t.deadline > 0);
  assert.ok(t.handle);
  t.clear();
  // rearm() with no deadline refuses (and does not arm).
  assert.equal(t.rearm(() => true, () => {}), false);
  assert.equal(t.handle, null);
  await new Promise((r) => setTimeout(r, 10));
});
