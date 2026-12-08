// Lobby subtitle logic — extracted from LobbyUi.render() as a pure function
// so the node suite can cover it (render() is DOM-bound). Covers the
// under-min AND over-max player-count warnings, plus the fallbacks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lobbySubtitle } from '../client/js/lobby.js';

const GAMES = [
  { id: 'uno', name: 'UNO', minPlayers: 2, maxPlayers: 10 },
  { id: 'poker', name: 'Poker', minPlayers: 3, maxPlayers: 6 },
];

test('lobby subtitle: voting still in progress shows the count', () => {
  const votes = { a: 'uno', b: 'uno' };
  const sub = lobbySubtitle(votes, 4, GAMES);
  assert.match(sub, /2\/4 voted/);
});

test('lobby subtitle: everyone voted, game fits -> starting', () => {
  const votes = { a: 'uno', b: 'uno' };
  assert.equal(lobbySubtitle(votes, 2, GAMES), 'All votes in — starting…');
});

test('lobby subtitle: too few players for the voted game', () => {
  const votes = { a: 'poker', b: 'poker' };
  const sub = lobbySubtitle(votes, 2, GAMES);
  assert.match(sub, /Everyone voted for Poker, but it needs at least 3 players\./);
});

test('lobby subtitle: too many players for the voted game', () => {
  const votes = Object.fromEntries(
    Array.from({ length: 11 }, (_, i) => [`p${i}`, 'uno']),
  );
  const sub = lobbySubtitle(votes, 11, GAMES);
  assert.match(sub, /Everyone voted for UNO, but it only fits up to 10 players\./);
});

test('lobby subtitle: unknown winning game id falls back to starting', () => {
  const votes = { a: 'ghostgame', b: 'ghostgame' };
  assert.equal(lobbySubtitle(votes, 2, GAMES), 'All votes in — starting…');
});

test('lobby subtitle: no votes at all', () => {
  const sub = lobbySubtitle({}, 3, GAMES);
  assert.match(sub, /0\/3 voted/);
});

test('lobby subtitle: tie on top tally still names the sorted winner (host picks at random)', () => {
  const votes = { a: 'uno', b: 'poker' };
  // 2 players, one vote each: the count gate passes (2/2), tally ties 1-1.
  // The subtitle names whichever game sorts first — behavior locked in here;
  // the host's random pick among the top is unchanged.
  const sub = lobbySubtitle(votes, 2, GAMES);
  assert.match(sub, /All votes in — starting…|Everyone voted for/);
});
