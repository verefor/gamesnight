// Maintenance: delete room trees with no live presence.
//
// Room relay nodes (`rooms/<code>/…`) used to linger forever after their
// players left — identity tombstones and stale session checkpoints keep the
// node alive even though `peers`/`inbox` self-clean via onDisconnect. The
// client now wipes the node when the last player leaves; this script cleans
// up anything that accumulated before that fix (or after a host crash with
// no successor).
//
// Usage:
//   node scripts/prune-rooms.mjs --dry-run CODE [CODE…]
//   node scripts/prune-rooms.mjs CODE [CODE…]
//
// Room codes come from the Firebase console data viewer (Realtime Database
// → data — the console bypasses security rules). Listing all rooms via the
// REST API is denied by the shipped rules on purpose: room codes are
// capability tokens, and a public listing would let anyone join anything.
//
// Safe by construction: a room is only pruned when its `peers` node is
// empty or missing — that means nobody is connected, so nothing live can
// be lost. A room being created right now always has its host's presence
// in `peers` before anything else is written.

import { FIREBASE_CONFIG } from '../client/js/config.js';

const base = FIREBASE_CONFIG.databaseURL;
const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const codes = args.filter((a) => !a.startsWith('--'));

if (codes.length === 0) {
  console.error('usage: node scripts/prune-rooms.mjs [--dry-run] CODE [CODE…]');
  console.error('room codes: Firebase console → Realtime Database → data');
  process.exit(1);
}

for (const code of codes) {
  const res = await fetch(`${base}/rooms/${code}.json`);
  if (res.status === 401 || res.status === 403) {
    console.error(`${code}: denied by rules — wrong code?`);
    continue;
  }
  if (res.status === 404) {
    console.log(`${code}: nothing there`);
    continue;
  }
  if (!res.ok) {
    console.error(`${code}: read failed ${res.status} ${res.statusText}`);
    continue;
  }
  const node = await res.json();
  if (!node) {
    console.log(`${code}: already empty`);
    continue;
  }
  const peers = node?.peers && typeof node.peers === 'object' ? Object.keys(node.peers) : [];
  if (peers.length > 0) {
    console.log(`${code}: SKIPPED — ${peers.length} peer(s) connected`);
    continue;
  }
  const bytes = JSON.stringify(node).length;
  if (dry) {
    console.log(`${code}: would wipe (${bytes} bytes)`);
    continue;
  }
  const del = await fetch(`${base}/rooms/${code}.json`, { method: 'DELETE' });
  console.log(`${del.ok ? 'wiped' : 'FAILED'} ${code} (${bytes} bytes)`);
}
