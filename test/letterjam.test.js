import { test } from 'node:test';
import assert from 'node:assert/strict';
import { create as createLetterJam, clampSettings, meta, DECK_DIST, DECK_SIZE } from '../client/js/host/games/letterjam.js';
import { loadAll, dictionarySet } from '../client/js/host/data.js';
import { makeRoom, join, waitFor, lastView, waitForView, choice, send, shutdown } from './helpers.js';

await loadAll();

// ---------- direct session tests (deterministic rng injection) ----------

const P = (id) => ({ id, name: id.toUpperCase(), color: '#ffffff' });

function makeSession(players, { settings, rng } = {}) {
  let ended = false;
  let aborted = null;
  const ctx = {
    players: () => players.map((p) => ({ ...p })),
    sendTo: () => {},
    broadcast: () => {},
    sendViews: () => {},
    end: () => { ended = true; },
    abort: (text) => { ended = true; aborted = text; },
    ...(rng ? { rng } : {}),
  };
  const s = createLetterJam(ctx);
  if (settings) {
    assert.equal(s.action(P(players[0].id), { action: 'setSettings', settings }), true);
  }
  s.start();
  return { s, ended: () => ended, aborted: () => aborted };
}

const readyAll = (s, ids) => { for (const id of ids) assert.equal(s.action(P(id), { action: 'ready' }), true); };

// Build a clue proposal for `giver` over the given stand indexes and push it
// through the vote: every seated player votes for it.
function proposeAndVote(s, giver, standIdxs) {
  const v = s.view(giver);
  const sources = standIdxs.map((i) => ({ s: i }));
  assert.equal(s.action(P(giver), { action: 'propose', sources }), true, `${giver} proposes`);
  const proposalId = s.view(giver).proposals.find((p) => p.mine).id;
  for (const id of s.view(giver).players.map((p) => p.id)) {
    assert.equal(s.action(P(id), { action: 'vote', choice: proposalId }), true, `${id} votes`);
  }
}

// Everyone required submits in the mark phase (involved players record a
// guess and stay; bonus-asked players pass). Safe to call in any phase --
// no-ops unless the table is marking.
function submitAll(s) {
  const v = s.view('p1');
  if (v.phase !== 'mark') return;
  const involved = [...(v.involved || [])];
  const asked = [...(v.bonusAsked || [])];
  for (const id of involved) {
    assert.equal(s.action(P(id), { action: 'mark', guess: 'A', moveOn: false }), true, `${id} marks`);
  }
  for (const id of asked) {
    assert.equal(s.action(P(id), { action: 'bonusGuess', guess: 'PASS' }), true, `${id} passes`);
  }
}

test('clampSettings: range clamps, junk dropped, boolean coerced', () => {
  assert.deepEqual(clampSettings({ wordLength: 2 }), { wordLength: 3 });
  assert.deepEqual(clampSettings({ wordLength: 9 }), { wordLength: 7 });
  assert.deepEqual(clampSettings({ greenTokens: 99 }), { greenTokens: 15 });
  assert.deepEqual(clampSettings({ greenTokens: 'bogus' }), { greenTokens: 9 });
  assert.deepEqual(clampSettings({ strictWords: 'no' }), { strictWords: false });
  assert.deepEqual(clampSettings({ nonsense: 1 }), {});
});

test('meta: word-category coop for 2-6 players', () => {
  assert.equal(meta.id, 'letterjam');
  assert.equal(meta.category, 'word');
  assert.equal(meta.minPlayers, 2);
  assert.equal(meta.maxPlayers, 6);
  assert.equal(meta.name, 'Letter Jam');
});

test('deck: 64 cards over the official letter set (no J Q V X Z)', () => {
  assert.equal(DECK_SIZE, 64);
  for (const banned of ['J', 'Q', 'V', 'X', 'Z']) assert.equal(banned in DECK_DIST, false, banned);
});

test('deal: rows are deck-letter words, stands dealt, tokens set', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  const v = s.view('p1');
  assert.equal(v.phase, 'clue');
  assert.equal(v.round, 1);
  assert.equal(v.stands.length, 6);
  // Two player stands, four nonplayer stacks.
  assert.equal(v.stands.filter((st) => st.kind === 'player').length, 2);
  assert.equal(v.stands.filter((st) => st.kind === 'nonplayer').length, 4);
  for (const st of v.stands.slice(2)) {
    assert.ok(st.letter, 'nonplayer stand shows a letter');
    assert.equal(st.stack, 7, 'stack of 8 minus the top card');
  }
  // Rows are 5 letters from the deck; the dealt word is a real dictionary word.
  const dict = dictionarySet();
  for (const id of ['p1', 'p2']) {
    const row = s.row.get(id);
    assert.equal(row.length, 5);
    assert.ok(dict.has(s.word.get(id)), `${s.word.get(id)} is a real word`);
  }
  // Tokens: the two-player game gives each player three red clues; greens
  // split locked (center + one per stack) vs available.
  assert.equal(s.redsLeft(), 6);
  assert.equal(s.greensAvailable, 4); // 9 greens - 1 center - 4 stack tokens
  assert.equal(s.greensLocked, 5);
});

test('privacy: own letters never appear in the owner view', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  for (const id of ['p1', 'p2']) {
    const v = s.view(id);
    const myStand = s.stand.get(id);
    assert.equal(v.stands[myStand].letter, null, 'own stand letter hidden');
    assert.equal(v.stands[myStand].mine, true);
    // The sheet carries only clue texts and guesses -- never letters.
    for (const pos of v.me.positions) {
      for (const clue of pos.clues) assert.equal(clue.includes(s.row.get(id)[0]), false, 'no own letter in sheet');
    }
    assert.equal('row' in v.me, false);
    assert.equal('letters' in v.me, false);
    assert.equal('word' in v, false);
    // Other stands and the nonplayer stands are public.
    const other = id === 'p1' ? 'p2' : 'p1';
    assert.equal(v.stands[s.stand.get(other)].letter, s.row.get(other)[s.pointer.get(other)]);
  }
});

test('clue proposal: own stand rejected, garbage rejected, replaced proposals strand votes', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  const v = s.view('p1');
  const myStand = s.stand.get('p1');
  const otherStand = s.stand.get('p2');
  const extraStand = 2;

  // Own stand, junk, and wrong shapes all bounce.
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: myStand }, { s: otherStand }] }), false, 'own stand');
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: 99 }] }), false, 'no such stand');
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ x: 1 }] }), false, 'broken source');
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: otherStand }] }), false, 'too short');
  assert.equal(s.action(P('p1'), { action: 'propose', sources: Array(17).fill({ w: true }) }), false, 'too long');
  assert.equal(s.view('p1').proposals.length, 0, 'nothing landed');

  // A legal proposal lands, and replacing it strands the votes on the old one.
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: otherStand }, { s: extraStand }] }), true);
  const first = s.view('p1').proposals[0];
  assert.deepEqual(first.meta, { len: 2, players: 1, extras: 1, bonus: 0, wild: false });
  assert.equal(s.action(P('p2'), { action: 'vote', choice: first.id }), true);
  assert.deepEqual(s.view('p1').votes, { p2: first.id });
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: otherStand }, { w: true }] }), true, 'replace');
  assert.deepEqual(s.view('p1').votes, {}, 'the vote for the old proposal was stranded');
  const second = s.view('p1').proposals[0];
  assert.notEqual(second.id, first.id);
  assert.deepEqual(second.meta, { len: 2, players: 1, extras: 0, bonus: 0, wild: true });
});

test('full round: proposal wins the vote, red token spent, clue marked, stand consumed', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  const giver = 'p1';
  const otherStand = s.stand.get('p2');
  const extraStand = 2;
  const letterBefore = s.stands[extraStand].letter;

  proposeAndVote(s, giver, [otherStand, extraStand]);
  const stackBefore = [...s.stands[extraStand].stack];
  const v = s.view(giver);
  assert.equal(v.phase, 'mark');
  assert.equal(v.clue.giver, giver);
  assert.equal(v.tokens.reds, 5, 'one red allowance spent (6 - 1)');
  assert.equal(s.given.get(giver), 1);

  // The clue shows the giver the real letters (none of them are theirs).
  for (const [i, src] of v.clue.sources.entries()) {
    assert.equal(src.letter, src.s === otherStand ? s.row.get('p2')[0] : letterBefore);
  }
  // The marked player sees "?" where their own letter was used -- and nowhere else.
  const marked = s.view('p2');
  assert.equal(marked.myInvolved, true);
  assert.equal(marked.clue.sources[0].letter, null, 'own position hidden');
  assert.equal(marked.clue.sources[1].letter, letterBefore);
  assert.equal(marked.me.positions[0].clues[0], `?${letterBefore}`, 'sheet record with ?');

  // Only involved players may mark; p1 has nothing to submit.
  assert.equal(s.action(P('p1'), { action: 'mark', guess: 'A', moveOn: false }), false);
  assert.equal(s.action(P('p2'), { action: 'mark', guess: '1', moveOn: false }), false, 'not a letter');
  assert.equal(s.action(P('p2'), { action: 'mark', guess: 'A', moveOn: false }), true);
  assert.equal(s.view('p2').me.positions[0].guess, 'A', 'guess recorded on the sheet');

  // Round end: the used nonplayer stand discarded its letter and drew the
  // next card from its stack.
  const v2 = s.view('p1');
  assert.equal(v2.phase, 'clue');
  assert.equal(v2.round, 2);
  assert.equal(s.stands[extraStand].letter, stackBefore[stackBefore.length - 1], 'next card came off the stack');
  assert.equal(s.stands[extraStand].stack.length, stackBefore.length - 1, 'stack shrank');
  assert.equal(s.stands[extraStand].stackEmpty, false, 'stack not empty yet');
  // Nobody moved on.
  assert.equal(s.pointer.get('p2'), 0);
});

test('move-on: strictly forward, needs a clue, advances the pointer', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  // p2 has no clue yet -- moving on is refused.
  assert.equal(s.action(P('p2'), { action: 'moveOn' }), false, 'no clue for this letter yet');

  // Round 1: p2's stand is clued; they record a guess and move on.
  proposeAndVote(s, 'p1', [s.stand.get('p2'), 2]);
  assert.equal(s.action(P('p2'), { action: 'mark', guess: 'A', moveOn: true }), true);
  assert.equal(s.view('p1').phase, 'clue', 'round resolved');
  assert.equal(s.pointer.get('p2'), 1, 'pointer advanced');
  // p2's own view hides the letter -- look through p1's eyes instead.
  assert.equal(s.view('p1').stands[s.stand.get('p2')].letter, s.row.get('p2')[1], 'stand shows the next letter');

  // Round 2: a clue that touches nobody resolves itself; p2's move-on toggle
  // (from an earlier clue) is refused outside... actually allowed in the clue
  // phase -- but round 2 already ended, so we are in round 3 now.
  proposeAndVote(s, 'p1', [2, 3]);
  assert.equal(s.view('p1').phase, 'clue', 'nobody was involved -- round resolved itself');
  assert.equal(s.view('p1').round, 3);

  // Round 3: position 1 was never clued, so p2 cannot pre-declare a move-on;
  // a fresh clue for the stand lets them move again.
  assert.equal(s.action(P('p2'), { action: 'moveOn' }), false, 'position 1 has no clue yet');
  proposeAndVote(s, 'p1', [s.stand.get('p2'), 4]);
  assert.equal(s.action(P('p2'), { action: 'mark', guess: 'B', moveOn: true }), true);
  assert.equal(s.pointer.get('p2'), 2, 'moved again');
});

test('token economy: red allowance first, greens after, center unlock, end of clues', () => {
  // Two players: 3 red clues each; greenTokens 4 -> all four start locked
  // (center + four stack tokens... clamped), so the 7th clue needs the unlock.
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0, settings: { greenTokens: 4 } });
  readyAll(s, ['p1', 'p2']);
  assert.equal(s.greensAvailable, 0, 'greenTokens clamped to the locked count');

  // Six red clues: p1 and p2 alternate, each using the other's stand + an extra.
  let extra = 2;
  for (let i = 0; i < 6; i++) {
    const giver = i % 2 === 0 ? 'p1' : 'p2';
    const other = giver === 'p1' ? 'p2' : 'p1';
    const target = extra;
    extra = extra === 5 ? 2 : extra + 1;
    proposeAndVote(s, giver, [s.stand.get(other), target]);
    if (s.view('p1').phase === 'mark') submitAll(s);
    assert.equal(s.view('p1').phase, 'clue', `round ${i + 2} ready`);
  }
  assert.equal(s.redsLeft(), 0, 'all red allowances spent');
  assert.equal(s.greensAvailable, 3, 'center unlock granted three greens');
  assert.equal(s.greensLocked, 1, 'only the center token was unlocked; stacks keep theirs');
  assert.equal(s.centerUnlocked, true);

  // Three green clues exhaust the box -> the game ends into the final phase.
  extra = 2;
  for (let i = 0; i < 3; i++) {
    const giver = i % 2 === 0 ? 'p1' : 'p2';
    const other = giver === 'p1' ? 'p2' : 'p1';
    proposeAndVote(s, giver, [s.stand.get(other), extra]);
    if (s.view('p1').phase === 'mark') submitAll(s);
  }
  const v = s.view('p1');
  assert.equal(v.phase, 'final', 'out of tokens -- time to spell');
  assert.equal(v.tokens.greens, 0);
  assert.ok(v.clue === undefined || v.clue === null);
});

test('token gating: a player out of reds cannot propose when no greens are available', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { greenTokens: 4 } });
  readyAll(s, ['p1', 'p2', 'p3']);
  // 3 players: two red clues each; greens all locked -> available 0.
  assert.equal(s.greensAvailable, 0);
  // p1 spends both reds.
  for (let i = 0; i < 2; i++) {
    proposeAndVote(s, 'p1', [s.stand.get('p2'), 3]);
    if (s.view('p1').phase === 'mark') submitAll(s);
  }
  assert.equal(s.redAllowance('p1'), 0);
  assert.equal(s.redsLeft(), 4, 'p2 and p3 keep their allowances');
  // p1 proposes again -> needs a green, none available.
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: s.stand.get('p2') }, { s: 3 }] }), false, 'no tokens for p1');
  // p2 still has a red allowance and may propose.
  assert.equal(s.action(P('p2'), { action: 'propose', sources: [{ s: s.stand.get('p1') }, { s: 3 }] }), true);
});

test('skip round: unanimous skip spends no tokens and moves the round counter', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  assert.equal(s.action(P('p1'), { action: 'vote', choice: 'skip' }), true);
  assert.equal(s.view('p1').phase, 'clue', 'waiting for p2');
  assert.equal(s.action(P('p2'), { action: 'vote', choice: 'skip' }), true);
  const v = s.view('p1');
  assert.equal(v.phase, 'clue');
  assert.equal(v.round, 2, 'round passed');
  assert.equal(v.tokens.reds, 6, 'no token spent');
  assert.equal(v.history.length, 0, 'no clue recorded');
});

test('bonus stage: finishing the row draws a stand letter; correct guess earns a bonus', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0, settings: { wordLength: 3 } });
  readyAll(s, ['p1', 'p2', 'p3']);
  // March p1 through their 3-letter word while nobody else moves.
  for (let i = 0; i < 3; i++) {
    proposeAndVote(s, 'p2', [s.stand.get('p1'), 3]);
    assert.equal(s.action(P('p1'), { action: 'mark', guess: s.row.get('p1')[i], moveOn: true }), true);
    submitAll(s); // p2/p3 not involved; any other involved players stay
  }
  assert.equal(s.done.has('p1'), true, 'p1 finished their word');
  const bonusLetter = s.stands[s.stand.get('p1')].letter;
  assert.ok(bonusLetter, 'p1 drew a letter to their bonus stand');
  assert.equal(s.view('p1').me.done, true);

  // p2 uses p1's bonus-stand letter in a clue -> p1 must guess it publicly.
  proposeAndVote(s, 'p2', [s.stand.get('p1'), 4]);
  const v = s.view('p1');
  assert.equal(v.phase, 'mark');
  assert.equal(v.myBonusAsked, true, 'p1 must answer');
  assert.equal(v.myInvolved, false, 'not a row letter anymore');
  // Wrong guess: discarded, a new letter drawn, no bonus earned.
  assert.equal(s.action(P('p1'), { action: 'bonusGuess', guess: 'Q' }), true);
  assert.equal(s.bonus.length, 0, 'wrong guess earns nothing');
  assert.notEqual(s.stands[s.stand.get('p1')].letter, bonusLetter, 'a fresh letter was drawn');

  // Correct guess this time: the letter joins the team pool.
  const letter2 = s.stands[s.stand.get('p1')].letter;
  proposeAndVote(s, 'p2', [s.stand.get('p1'), 4]);
  assert.equal(s.action(P('p1'), { action: 'bonusGuess', guess: letter2 }), true);
  assert.deepEqual(s.bonus, [letter2], 'bonus letter earned');
  // A pass keeps the letter and draws nothing.
  const letter3 = s.stands[s.stand.get('p1')].letter;
  proposeAndVote(s, 'p2', [s.stand.get('p1'), 4]);
  assert.equal(s.action(P('p1'), { action: 'bonusGuess', guess: 'PASS' }), true);
  assert.equal(s.stands[s.stand.get('p1')].letter, letter3, 'pass keeps the letter');
});

test('final phase: blind arrangement, scoring, band, winners', () => {
  const game = makeSession([P('p1'), P('p2')], { rng: () => 0, settings: { wordLength: 3, greenTokens: 4 } });
  const { s } = game;
  readyAll(s, ['p1', 'p2']);
  // Drain the tokens: 6 red + 3 unlocked greens.
  let extra = 2;
  for (let i = 0; i < 9; i++) {
    const giver = i % 2 === 0 ? 'p1' : 'p2';
    const other = giver === 'p1' ? 'p2' : 'p1';
    proposeAndVote(s, giver, [s.stand.get(other), extra]);
    extra = extra === 5 ? 2 : extra + 1;
    if (s.view('p1').phase === 'mark') submitAll(s);
  }
  assert.equal(s.view('p1').phase, 'final');
  assert.equal(s.greensAvailable, 0);
  assert.deepEqual(s.view('p1').turn, ['p1', 'p2'], 'everyone still owes their final word');

  const word1 = s.word.get('p1');
  const word2 = s.word.get('p2');
  // p1 spells their word correctly: the cards in word order, beliefs = real
  // letters. Cards are identified by row position -- find each letter's card.
  const row1 = s.row.get('p1');
  const slots1 = [...word1].map((letter) => ({ card: row1.indexOf(letter), letter }));
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: slots1, extras: [] }), true);
  assert.equal(s.view('p1').phase, 'final', 'waiting for p2');
  assert.deepEqual(s.view('p1').turn, ['p2'], 'only p2 is still spelling');
  // p2 believes every letter is wrong -> their arrangement spells nonsense.
  const slots2 = [...word2].map((_, card) => ({ card, letter: 'Q' }));
  assert.equal(s.action(P('p2'), { action: 'finalWord', slots: slots2, extras: [] }), true);

  const r = s.view('p1').result;
  assert.equal(s.view('p1').phase, 'over');
  const mine = r.attempts.find((a) => a.id === 'p1');
  const theirs = r.attempts.find((a) => a.id === 'p2');
  assert.equal(mine.correct, true, 'the real word is in the dictionary');
  assert.equal(mine.intended, word1);
  assert.equal(mine.actual, word1);
  assert.equal(mine.score, 3 * 3 + 0 + 0, '3x length, no extras, no greens left');
  assert.equal(theirs.correct, false, 'wrong beliefs spell the wrong word');
  assert.equal(theirs.score, 0, 'no letter matched the Q beliefs');
  assert.equal(r.total, mine.score + theirs.score);
  assert.deepEqual(r.winners, [], 'not everyone spelled a word');
  assert.equal(r.rows.find((x) => x.id === 'p1').letters, s.row.get('p1'), 'rows revealed');
  assert.ok(r.band.length > 0, 'a rating band is shown');
  assert.equal(game.ended(), true, 'the session ended itself');
});

test('final phase: extras and the wildcard extend the word; shared cards are exclusive', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0, settings: { wordLength: 3 } });
  readyAll(s, ['p1', 'p2']);
  // Force the game to the final phase with the end-early vote.
  assert.equal(s.action(P('p1'), { action: 'endGame' }), true);
  assert.equal(s.view('p1').phase, 'clue', 'one vote of two is not enough');
  assert.equal(s.action(P('p2'), { action: 'endGame' }), true);
  assert.equal(s.view('p1').phase, 'final');

  // Seed the bonus pool and give p1 a word using it as an extra. Cards are
  // addressed by row position -- find each letter's card in the shuffled row.
  s.bonus.push('S');
  const word1 = s.word.get('p1');
  const row1 = s.row.get('p1');
  const slots1 = [...word1].map((letter) => ({ card: row1.indexOf(letter), letter }));
  // Card beliefs correct -> actual === intended === word + S.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: slots1, extras: [{ b: 0 }] }), true);
  // p2 tries to reserve the same bonus letter -> bounced.
  const word2 = s.word.get('p2');
  const row2 = s.row.get('p2');
  const slots2 = [...word2].map((letter) => ({ card: row2.indexOf(letter), letter }));
  assert.equal(s.action(P('p2'), { action: 'finalWord', slots: slots2, extras: [{ b: 0 }] }), false, 'bonus letter taken');
  assert.equal(s.view('p2').myAttempt, false, 'p2 still needs to submit');
  // p2 uses the wildcard as their extra instead -- the one wildcard card.
  assert.equal(s.action(P('p2'), { action: 'finalWord', slots: slots2, extras: [{ w: 'S' }] }), true);
  const r = s.view('p1').result;
  const mine = r.attempts.find((a) => a.id === 'p1');
  const theirs = r.attempts.find((a) => a.id === 'p2');
  assert.equal(mine.correct, dictionarySet().has(word1 + 'S'), 'dictionary decides; structure matched beliefs');
  assert.equal(mine.intended, word1 + 'S');
  assert.equal(mine.actual, word1 + 'S');
  assert.equal(theirs.actual, word2 + 'S');
  assert.equal(theirs.intended, word2 + 'S');
  assert.equal(theirs.correct, dictionarySet().has(word2 + 'S'), 'wildcard letter counts as placed');
});

test('final phase: structural rules -- every card once, beliefs required, double wildcard', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0, settings: { wordLength: 3 } });
  readyAll(s, ['p1', 'p2']);
  s.bonus.push('S', 'T');
  assert.equal(s.action(P('p1'), { action: 'endGame' }), true);
  assert.equal(s.action(P('p2'), { action: 'endGame' }), true);

  const word1 = s.word.get('p1');
  // Missing a card.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: [...word1].slice(0, 2).map((letter, card) => ({ card, letter })), extras: [] }), false, 'must place all cards');
  // Duplicate card.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: [
    { card: 0, letter: word1[0] }, { card: 0, letter: word1[1] }, { card: 1, letter: word1[2] },
  ], extras: [] }), false, 'each card once');
  // Bare card without a belief letter.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: [
    { card: 0 }, { card: 1, letter: word1[1] }, { card: 2, letter: word1[2] },
  ], extras: [] }), false, 'belief letter required');
  // Two wildcards.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: [
    { card: 0, letter: word1[0], cover: { w: 'A' } }, { card: 1, letter: word1[1], cover: { w: 'B' } },
    { card: 2, letter: word1[2] },
  ], extras: [] }), false, 'one wildcard only');
  // Bonus letter used twice in one word.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: [
    { card: 0, letter: word1[0], cover: { b: 0 } }, { card: 1, letter: word1[1] }, { card: 2, letter: word1[2] },
  ], extras: [{ b: 0 }] }), false, 'bonus letter spent twice');
  // Covers replace the card: actual letters come from the cover.
  assert.equal(s.action(P('p1'), { action: 'finalWord', slots: [
    { card: 0, letter: word1[0], cover: { b: 0 } }, { card: 1, letter: word1[1] }, { card: 2, letter: word1[2] },
  ], extras: [] }), true);
  const attempt = s.attempts.get('p1');
  assert.deepEqual(attempt.slots[0].cover, { b: 0 });
});

test('leavers: ghost stands, proposal cleanup, rejoin restores everything', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  // p2 proposes, p1 and p3 vote; p2 leaves before the vote completes.
  assert.equal(s.action(P('p2'), { action: 'propose', sources: [{ s: s.stand.get('p1') }, { s: 3 }] }), true);
  const proposalId = s.view('p2').proposals[0].id;
  assert.equal(s.action(P('p1'), { action: 'vote', choice: proposalId }), true);
  s.playerLeft('p2');
  let v = s.view('p1');
  assert.equal(v.players.some((p) => p.id === 'p2'), false, 'p2 is out of the seat');
  assert.equal(v.stands[s.stand.get('p2')].kind, 'ghost', 'their stand went ghost');
  assert.ok(v.stands[s.stand.get('p2')].letter, 'ghost stand keeps its letter for one more clue');
  assert.deepEqual(v.votes, {}, 'votes on the dead proposal died');
  assert.equal(v.phase, 'clue', 'the vote no longer completes');

  // The ghost stand can still be used in a clue; afterwards it goes dark.
  // p3's stand is clued too, so the round has a mark phase.
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: s.stand.get('p3') }, { s: s.stand.get('p2') }] }), true, 'ghost letter usable');
  const pid = s.view('p1').proposals[0].id;
  assert.equal(s.action(P('p1'), { action: 'vote', choice: pid }), true);
  assert.equal(s.action(P('p3'), { action: 'vote', choice: pid }), true);
  assert.equal(s.view('p1').phase, 'mark');
  submitAll(s);
  assert.equal(s.stands[s.stand.get('p2')].letter, null, 'ghost letter discarded after use');
  assert.equal(s.view('p1').stands[s.stand.get('p2')].letter, null);

  // p2 rejoins: seat, stand and sheet restored -- letter hidden again.
  s.playerJoined(P('p2'));
  v = s.view('p2');
  assert.equal(v.stands[s.stand.get('p2')].kind, 'player', 'stand is theirs again');
  assert.equal(v.stands[s.stand.get('p2')].letter, null, 'own letter hidden again');
  assert.equal(v.me.rowLen, 5, 'row remembered');
  assert.equal(v.players.some((p) => p.id === 'p2'), true);
});

test('end-early vote is unanimous and skips straight to spelling', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  assert.equal(s.action(P('p1'), { action: 'endGame' }), true);
  assert.equal(s.view('p1').phase, 'clue', 'one vote of two is not enough');
  assert.equal(s.action(P('p2'), { action: 'endGame' }), true);
  assert.equal(s.view('p1').phase, 'final', 'unanimous -- spell!');
});

test('everyone finished the row -> straight to the final reveal', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0, settings: { wordLength: 3 } });
  readyAll(s, ['p1', 'p2']);
  // Six rounds: the giver clues the other player's stand, who always moves on.
  for (let i = 0; i < 6; i++) {
    const giver = i % 2 === 0 ? 'p1' : 'p2';
    const other = giver === 'p1' ? 'p2' : 'p1';
    proposeAndVote(s, giver, [s.stand.get(other), 2]);
    assert.equal(s.action(P(other), { action: 'mark', guess: 'A', moveOn: true }), true);
  }
  const v = s.view('p1');
  assert.equal(v.phase, 'final', 'everyone is through their word');
  assert.ok(v.players.every((p) => p.done), 'both players are done');
});

test('turn indicator: everyone who still owes an action, at once', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  assert.deepEqual(s.view('p1').turn, ['p1', 'p2', 'p3'], 'the clue round is everyone\'s turn');
  assert.equal(s.action(P('p1'), { action: 'vote', choice: 'skip' }), true);
  assert.deepEqual(s.view('p1').turn, ['p2', 'p3'], 'voting passes the turn on');
  // One clue using both other stands puts p2 and p3 on turn together.
  proposeAndVote(s, 'p1', [s.stand.get('p2'), s.stand.get('p3')]);
  assert.deepEqual(s.view('p1').turn, ['p2', 'p3'], 'both marked players are on turn');
  assert.equal(s.action(P('p2'), { action: 'mark', guess: 'A', moveOn: false }), true);
  assert.deepEqual(s.view('p1').turn, ['p3'], 'p3 is still on turn');
  assert.equal(s.action(P('p3'), { action: 'mark', guess: 'B', moveOn: false }), true);
  assert.deepEqual(s.view('p1').turn, ['p1', 'p2', 'p3'], 'a fresh clue round is everyone\'s turn');
});

test('recordGuess: the ??? column sets the recorded guess for a card', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  assert.equal(s.action(P('p1'), { action: 'recordGuess', position: 1, letter: 'B' }), true);
  assert.equal(s.sheet.get('p1')[1].guess, 'B');
  assert.equal(s.view('p1').me.positions[1].guess, 'B', 'the view carries the guess');
  assert.equal(s.action(P('p1'), { action: 'recordGuess', position: 1, letter: '' }), true, 'clearing');
  assert.equal(s.sheet.get('p1')[1].guess, null);
  assert.equal(s.action(P('p1'), { action: 'recordGuess', position: 9, letter: 'A' }), false, 'no such position');
  assert.equal(s.action(P('p1'), { action: 'recordGuess', position: 0, letter: '1' }), false, 'not a letter');
  assert.equal(s.action(P('spectator-1'), { action: 'recordGuess', position: 0, letter: 'A' }), false);
  // noteGuess is gone — the ??? column is the only editor of the guess.
  assert.equal(s.action(P('p1'), { action: 'noteGuess', position: 0, letter: 'A' }), false);
});

// ---------- over the wire (loopback harness) ----------

test('letterjam: a full game through the host harness', async () => {
  const room = await makeRoom();
  const players = [];
  for (const name of ['Ana', 'Ben']) players.push(await join(room, name));
  for (const p of players) send(p, { t: 'voteGame', gameId: 'letterjam' });
  await waitFor(players[0].messages, (m) => m.t === 'gameStart');
  await waitForView(players[0], (v) => v.phase === 'settings');

  for (const p of players) send(p, { t: 'gameAction', action: 'ready' });
  await waitForView(players[0], (v) => v.phase === 'clue');

  // Every player got a personalized view: own stand letter hidden.
  for (const p of players) {
    const v = lastView(p.messages);
    assert.equal(v.game, 'letterjam');
    const myId = choice(p);
    const myStand = v.players.find((x) => x.id === myId).stand;
    assert.equal(v.stands[myStand].letter, null, 'own letter hidden');
    assert.equal(v.stands.filter((st) => st.kind === 'nonplayer').length, 4);
  }

  // Play one full round over the wire: Ana proposes, both vote, Ben marks.
  const ana = players[0];
  const ben = players[1];
  const anaId = choice(ana);
  const benId = choice(ben);
  const v = lastView(ana.messages);
  const benStand = v.players.find((x) => x.id === benId).stand;
  const extraStand = v.stands.findIndex((st) => st.kind === 'nonplayer');
  send(ana, { t: 'gameAction', action: 'propose', sources: [{ s: benStand }, { s: extraStand }] });
  await waitForView(ana, (vv) => vv.proposals?.length === 1);
  const proposalId = lastView(ana.messages).proposals[0].id;
  for (const p of players) send(p, { t: 'gameAction', action: 'vote', choice: proposalId });
  await waitForView(ana, (vv) => vv.phase === 'mark');
  send(ben, { t: 'gameAction', action: 'mark', guess: 'A', moveOn: false });
  await waitForView(ana, (vv) => vv.phase === 'clue' && vv.round === 2);

  await shutdown();
});

// ---------- resolveVotes() regression: the two formerly-crashing paths ----------
// resolveVotes() used to call this.nextRound(), a method that does not exist
// (the class defines endRound()). Both paths are unreachable via the normal
// flow today, but must degrade gracefully instead of throwing.

test('resolveVotes: votes on a vanished proposal skip the round instead of crashing', () => {
  const { s } = makeSession([P('p1'), P('p2'), P('p3')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2', 'p3']);
  assert.equal(s.phase, 'clue');
  assert.equal(s.round, 1);
  // Contrive the stale-proposal branch: unanimous votes reference a proposal
  // id that no longer exists (the author left / replaced it between casting
  // and resolution).
  s.votes.set('p1', 99);
  s.votes.set('p2', 99);
  s.votes.set('p3', 99);
  assert.doesNotThrow(() => s.resolveVotes(), 'resolveVotes must not throw');
  assert.equal(s.phase, 'clue', 'back to the clue phase');
  assert.equal(s.round, 2, 'the round advanced (same outcome as a skip vote)');
  assert.deepEqual([...s.votes.values()], [], 'votes were consumed');
});

test('resolveVotes: token economy drained mid-round goes to the final reveal', () => {
  const { s } = makeSession([P('p1'), P('p2')], { rng: () => 0 });
  readyAll(s, ['p1', 'p2']);
  assert.equal(s.phase, 'clue');
  // A live proposal with unanimous votes...
  assert.equal(s.action(P('p1'), { action: 'propose', sources: [{ s: s.stand.get('p2') }, { s: 2 }] }), true);
  const proposalId = s.view('p1').proposals.find((p) => p.mine).id;
  for (const id of ['p1', 'p2']) {
    assert.equal(s.action(P(id), { action: 'vote', choice: proposalId }), true);
  }
  // ...then the tokens vanish between propose and resolve: every player's
  // red allowance is spent, no green is available, and the center greens are
  // already unlocked (nothing left to grant).
  for (const id of s.order) s.given.set(id, 99);
  s.greensAvailable = 0;
  s.centerUnlocked = true;
  assert.doesNotThrow(() => s.resolveVotes(), 'resolveVotes must not throw');
  assert.equal(s.phase, 'final', 'the clue tokens are gone — time to spell');
});
