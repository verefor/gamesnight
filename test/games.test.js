import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRoom, connect, join, waitFor, lastOf, lastView, waitForView, waitForQuitVotes, choice, endVotesOf, rosterOf, colorOfId, send, shutdown } from './helpers.js';

// Small WS test helpers (same shape as integration.test.js).
// Last message matching pred (game states accumulate; the latest wins).
// Drive one full hangman game: each round the current master sets a word
// (cycled from `words`) and a guesser wins it with a whole-word guess, until
// every player has set a word and the session reaches the results screen.
async function playOutGame(clients, words = ['CAT']) {
  const list = Array.isArray(words) ? words : [words];
  let i = 0; // word cycling
  for (;;) {
    const views = clients.map((cl) => lastView(cl.messages));
    if (views.some((v) => v.phase === 'over')) break;
    const round = views[0].round; // the round the session is in right now
    const word = list[i % list.length];
    i += 1;
    const masterIdx = views.findIndex((v) => v.role === 'master');
    const master = clients[masterIdx];
    const masterId = views[masterIdx].master;
    send(master, { t: 'gameAction', action: 'setWord', word });
    for (const cl of clients) await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'guess' && m.state.round === round);
    const guesser = clients.find((cl) => choice(cl) !== masterId);
    send(guesser, { t: 'gameAction', action: 'guessWord', word });
    for (const cl of clients) {
      await waitFor(cl.messages, (m) => m.t === 'game' &&
        (m.state.phase === 'over' || (m.state.phase === 'setup' && m.state.round === round + 1 && m.state.master !== masterId)));
    }
  }
  for (const cl of clients) await waitFor(cl.messages, (m) => m.t === 'ended');
}

// Poll the LATEST game view until it matches (states accumulate, so first-match
// helpers would hit stale rounds).
async function startHangman(s, clients) {
  for (const c of clients) send(c, { t: 'voteGame', gameId: 'hangman' });
  for (const c of clients) await waitFor(c.messages, (m) => m.t === 'gameStart');
}

test('lobby: welcome lists games, votes broadcast and toggle, all-voted starts game', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const lobbyA = await waitFor(a.messages, (m) => m.t === 'lobby');
    const hangmanMeta = lobbyA.games.find((g) => g.id === 'hangman');
    assert.ok(hangmanMeta, 'hangman listed in lobby');
    assert.equal(hangmanMeta.name, 'Hangman');
    assert.equal(hangmanMeta.minPlayers, 2);
    assert.deepEqual(lobbyA.votes, {});

    const b = await join(s, 'Bob');
    const aId = a.messages.find((m) => m.t === 'welcome').you;

    // invalid vote ignored (no lobby broadcast)
    const before = b.messages.length;
    send(a, { t: 'voteGame', gameId: 'nope' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(b.messages.length, before);

    // vote broadcasts to everyone
    send(a, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[aId] === 'hangman');
    const lobbyB = await waitFor(b.messages, (m) => m.t === 'lobby' && m.votes[aId] === 'hangman');
    assert.deepEqual(lobbyB.votes, { [aId]: 'hangman' });

    // voting again takes the vote back
    send(a, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(b.messages, (m) => m.t === 'lobby' && !m.votes[aId]);

    // re-vote; when everyone has voted the most-voted game starts
    send(a, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(b.messages, (m) => m.t === 'lobby' && m.votes[aId] === 'hangman');
    send(b, { t: 'voteGame', gameId: 'hangman' });

    const startA = await waitFor(a.messages, (m) => m.t === 'gameStart');
    assert.equal(startA.game, 'hangman');
    await waitFor(b.messages, (m) => m.t === 'gameStart');

    // per-player views: exactly one master, phase setup, no word anywhere
    const viewA = lastView(a.messages);
    const viewB = lastView(b.messages);
    assert.equal(viewA.phase, 'setup');
    assert.equal(viewB.phase, 'setup');
    assert.equal(viewA.game, 'hangman');
    const roles = [viewA.role, viewB.role].sort();
    assert.deepEqual(roles, ['guesser', 'master']);
    assert.equal('word' in viewA, false);
    assert.equal('word' in viewB, false);
    // Setup is the master's turn — both views point at the same master.
    assert.equal(viewA.master, viewB.master);
    assert.equal(viewA.turn, viewA.master);
    assert.equal(viewB.turn, viewB.master);
  } finally {
    await shutdown(s);
  }
});

test('hangman: word stays private, turn order rotates, wrong/right guesses, hang scores for the master', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    const clients = [a, b, c];
    await startHangman(s, clients);

    const views = clients.map((cl) => lastView(cl.messages));
    const masterIdx = views.findIndex((v) => v.role === 'master');
    assert.notEqual(masterIdx, -1);
    const master = clients[masterIdx];
    const guessers = clients.filter((_, i) => i !== masterIdx);
    const ids = clients.map((cl) => cl.messages.find((m) => m.t === 'welcome').you);
    const masterId = ids[masterIdx];
    const guesserIds = ids.filter((id) => id !== masterId);

    // setup views hide the word from everyone (incl. master — not set yet)
    for (const v of views) {
      assert.equal('word' in v, false);
      assert.equal(v.round, 1);
      assert.equal(v.totalRounds, 3);
      assert.equal(v.lastRound, null);
    }

    master.send({ t: 'gameAction', action: 'setWord', word: 'Silver Lining' });
    for (const cl of clients) await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'guess');

    const masterView = lastView(master.messages);
    assert.equal(masterView.word, 'SILVER LINING');
    assert.equal(masterView.masked, '______ ______');
    assert.equal(masterView.master, masterId);

    // guesser views: masked only, never the word
    const g0View = lastView(guessers[0].messages);
    assert.equal(g0View.word, undefined);
    assert.equal(g0View.masked, '______ ______');
    assert.equal(g0View.isTurn, true, 'first guesser has the turn');
    assert.equal(g0View.turn, guesserIds[0]);
    assert.equal(lastView(guessers[1].messages).isTurn, false);

    const missesOf = (cl) => lastView(cl.messages).misses;

    // wrong letter: miss + turn advances
    send(guessers[0], { t: 'gameAction', action: 'guessLetter', letter: 'x' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.misses === 1);
    assert.equal(lastView(guessers[1].messages).turn, guesserIds[1]);
    assert.equal(lastView(guessers[1].messages).isTurn, true);

    // right letter: revealed, same player continues
    send(guessers[1], { t: 'gameAction', action: 'guessLetter', letter: 'S' });
    await waitFor(guessers[0].messages, (m) => m.t === 'game' && m.state.masked === 'S_____ ______');
    assert.equal(lastView(guessers[0].messages).turn, guesserIds[1], 'correct guess keeps the turn');
    assert.equal(missesOf(guessers[0]), 1);

    // duplicate letter ignored
    const countGame = (cl) => cl.messages.filter((m) => m.t === 'game').length;
    const dupBefore = countGame(guessers[0]);
    send(guessers[1], { t: 'gameAction', action: 'guessLetter', letter: 's' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(countGame(guessers[0]), dupBefore);

    // wrong again → wraps to first guesser
    send(guessers[1], { t: 'gameAction', action: 'guessLetter', letter: 'Z' });
    await waitFor(guessers[0].messages, (m) => m.t === 'game' && m.state.misses === 2);
    assert.equal(lastView(guessers[0].messages).turn, guesserIds[0]);

    // only the current player may act: other guesser's guess ignored
    const idleBefore = countGame(guessers[1]);
    send(guessers[1], { t: 'gameAction', action: 'guessLetter', letter: 'Q' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(countGame(guessers[1]), idleBefore);

    // whole-word guess that is wrong counts as a miss
    send(guessers[0], { t: 'gameAction', action: 'guessWord', word: 'Not The Word' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.misses === 3);
    assert.equal(lastView(guessers[1].messages).turn, guesserIds[1]);

    // burn the remaining misses → hang: the master scores, the next master takes over
    send(guessers[1], { t: 'gameAction', action: 'guessLetter', letter: 'B' });
    await waitFor(guessers[0].messages, (m) => m.t === 'game' && m.state.misses === 4);
    send(guessers[0], { t: 'gameAction', action: 'guessLetter', letter: 'D' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.misses === 5);
    send(guessers[1], { t: 'gameAction', action: 'guessLetter', letter: 'F' });

    for (const cl of clients) {
      const next = await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'setup' && m.state.round === 2);
      assert.equal(next.state.totalRounds, 3);
      assert.deepEqual(next.state.lastRound, {
        round: 1,
        word: 'SILVER LINING',
        win: false,
        winners: [masterId],
        gains: { [masterId]: 1 },
      });
      assert.equal(next.state.scores[masterId], 1);
    }
    const master2 = lastView(a.messages).master;
    assert.notEqual(master2, masterId, 'the next player takes over as master');

    // finish the game: every remaining player sets a word, a guesser wins each
    await playOutGame(clients, ['CAT', 'DOG']);

    for (const cl of clients) {
      const over = await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'over');
      assert.equal(over.state.totalRounds, 3);
      assert.ok(over.state.result.winners.length >= 1, 'standings produced a winner');
      assert.equal(over.state.turn, null);
    }
    // results screen: everyone gets the ended state with an empty end-vote
    for (const cl of clients) {
      const ended = await waitFor(cl.messages, (m) => m.t === 'ended');
      assert.equal(ended.game, 'hangman');
      assert.deepEqual(ended.votes, {});
    }
  } finally {
    await shutdown(s);
  }
});

test('hangman: guessing the whole word wins the round and rotates the master', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await startHangman(s, [a, b]);

    const master = lastView(a.messages).role === 'master' ? a : b;
    const guesser = master === a ? b : a;
    const masterId = choice(master);
    const guesserId = choice(guesser);

    send(master, { t: 'gameAction', action: 'setWord', word: 'CAT' });
    await waitFor(guesser.messages, (m) => m.t === 'game' && m.state.phase === 'guess');

    send(guesser, { t: 'gameAction', action: 'guessWord', word: 'cat' });
    // round won → next master's setup, with the round result and the score
    for (const cl of [master, guesser]) {
      const next = await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'setup' && m.state.round === 2);
      assert.equal(next.state.totalRounds, 2);
      assert.deepEqual(next.state.lastRound, {
        round: 1,
        word: 'CAT',
        win: true,
        winners: [guesserId],
        gains: { [guesserId]: 1 },
      });
      assert.equal(next.state.scores[guesserId], 1);
      assert.equal(next.state.scores[masterId], 0);
    }
    assert.equal(lastView(guesser.messages).master, guesserId, 'the winner now sets a word');

    // last round: the previous guesser wins it too — one point apiece, a tie
    await playOutGame([a, b], ['DOG']);
    const over = await waitFor(guesser.messages, (m) => m.t === 'game' && m.state.phase === 'over');
    assert.deepEqual(over.state.result.winners, [guesserId, masterId].sort());
    assert.equal(over.state.scores[guesserId], 1);
    assert.equal(over.state.scores[masterId], 1);
    await waitFor(master.messages, (m) => m.t === 'game' && m.state.phase === 'over');
  } finally {
    await shutdown(s);
  }
});

test('hangman: invalid word is rejected with a warn, phase unchanged', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await startHangman(s, [a, b]);

    const master = lastView(a.messages).role === 'master' ? a : b;
    const guesser = master === a ? b : a;

    send(master, { t: 'gameAction', action: 'setWord', word: 'X' });
    const warn = await waitFor(master.messages, (m) => m.t === 'warn');
    assert.match(warn.message, /letters/i);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(lastView(master.messages).phase, 'setup');
    assert.equal(lastView(guesser.messages).phase, 'setup');
  } finally {
    await shutdown(s);
  }
});

test('hangman: master leaving during setup hands the word to the next player', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    await startHangman(s, [a, b, c]);

    const master = [a, b, c].find((cl) => lastView(cl.messages).role === 'master');
    const masterId = choice(master);

    master.close();
    // no abort: the next player takes over as master, one round shorter
    for (const cl of [a, b, c]) {
      if (cl === master) continue;
      const v = await waitFor(cl.messages, (m) => m.t === 'game' && m.state.phase === 'setup' && m.state.master !== masterId);
      assert.equal(v.state.totalRounds, 2);
      assert.equal(v.state.lastRound, null, 'no round result — the word was never set');
    }
  } finally {
    await shutdown(s);
  }
});

test('hangman: master leaving a two-player game aborts with gameOver + lobby', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await startHangman(s, [a, b]);

    const master = lastView(a.messages).role === 'master' ? a : b;
    const other = master === a ? b : a;
    master.close();

    const over = await waitFor(other.messages, (m) => m.t === 'gameOver');
    assert.equal(over.aborted, true);
    assert.ok(other.messages.some((m) => m.t === 'system' && /cancelled/.test(m.text)));
    const lobby = await waitFor(other.messages, (m) => m.t === 'lobby');
    assert.deepEqual(lobby.votes, {});
  } finally {
    await shutdown(s);
  }
});

test('hangman: guesser leaving advances the turn; last guesser leaving aborts', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    await startHangman(s, [a, b, c]);

    const views = [lastView(a.messages), lastView(b.messages), lastView(c.messages)];
    const clients = [a, b, c];
    const masterIdx = views.findIndex((v) => v.role === 'master');
    const master = clients[masterIdx];
    const guessers = clients.filter((_, i) => i !== masterIdx);
    const ids = clients.map((cl) => cl.messages.find((m) => m.t === 'welcome').you);
    const guesserIds = ids.filter((_, i) => i !== masterIdx);

    send(master, { t: 'gameAction', action: 'setWord', word: 'HELLO' });
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.phase === 'guess');
    assert.equal(lastView(guessers[0].messages).turn, guesserIds[0]);

    // first guesser leaves → turn passes to the remaining guesser
    guessers[0].close();
    await waitFor(guessers[1].messages, (m) => m.t === 'game' && m.state.turn === guesserIds[1]);

    // last guesser leaves → abort
    guessers[1].close();
    const over = await waitFor(master.messages, (m) => m.t === 'gameOver');
    assert.equal(over.aborted, true);
  } finally {
    await shutdown(s);
  }
});

test('end vote: unanimous Play again starts a fresh round', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await startHangman(s, [a, b]);
    await playOutGame([a, b], 'CAT');

    const aId = choice(a);
    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    send(a, { t: 'voteEnd', choice: 'again' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[aId] === 'again');
    // one vote short: no rematch yet
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore);

    send(b, { t: 'voteEnd', choice: 'again' });
    await waitFor(a.messages, (m) => m.t === 'gameStart' && m.game === 'hangman');
    await waitFor(b.messages, (m) => m.t === 'gameStart');
    // fresh round: setup phase, roles reassigned
    await waitForView(a, (v) => v.phase === 'setup');
    await waitForView(b, (v) => v.phase === 'setup');
  } finally {
    await shutdown(s);
  }
});

test('end vote: different-game majority returns everyone to the lobby; votes toggle', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    const clients = [a, b, c];
    await startHangman(s, clients);
    await playOutGame(clients, 'HEY');

    // toggle on and back off
    send(a, { t: 'voteEnd', choice: 'different' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[choice(a)] === 'different');
    send(a, { t: 'voteEnd', choice: 'different' });
    await waitFor(b.messages, (m) => m.t === 'ended' && Object.keys(m.votes).length === 0);

    // two of three want a different game (Cara holds out for again) → lobby
    send(a, { t: 'voteEnd', choice: 'different' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[choice(a)] === 'different');
    send(b, { t: 'voteEnd', choice: 'different' });
    send(c, { t: 'voteEnd', choice: 'again' });
    for (const cl of clients) {
      const over = await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
      assert.ok(over);
      const lobby = await waitFor(cl.messages, (m) => m.t === 'lobby');
      assert.deepEqual(lobby.votes, {});
    }
    assert.equal(s.room.count, 3);
  } finally {
    await shutdown(s);
  }
});

test('end vote: tie goes to the lobby', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await startHangman(s, [a, b]);
    await playOutGame([a, b], 'CAT');

    send(a, { t: 'voteEnd', choice: 'again' });
    await waitFor(b.messages, (m) => m.t === 'ended' && m.votes[choice(a)] === 'again');
    send(b, { t: 'voteEnd', choice: 'different' });
    for (const cl of [a, b]) {
      await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
      await waitFor(cl.messages, (m) => m.t === 'lobby');
    }
  } finally {
    await shutdown(s);
  }
});

test('end vote: late joiner during results receives ended state and can vote', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    await startHangman(s, [a, b]);
    await playOutGame([a, b], 'CAT');

    const c = await join(s, 'Cara');
    const endedC = await waitFor(c.messages, (m) => m.t === 'ended');
    assert.equal(endedC.game, 'hangman');
    assert.deepEqual(endedC.votes, {});

    // 3 players must all vote again before the rematch fires
    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    send(c, { t: 'voteEnd', choice: 'again' });
    await waitFor(a.messages, (m) => m.t === 'ended' && m.votes[choice(c)] === 'again');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore);

    send(a, { t: 'voteEnd', choice: 'again' });
    send(b, { t: 'voteEnd', choice: 'again' });
    await waitFor(c.messages, (m) => m.t === 'gameStart');
    await waitForView(c, (v) => v.phase === 'setup');
  } finally {
    await shutdown(s);
  }
});

test('lobby: vote survives a player leaving and rejoining', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    const aId = choice(a);

    send(a, { t: 'voteGame', gameId: 'hangman' });
    send(b, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(c.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 2);

    // Bob (voted) drops; his vote is parked, the lobby updates for the others.
    b.close();
    const afterLeave = await waitFor(a.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 1);
    assert.deepEqual(afterLeave.votes, { [aId]: 'hangman' });

    // Bob rejoins (fresh connection, same name): his vote comes back and is
    // visible to everyone — no round starts while Cara still has to vote.
    const b2 = await join(s, 'Bob');
    const b2Id = choice(b2);
    const restored = await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[b2Id] === 'hangman');
    assert.deepEqual(restored.votes, { [aId]: 'hangman', [b2Id]: 'hangman' });
    const lobbyB2 = await waitFor(b2.messages, (m) => m.t === 'lobby' && m.votes[b2Id] === 'hangman');
    assert.deepEqual(lobbyB2.votes, { [aId]: 'hangman', [b2Id]: 'hangman' });

    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore, 'no early start');

    // Cara's vote completes the set → round starts
    send(c, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    await waitFor(b2.messages, (m) => m.t === 'gameStart');
  } finally {
    await shutdown(s);
  }
});

test('end vote: choice survives a player leaving and rejoining', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    const clients = [a, b, c];
    await startHangman(s, clients);
    await playOutGame(clients, 'HEY');

    // Two of three vote "again"; the round must not resolve yet.
    send(a, { t: 'voteEnd', choice: 'again' });
    send(b, { t: 'voteEnd', choice: 'again' });
    await waitFor(c.messages, (m) => m.t === 'ended' && Object.keys(m.votes).length === 2);

    // Bob drops mid-results; his choice is parked, Ann still sees her vote.
    b.close();
    const aId = choice(a);
    const afterLeave = await waitFor(a.messages, (m) => m.t === 'ended' && Object.keys(m.votes).length === 1);
    assert.deepEqual(afterLeave.votes, { [aId]: 'again' });

    // Bob rejoins: his "again" is restored for everyone, still no rematch.
    const b2 = await join(s, 'Bob');
    const b2Id = choice(b2);
    const restored = await waitFor(a.messages, (m) => m.t === 'ended' && m.votes[b2Id] === 'again');
    assert.deepEqual(restored.votes, { [aId]: 'again', [b2Id]: 'again' });
    const endedB2 = await waitFor(b2.messages, (m) => m.t === 'ended' && m.votes[b2Id] === 'again');
    assert.deepEqual(endedB2.votes, { [aId]: 'again', [b2Id]: 'again' });

    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore, 'no early rematch');

    // Cara completes the vote → rematch
    send(c, { t: 'voteEnd', choice: 'again' });
    await waitFor(a.messages, (m) => m.t === 'gameStart');
    await waitFor(b2.messages, (m) => m.t === 'gameStart');
  } finally {
    await shutdown(s);
  }
});

test('identity: same clientId rejoins as the same player (id kept, color kept or reassigned)', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann', 'client-ann-00000001');
    const aId = choice(a);
    const aColor = colorOfId(a, aId);
    a.close();

    // A different client may claim the same name but gets a different player.
    const stranger = await join(s, 'Ann', 'client-stranger-0001');
    assert.notEqual(choice(stranger), aId);

    // Someone takes Ann's color while she is away.
    send(stranger, { t: 'color', color: aColor });
    await waitFor(stranger.messages, (m) => m.t === 'update' && m.player.color === aColor);

    // Ann rejoins with her original clientId: same player id, fresh name is
    // honored, color reassigned because it was taken.
    const a2 = await join(s, 'Amanda', 'client-ann-00000001');
    assert.equal(choice(a2), aId, 'same player id after rejoin');
    assert.notEqual(colorOfId(a2, aId), aColor, 'taken color was reassigned');

    // A brand-new clientId is a brand-new player.
    const a3 = await join(s, 'Ann', 'client-ann-00000002');
    assert.notEqual(choice(a3), aId);

    // A clientId still held by a LIVE player is not reattached to another
    // connection (e.g. the same browser opened twice).
    const a4 = await join(s, 'Ann2', 'client-ann-00000001');
    assert.notEqual(choice(a4), aId);
    assert.equal(s.room.count, 4);
  } finally {
    await shutdown(s);
  }
});

test('identity: parked lobby vote follows the client across a rename', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann', 'client-a-0000000001');
    const b = await join(s, 'Bob', 'client-b-0000000001');
    const c = await join(s, 'Cara', 'client-c-0000000001');

    send(a, { t: 'voteGame', gameId: 'hangman' });
    send(b, { t: 'voteGame', gameId: 'hangman' });
    await waitFor(c.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 2);
    b.close();
    await waitFor(a.messages, (m) => m.t === 'lobby' && Object.keys(m.votes).length === 1);

    // Bob rejoins renamed — the vote must come back because it is parked by
    // clientId, not by name.
    const b2 = await join(s, 'Robert', 'client-b-0000000001');
    const b2Id = choice(b2);
    assert.equal(b2Id, choice(b), 'same player id after rename rejoin');
    const restored = await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[b2Id] === 'hangman');
    assert.deepEqual(restored.votes, { [choice(a)]: 'hangman', [b2Id]: 'hangman' });

    // The parked vote is consumed by the restore: another connection with the
    // same clientId (live duplicate) must NOT inherit it or start the round.
    const b3 = await join(s, 'Robert2', 'client-b-0000000001');
    assert.notEqual(choice(b3), b2Id, 'live clientId is not reattached');
    await waitFor(a.messages, (m) => m.t === 'lobby' && m.votes[choice(b3)] === undefined);
    const startsBefore = a.messages.filter((m) => m.t === 'gameStart').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(a.messages.filter((m) => m.t === 'gameStart').length, startsBefore, 'no phantom vote');
  } finally {
    await shutdown(s);
  }
});

// Poll the LATEST quitVotes message (they accumulate: gameStart broadcasts an
// empty one, so first-match helpers would hit stale states).
test('quit vote: unanimous quit aborts the round back to the lobby', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    const clients = [a, b, c];
    await startHangman(s, clients);

    // gameStart is followed by an empty quitVotes broadcast (button shows 0/N)
    assert.deepEqual(await waitForQuitVotes(a, () => true), {});

    // One of three votes: broadcast, but not unanimous — the round stays on.
    const aId = choice(a);
    send(a, { t: 'voteQuit' });
    assert.deepEqual(await waitForQuitVotes(b, (v) => v[aId]), { [aId]: true });

    // Voting again takes the vote back.
    send(a, { t: 'voteQuit' });
    assert.deepEqual(await waitForQuitVotes(b, (v) => Object.keys(v).length === 0), {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(a.messages.filter((m) => m.t === 'gameOver').length, 0, 'no abort without unanimity');

    // Two of three is still not enough.
    send(a, { t: 'voteQuit' });
    await waitForQuitVotes(c, (v) => v[aId]);
    send(b, { t: 'voteQuit' });
    await waitForQuitVotes(c, (v) => v[choice(b)]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(a.messages.filter((m) => m.t === 'gameOver').length, 0, 'no abort on 2 of 3');

    // The last vote completes unanimity → abort to lobby.
    send(c, { t: 'voteQuit' });
    for (const cl of clients) {
      await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
      const lobby = await waitFor(cl.messages, (m) => m.t === 'lobby');
      assert.deepEqual(lobby.votes, {}, 'lobby votes cleared after abort');
    }
    await waitFor(a.messages, (m) => m.t === 'system' && /Quit vote passed/.test(m.text));
  } finally {
    await shutdown(s);
  }
});

test('quit vote: unanimity required; leaver vote dropped; late joiner sees state', async () => {
  const s = await makeRoom();
  try {
    const a = await join(s, 'Ann');
    const b = await join(s, 'Bob');
    const c = await join(s, 'Cara');
    await startHangman(s, [a, b, c]);

    // A guesser (not the master — their departure would shorten the rotation)
    // votes, then leaves: the vote is dropped.
    const masterId = lastView(a.messages).master;
    const guessers = [a, b, c].filter((cl) => choice(cl) !== masterId);
    const leaver = guessers[0];
    const stayers = [a, b, c].filter((cl) => cl !== leaver);

    // A guesser votes (1 of 3 — no majority), then leaves: the vote is dropped.
    // (The watcher must be a stayer — the leaver's socket goes quiet.)
    const leaverId = choice(leaver);
    const watcher = stayers[0];
    send(leaver, { t: 'voteQuit' });
    await waitForQuitVotes(watcher, (v) => v[leaverId]);
    leaver.close();
    assert.deepEqual(await waitForQuitVotes(watcher, (v) => Object.keys(v).length === 0), {});
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(watcher.messages.filter((m) => m.t === 'gameOver').length, 0, 'leaver vote dropped, no abort');

    // A late joiner receives the live (empty) quit vote state…
    const d = await join(s, 'Dana');
    assert.deepEqual(await waitForQuitVotes(d, () => true), {});

    // …and with three players in the room, two votes are not unanimous…
    send(stayers[0], { t: 'voteQuit' });
    await waitForQuitVotes(d, (v) => Object.keys(v).length === 1);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(watcher.messages.filter((m) => m.t === 'gameOver').length, 0, 'one vote is not enough');
    send(stayers[1], { t: 'voteQuit' });
    await waitForQuitVotes(d, (v) => Object.keys(v).length === 2);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(watcher.messages.filter((m) => m.t === 'gameOver').length, 0, 'two of three is not enough');

    // …but when the last player also votes, unanimity aborts the round for everyone.
    send(d, { t: 'voteQuit' });
    for (const cl of [...stayers, d]) {
      await waitFor(cl.messages, (m) => m.t === 'gameOver' && m.aborted === true);
    }
  } finally {
    await shutdown(s);
  }
});
