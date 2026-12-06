import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GameManager } from '../client/js/host/manager.js';

// Fake room: just enough for GameManager to run real sessions headless.
function makeRoom(ids) {
  const players = new Map();
  for (const id of ids) {
    players.set(id, { id, name: id.toUpperCase(), color: '#fff', wins: 0, send: () => {} });
  }
  return {
    players,
    count: players.size,
    broadcast: () => {},
    addWins(winIds) {
      const updated = [];
      for (const id of new Set(winIds ?? [])) {
        const p = players.get(id);
        if (p) { p.wins += 1; updated.push(p); }
      }
      return updated;
    },
    publicPlayer: (p) => ({ id: p.id, name: p.name, color: p.color, wins: p.wins }),
  };
}

test('settings carryover: play again keeps the previous round settings', () => {
  const gm = new GameManager({ room: makeRoom(['p1', 'p2', 'p3']) });
  gm.start('impostor');
  assert.equal(gm.session.view('p1').settings.revealMode, 'all', 'defaults on the first round');

  // The table configures the round.
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { revealMode: 'one', impostorKnows: false, clueSeconds: 30 } });
  assert.equal(gm.session.view('p1').settings.revealMode, 'one');

  // Round ends naturally → "play again" keeps the settings.
  gm.endGame();
  assert.equal(gm.phase, 'ended');
  gm.start('impostor'); // the rematch path (maybeResolveEnd → start)
  assert.equal(gm.session.view('p1').settings.revealMode, 'one', 'reveal mode carried over');
  assert.equal(gm.session.view('p1').settings.impostorKnows, false, 'impostorKnows carried over');
  assert.equal(gm.session.view('p1').settings.clueSeconds, 30, 'clue timer carried over');
  assert.equal(gm.session.view('p1').settings.roundMinutes, 8, 'untouched keys keep their defaults');
  assert.equal(gm.session.view('p1').phase, 'settings', 'the fresh round still starts at the settings screen');
});

test('settings carryover: survives the lobby, other games unaffected, aborts keep config', () => {
  const gm = new GameManager({ room: makeRoom(['p1', 'p2', 'p3']) });
  gm.start('mafia');
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { mafiaCount: 2, doctor: false } });
  gm.endGame();

  // A different game does not inherit another game's settings.
  gm.start('impostor');
  assert.equal(gm.session.view('p1').settings.revealMode, 'all', 'impostor starts from defaults');

  // Back to the lobby, then re-vote the SAME game: config still there.
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { revealMode: 'one' } });
  gm.endGame();
  gm.toLobby();
  assert.equal(gm.phase, 'lobby');
  gm.start('mafia');
  assert.equal(gm.session.view('p1').settings.mafiaCount, 2, 'mafia keeps its own settings');
  assert.equal(gm.session.view('p1').settings.doctor, false);

  // Aborted rounds (quit vote, leavers) keep the config too.
  gm.action({ id: 'p1' }, { action: 'setSettings', settings: { nightSeconds: 10 } });
  gm.abortGame('Quit vote passed.');
  assert.equal(gm.phase, 'lobby');
  gm.start('mafia');
  assert.equal(gm.session.view('p1').settings.nightSeconds, 10, 'settings survive an abort');
  assert.equal(gm.session.view('p1').settings.mafiaCount, 2);
});

test('settings carryover: saved values are re-clamped, garbage keys dropped', () => {
  const gm = new GameManager({ room: makeRoom(['p1', 'p2', 'p3']) });
  // Simulate stale/corrupt saved state (e.g. from an older version).
  gm.lastSettings.set('impostor', { revealMode: 'bogus', nonsense: 1, roundMinutes: 99, impostorKnows: 'no' });
  gm.start('impostor');
  const s = gm.session.view('p1').settings;
  assert.equal(s.revealMode, 'all', 'invalid reveal mode falls back');
  assert.equal(s.roundMinutes, 30, 'out-of-range values clamped');
  assert.equal(s.impostorKnows, false, 'valid values still applied');
  assert.equal('nonsense' in s, false, 'unknown keys dropped');
});
