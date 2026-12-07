import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Net } from '../client/js/net.js';
import { PALETTE } from '../client/js/palette.js';

// The host core dispatches its own `welcome` synchronously during
// construction — before net.core is assigned. The welcome handler asks for
// the remembered color back via net.send (host path → core.localHandle);
// a dropped request would reset the player to the server-assigned color on
// every room they host.

test('host: color restore requested while handling welcome reaches the core', async () => {
  const seen = [];
  const net = new Net({
    onMessage: (msg) => {
      seen.push(msg);
      if (msg.t === 'welcome') {
        const me = msg.players.find((p) => p.id === msg.you);
        // What main.js does: reclaim the stored color if it differs.
        const remembered = PALETTE.at(-1); // never the first-assigned color
        if (me && me.color !== remembered) net.send({ t: 'color', color: remembered });
      }
    },
    onStatus: () => {},
  });
  net.mode = 'host';
  net.stopped = false;
  try {
    await net.startCore_({ name: 'Ben', clientId: 'client-host-00000001' });
    const welcome = seen.find((m) => m.t === 'welcome');
    assert.ok(welcome, 'welcome delivered');
    const me = net.core.room.roster().find((p) => p.id === welcome.you);
    assert.equal(me.color, PALETTE.at(-1), 'restore request made during welcome was applied');
    assert.ok(
      seen.some((m) => m.t === 'update' && m.player.id === welcome.you && m.player.color === PALETTE.at(-1)),
      'confirmed via an update broadcast',
    );
  } finally {
    net.hardClose_();
  }
});
