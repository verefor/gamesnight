// Impostor client UI. Renders the per-player view sent by the server — each
// player sees only their own word, and with "impostor knows: no" the
// impostor's view is indistinguishable from a crew view. The board shows the
// role card, the clue submission, the clue reveal, the discussion/vote and
// the caught-impostor's last-chance guess.
import { el, pipsRow, selectControl, settingsScreen, filterWordInput, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

export class ImpostorUi extends TableUi {
  clueDraft = ''; // preserves in-progress typing across view re-renders
  _clueHadFocus = false;

  // Any player action re-broadcasts everyone's view and re-renders the board —
  // capture whether a text input had focus BEFORE the wipe so it can be
  // restored (with its draft) on the fresh input.
  render(state) {
    const ae = document.activeElement;
    this._clueHadFocus = !!(ae && ae.classList && ae.classList.contains('im-clue-input'));
    if (this.state && state.phase !== this.state.phase) this.clueDraft = ''; // no stale drafts across phases
    super.render(state);
  }

  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'turns': return this.buildTurns(state);
      case 'guess': return this.buildGuess(state);
      case 'over': return this.buildOver(state);
      default: return state.phase === 'clues' ? this.buildClues(state) : this.buildPlay(state); // discussion + vote merged
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Round timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 5, label: '5 minutes' },
        { v: 8, label: '8 minutes' }, { v: 10, label: '10 minutes' },
      ], s.roundMinutes, send('roundMinutes')) },
      { label: 'Clue timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 30, label: '30 seconds each' },
        { v: 45, label: '45 seconds each' }, { v: 60, label: '60 seconds each' },
        { v: 90, label: '90 seconds each' },
      ], s.clueSeconds, send('clueSeconds')) },
      { label: 'Clue reveal', control: selectControl([
        { v: 'all', label: 'All at once — submit secretly' },
        { v: 'one', label: 'One at a time — take turns' },
      ], s.revealMode, send('revealMode')) },
      { label: 'Difficulty', control: selectControl([
        { v: 'easy', label: 'Easy — word pairs' },
        { v: 'medium', label: 'Medium — same category' },
        { v: 'hard', label: 'Hard — anything goes' },
      ], s.difficulty || 'easy', send('difficulty')) },
      { label: 'Impostor knows?', control: selectControl([
        { v: 'yes', label: 'Yes — they must bluff' }, { v: 'no', label: 'No — nobody knows' },
      ], s.impostorKnows ? 'yes' : 'no', (v) => send('impostorKnows')(v === 'yes')) },
    ];
    return settingsScreen({
      title: '🕵️ Impostor — table settings',
      subtitle: 'Everyone gets a secret word — the impostor gets a different one. Give one-word clues, then discuss and vote.',
      rows,
      ready: {
        ids: Object.keys(state.ready || {}),
        players: state.players,
        amReady: !!state.ready[this.api.me],
        onToggle: () => this.api.send('ready'),
        lookups: this.lookups(),
      },
    });
  }

  // ---------- clue phase ----------

  buildClues(state) {
    const box = el('div', 'tbl table impostor');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🕵️ Impostor'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'Spectating — you join the next round.'));
      return box;
    }
    const submitted = state.submitted || [];
    const mine = submitted.includes(this.api.me);
    if (mine) {
      box.appendChild(el('p', 'tbl-note', 'Clue in — waiting for the others…'));
    } else {
      box.appendChild(this.wordInput('Your one-word clue…', (word) => this.api.send('clue', { clue: word })));
    }
    const wrap = el('div', 'im-submitted');
    wrap.appendChild(pipsRow(submitted, this.lookups()));
    const total = (state.players || []).length;
    wrap.appendChild(el('span', 'tbl-ready-status', `${submitted.length}/${total} clues in`));
    box.appendChild(wrap);
    return box;
  }

  // One shared text-input row for the clue and the final guess. Keeps the
  // user's draft (and focus) across re-renders triggered by other players'
  // actions — otherwise their half-typed word would be wiped mid-typing.
  wordInput(placeholder, onSend) {
    const row = el('div', 'im-input');
    const input = el('input', 'im-clue-input');
    input.type = 'text';
    input.maxLength = 24;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.value = this.clueDraft;
    const submit = () => {
      const word = filterWordInput(input.value, 24);
      if (word.length < 2) return;
      this.clueDraft = '';
      onSend(word);
      input.value = '';
      input.disabled = true;
      btn.disabled = true;
    };
    input.addEventListener('input', () => {
      input.value = filterWordInput(input.value, 24);
      this.clueDraft = input.value;
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    const btn = el('button', 'tbl-ready-btn off', 'Submit');
    btn.type = 'button';
    btn.addEventListener('click', submit);
    row.append(input, btn);
    if (this._clueHadFocus) {
      queueMicrotask(() => {
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end); // caret back where the user left off
      });
    }
    return row;
  }

  // ---------- role card ----------

  roleCard(state) {
    if (state.role === 'spectator') {
      const card = el('div', 'im-card');
      card.appendChild(el('div', 'im-card-role', 'Spectator'));
      card.appendChild(el('p', 'im-card-sub', 'You joined mid-round — next game you get a word.'));
      return card;
    }
    if (state.role === 'impostor') {
      const card = el('div', 'im-card spy');
      card.appendChild(el('div', 'im-card-role', 'YOU ARE THE IMPOSTOR'));
      card.appendChild(el('div', 'im-card-kicker', 'Your word is'));
      if (state.category) card.appendChild(el('div', 'im-card-cat', 'Category: ' + state.category));
      card.appendChild(el('div', 'im-card-word', state.word));
      card.appendChild(el('p', 'im-card-sub',
        'Your word is different from everyone else\'s. Give a clue vague enough to pass — and bluff hard when the clues come out.'));
      return card;
    }
    const card = el('div', 'im-card crew');
    card.appendChild(el('div', 'im-card-kicker', 'Your word is'));
    if (state.category) card.appendChild(el('div', 'im-card-cat', 'Category: ' + state.category));
    card.appendChild(el('div', 'im-card-word', state.word));
    card.appendChild(el('p', 'im-card-sub',
      'Give ONE word clue for it — say something true of your word. One of the clues comes from an impostor with a different word.'));
    return card;
  }

  // ---------- shared clue list ----------

  // opts.clickable: rows become vote buttons (vote phase) — click a clue to
  // vote for whoever gave it. Your own row and leavers' rows are inert: they
  // sit on their own line above the votable ones, with a not-allowed cursor.
  // Clueless seated players (timer skip) get a muted votable row — no clue
  // must not mean immune.
  clueList(state, opts = {}) {
    const lookups = this.lookups();
    const seated = new Set((state.players || []).map((p) => p.id));
    const votable = (id) => !!opts.clickable && id !== this.api.me && seated.has(id);
    const mkRow = (id, name, word, clickable, selected) => {
      const cls = clickable ? ' votable' : opts.clickable ? ' inert' : ''; // not-allowed only on the vote screen
      const item = el(clickable ? 'button' : 'div', 'im-clue' + cls + (selected ? ' selected' : ''));
      if (clickable) item.type = 'button';
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(id) || '#5b6474';
      dot.title = name || 'Player';
      item.append(dot, el('span', 'im-clue-name', name || '?'), el('span', 'im-clue-word', word));
      if (clickable) item.addEventListener('click', () => this.api.send('vote', { suspect: id }));
      return item;
    };

    if (!opts.clickable) {
      const grid = el('div', 'im-clues');
      for (const c of state.clues || []) grid.appendChild(mkRow(c.id, c.name, c.clue, false, false));
      return grid;
    }

    const wrap = el('div', 'im-clue-groups');
    const inert = el('div', 'im-clues');
    for (const c of state.clues || []) {
      if (!votable(c.id)) inert.appendChild(mkRow(c.id, c.name, c.clue, false, false));
    }
    if (inert.children.length) wrap.appendChild(inert); // your clue + leavers' clues, can't vote here
    const grid = el('div', 'im-clues');
    for (const c of state.clues || []) {
      if (votable(c.id)) grid.appendChild(mkRow(c.id, c.name, c.clue, true, opts.myVote === c.id));
    }
    for (const p of state.players || []) {
      if ((state.clues || []).some((c) => c.id === p.id)) continue;
      grid.appendChild(mkRow(p.id, p.name, '— no clue —', votable(p.id), opts.myVote === p.id));
    }
    wrap.appendChild(grid);
    return wrap;
  }

  // ---------- clue turns ('one' mode: submit + see it live, in turn order) ----------

  buildTurns(state) {
    const box = el('div', 'tbl table impostor');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', 'The clues — one at a time'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'Spectating — you join the next round.'));
      return box;
    }

    box.appendChild(this.clueList(state));
    const given = (state.clues || []).length;
    const total = (state.players || []).length;
    box.appendChild(el('p', 'tbl-note', `${given}/${total} clues given`));

    if (state.isMyTurn) {
      const note = el('p', 'tbl-note turn-note', 'Your turn — give your clue. Everyone hears it before the next player, so make it count.');
      box.appendChild(note);
      box.appendChild(this.wordInput('Your one-word clue…', (word) => this.api.send('clue', { clue: word })));
    } else if (state.turn) {
      box.appendChild(el('p', 'tbl-note', `${this.api.nameOf(state.turn) || 'Someone'} is thinking of a clue…`));
      box.appendChild(el('div', 'sf-waiting', '⏳'));
    }
    return box;
  }

  // ---------- discussion + vote (one board: clues become clickable on the vote) ----------

  buildPlay(state) {
    const voting = state.phase === 'vote';
    const box = el('div', 'tbl table impostor');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', voting ? 'Vote — who is the impostor?' : 'The clues'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state)); // your word stays visible while voting

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', voting ? 'A vote is running — spectators watch.' : 'A round is running — spectators watch.'));
      return box;
    }

    box.appendChild(this.clueList(state, { clickable: voting, myVote: state.myVote }));

    if (voting) {
      box.appendChild(el('p', 'tbl-note', state.myVote
        ? 'Vote in — click another clue to change it.'
        : 'Click the clue of whoever you think the impostor is. Most votes wins; a tie lets the impostor escape.'));
      const wrap = el('div', 'sf-voted');
      wrap.appendChild(pipsRow(state.voted || [], this.lookups()));
      const count = (state.players || []).length;
      wrap.appendChild(el('span', 'tbl-ready-status', `${(state.voted || []).length}/${count} voted`));
      box.appendChild(wrap);
    } else {
      const called = state.called || [];
      const needed = Math.floor((state.players || []).length / 2) + 1;
      const iCalled = called.includes(this.api.me);
      const actions = el('div', 'tbl-actions');
      const accuse = el('button', 'tbl-act-alt', iCalled ? '✓ Vote called — click to back out' : '🔔 Call the vote');
      accuse.type = 'button';
      accuse.addEventListener('click', () => this.api.send('accuse'));
      actions.appendChild(accuse);
      actions.appendChild(pipsRow(called, this.lookups()));
      actions.appendChild(el('span', 'tbl-ready-status', `${called.length}/${needed} called for the vote`));
      box.appendChild(actions);
      box.appendChild(el('p', 'im-hint',
        'Discuss in the chat: whose clue doesn\'t fit the group? When half the table calls the vote, the impostor vote starts.'));
    }
    return box;
  }

  // ---------- guess phase ----------

  buildGuess(state) {
    const box = el('div', 'tbl table impostor');
    const caughtMe = state.accused === this.api.me;
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', caughtMe ? 'Caught! One guess…' : 'The impostor has been caught!'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state)); // your word stays visible while guessing

    box.appendChild(this.clueList(state));
    if (caughtMe) {
      box.appendChild(el('p', 'tbl-note', 'Name the crew\'s word and steal the win — or give up.'));
      box.appendChild(this.wordInput('The crew\'s word…', (word) => this.api.send('guess', { word })));
      const actions = el('div', 'tbl-actions');
      const give = el('button', 'tbl-act-alt', 'Give up');
      give.type = 'button';
      give.addEventListener('click', () => this.api.send('giveUp'));
      actions.appendChild(give);
      box.appendChild(actions);
    } else {
      box.appendChild(el('p', 'tbl-note',
        `${this.api.nameOf(state.accused) || 'The impostor'} gets one guess at the crew's word — a correct guess steals the win.`));
      box.appendChild(el('div', 'sf-waiting', '⏳'));
    }
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const r = state.result || {};
    celebrate(r.winners, this.api.me, 'impostor');
    const box = el('div', 'tbl over impostor');
    const youWon = (r.winners || []).includes(this.api.me);
    const title = el('h2', 'tbl-title ' + (youWon ? 'win' : 'lose'));
    title.textContent = r.impostorWon
      ? (r.impostorCaught ? '💀 Caught — but the impostor guessed it!' : '💀 The impostor got away')
      : '🎉 The impostor was caught!';
    box.appendChild(title);

    if (r.impostorCaught) {
      const line = el('p', 'tbl-sub');
      line.textContent = r.impostorWon
        ? `The impostor nailed it — the crew's word was indeed ${r.crewWord}.`
        : r.guess
          ? `The impostor guessed “${r.guess}” — wrong. The crew's word was ${r.crewWord}.`
          : `The impostor gave up. The crew's word was ${r.crewWord}.`;
      box.appendChild(line);
    } else {
      box.appendChild(el('p', 'tbl-sub', 'The vote (or the clock) never found the impostor.'));
    }

    const lookups = this.lookups();
    const words = el('div', 'im-words');
    const crew = el('div', 'im-word-box');
    crew.appendChild(el('div', 'sf-kicker', 'Crew word'));
    crew.appendChild(el('div', 'im-word', r.crewWord));
    words.appendChild(crew);
    const imp = el('div', 'im-word-box spy');
    imp.appendChild(el('div', 'sf-kicker', 'Impostor word'));
    imp.appendChild(el('div', 'im-word', r.impostorWord));
    words.appendChild(imp);
    box.appendChild(words);
    if (r.category) box.appendChild(el('p', 'im-cat', `Category: ${r.category}`));

    const clueWrap = el('div', 'im-reveal');
    clueWrap.appendChild(el('div', 'sf-kicker', 'The clues:'));
    for (const c of r.clues || []) {
      const row = el('div', 'im-reveal-row');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(c.id) || '#5b6474';
      dot.title = c.name || 'Player';
      row.append(dot, el('span', 'im-clue-name', c.name || '?'), el('span', 'im-clue-word', c.clue));
      clueWrap.appendChild(row);
    }
    box.appendChild(clueWrap);

    const spyRow = el('div', 'sf-reveal-row');
    spyRow.appendChild(el('span', 'sf-kicker', 'The impostor:'));
    spyRow.appendChild(pipsRow([r.impostor].filter(Boolean), lookups));
    spyRow.appendChild(el('span', 'sf-reveal-name', lookups.nameOf(r.impostor) || '?'));
    box.appendChild(spyRow);

    const winRow = el('div', 'sf-reveal-row');
    winRow.appendChild(el('span', 'sf-kicker', r.impostorWon ? 'Winner (impostor):' : 'Winners (crew):'));
    winRow.appendChild(pipsRow(r.winners || [], lookups));
    box.appendChild(winRow);

    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
