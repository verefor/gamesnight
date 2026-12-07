// In-memory RTDB stand-in for integration tests of net.js (no network).
//
// Implements exactly the surface net.js uses: ref, onValue, onChildAdded,
// off, onDisconnect().remove()/.cancel(), push, set, remove — plus
// .info/connected with a simulated socket: dropping the connection executes
// the armed onDisconnect ops server-side (like the real backend), and
// restoring it lets net.js's presence keeper re-arm them.
//
// Semantics mirrored from the real SDK where net.js depends on them:
//  - value listeners fire once on attach with the current subtree, then on
//    every change at or below their path — regardless of WHICH client made
//    the change (one shared store, many connected clients);
//  - child_added listeners replay existing children (key order), then fire
//    per new child;
//  - onDisconnect ops are per-client (each FakeClient is its own socket) and
//    fire exactly once, when that client's socket drops.

const deepClone = (v) => (v == null ? null : JSON.parse(JSON.stringify(v)));

export class FakeStore {
  constructor() {
    this.data = {}; // nested tree
    this.subs = new Map(); // path -> Set<{ event, cb, client }>
  }

  get(path) {
    let node = this.data;
    for (const k of path.split('/')) {
      if (node == null || typeof node !== 'object') return null;
      node = node[k];
    }
    return node === undefined ? null : node;
  }

  set(path, val) {
    const parts = path.split('/');
    let node = this.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (node[parts[i]] == null || typeof node[parts[i]] !== 'object') node[parts[i]] = {};
      node = node[parts[i]];
    }
    if (val == null) delete node[parts.at(-1)];
    else node[parts.at(-1)] = val;
  }

  // Like the real RTDB: deleting a nonexistent path is a no-op and never
  // recreates ancestors (empty parents stay pruned).
  remove(path) {
    const parts = path.split('/');
    let node = this.data;
    for (let i = 0; i < parts.length - 1; i++) {
      if (node == null || typeof node !== 'object' || node[parts[i]] == null) return;
      node = node[parts[i]];
    }
    if (node != null && typeof node === 'object') delete node[parts.at(-1)];
  }

  // A change at `path` affects value listeners at that path and every
  // ancestor (their subtree changed).
  fireValue(path) {
    const parts = path.split('/');
    for (let i = parts.length; i >= 1; i--) {
      const p = parts.slice(0, i).join('/');
      for (const e of this.subs.get(p) ?? []) {
        if (e.event === 'value') e.cb(e.client.snap(p));
      }
    }
  }

  fireChildAdded(parentPath, childPath) {
    for (const e of this.subs.get(parentPath) ?? []) {
      if (e.event === 'child_added') e.cb(e.client.snap(childPath));
    }
  }
}

export class FakeClient {
  // One FakeClient = one RTDB connection (own socket state, own armed
  // onDisconnect ops) over a shared FakeStore.
  constructor(store) {
    this.store = store;
    this.connected = true; // tests start with the socket up
    this.connCbs = new Set(); // .info/connected listeners
    this.odArmed = new Map(); // path -> true (a remove op is armed)
    this.queue = []; // writes made while the socket is down (SDK queues locally)
    this.keys = 0;
  }

  ref(_db, path) {
    return { path };
  }

  snap(path) {
    const val = () => (path === '.info/connected' ? this.connected : deepClone(this.store.get(path)));
    return { val, ref: { path } };
  }

  // Simulate the socket dropping / reconnecting. A drop executes the armed
  // onDisconnect ops (the server noticed the connection died). Writes made
  // while offline queue up and flush — in order — on reconnect, like the
  // real SDK's local write queue.
  async setConnected(up) {
    this.connected = up;
    if (up) {
      const q = this.queue;
      this.queue = [];
      for (const op of q) this.#exec(op);
    } else {
      for (const path of [...this.odArmed.keys()]) {
        this.store.remove(path);
        this.store.fireValue(path);
        this.odArmed.delete(path);
      }
    }
    for (const cb of [...this.connCbs]) cb(this.snap('.info/connected'));
  }

  // The real SDK raises the CURRENT value SYNCHRONOUSLY inside onValue() —
  // mirroring that is what let these tests catch the sync-event TDZ bug in
  // waitConnected_ (a same-page rejoin attaches while the socket is up).
  // Like the real SDK, onValue/onChildAdded return an unsubscribe function.
  onValue(ref, cb) {
    if (ref.path === '.info/connected') {
      this.connCbs.add(cb);
      cb(this.snap('.info/connected'));
      return () => {
        this.connCbs.delete(cb);
      };
    }
    const entry = { event: 'value', cb, client: this };
    this.#subsFor(ref.path).add(entry);
    cb(this.snap(ref.path));
    return () => {
      this.#subsFor(ref.path).delete(entry);
    };
  }

  onChildAdded(ref, cb) {
    const entry = { event: 'child_added', cb, client: this };
    this.#subsFor(ref.path).add(entry);
    const kids = Object.keys(this.store.get(ref.path) ?? {}).sort();
    for (const k of kids) {
      if (this.store.get(`${ref.path}/${k}`) == null) continue; // deleted before delivery
      cb(this.snap(`${ref.path}/${k}`));
    }
    return () => {
      this.#subsFor(ref.path).delete(entry);
    };
  }

  off(ref, _event, handle) {
    if (ref.path === '.info/connected') {
      this.connCbs.delete(handle);
      return;
    }
    const set = this.store.subs.get(ref.path);
    if (set) set.delete(handle);
  }

  // Synchronous like the real SDK: returns the OnDisconnect handle directly.
  onDisconnect(ref) {
    const path = ref.path;
    return {
      remove: async () => {
        this.odArmed.set(path, true);
      },
      cancel: async () => {
        this.odArmed.delete(path);
      },
    };
  }

  async push(ref, val) {
    if (!this.connected) return this.#queue('push', ref, val);
    const key = 'k' + (++this.keys);
    const childPath = `${ref.path}/${key}`;
    this.store.set(childPath, deepClone(val));
    this.store.fireValue(childPath);
    this.store.fireChildAdded(ref.path, childPath);
    return { key };
  }

  async set(ref, val) {
    if (!this.connected) return this.#queue('set', ref, val);
    this.store.set(ref.path, deepClone(val));
    this.store.fireValue(ref.path);
  }

  async remove(ref) {
    if (!this.connected) return this.#queue('remove', ref);
    this.store.remove(ref.path);
    this.store.fireValue(ref.path);
  }

  async get(ref) {
    return { val: () => deepClone(this.store.get(ref.path)) };
  }

  #queue(op, ref, val) {
    this.queue.push({ op, path: ref.path, val });
    return { key: null };
  }

  #exec({ op, path, val }) {
    const ref = { path };
    if (op === 'push') {
      const key = 'k' + (++this.keys);
      const childPath = `${path}/${key}`;
      this.store.set(childPath, deepClone(val));
      this.store.fireValue(childPath);
      this.store.fireChildAdded(path, childPath);
    } else if (op === 'set') {
      this.store.set(path, deepClone(val));
      this.store.fireValue(path);
    } else {
      this.store.remove(path);
      this.store.fireValue(path);
    }
  }

  #subsFor(path) {
    let s = this.store.subs.get(path);
    if (!s) {
      s = new Set();
      this.store.subs.set(path, s);
    }
    return s;
  }

  #live(entry, path) {
    return (this.store.subs.get(path) ?? new Set()).has(entry);
  }
}
