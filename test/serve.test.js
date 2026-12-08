// Dev-server smoke tests (serve.mjs).
//
// serve.mjs is the local static server for client/ — small, but it guards
// the filesystem boundary (path traversal) and sets the MIME types browsers
// key ES-module execution off. These tests spawn it on a random port and
// check the boundary plus the module/image content types.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = 20000 + Math.floor(Math.random() * 20000);

async function waitUp() {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/`);
      if (res.ok) return;
    } catch {}
    if (Date.now() > deadline) throw new Error('serve.mjs did not come up');
    await new Promise((r) => setTimeout(r, 100));
  }
}

const get = (p) => fetch(`http://127.0.0.1:${PORT}/${p.replace(/^\//, '')}`);

test('serve.mjs: static serving, MIME types and the traversal boundary', async (t) => {
  const child = spawn(process.execPath, ['serve.mjs'], {
    cwd: path.join(ROOT, '..'),
    env: { ...process.env, PORT: String(PORT) },
    stdio: 'ignore',
  });
  try {
    await waitUp();

    await t.test('serves index.html and ES modules with the right content types', async () => {
      const html = await get('/');
      assert.equal(html.status, 200);
      assert.match(html.headers.get('content-type'), /text\/html/);
      assert.equal(html.headers.get('cache-control'), 'no-store');

      const js = await get('/js/net.js');
      assert.equal(js.status, 200);
      assert.match(js.headers.get('content-type'), /text\/javascript/);

      const png = await get('/img/eyedropper.png');
      assert.equal(png.status, 200);
      assert.match(png.headers.get('content-type'), /image\/png/);
    });

    await t.test('blocks path traversal out of client/', async () => {
      assert.equal((await get('/..%2fpackage.json')).status, 403, '…/package.json must not be served');
      assert.equal((await get('/..%2f..%2fpackage.json')).status, 403, 'deeper traversal must not be served');
    });

    await t.test('blocks sibling directories whose name merely starts with "client"', async () => {
      // '/..%2fclient-evil' normalizes to <repo>/client-evil — the old bare
      // startsWith(ROOT) check admitted it (then 404'd on the missing file);
      // the exact-prefix check must reject it outright.
      assert.equal((await get('/..%2fclient-evil-should-be-blocked')).status, 403);
    });

    await t.test('missing files 404, bad encodings 400', async () => {
      assert.equal((await get('/nope.js')).status, 404);
      assert.equal((await get('/%')).status, 400);
    });
  } finally {
    child.kill();
  }
});
