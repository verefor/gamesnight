// Impostor - questions client UI. Same deal as Impostor - clues (everyone a
// word, the impostor a different one) but instead of clues the table takes
// turns asking each other questions. With "typed Q&A" on, the question and
// the answer are written on the board for everyone; with it off the board
// only tracks whose turn it is and who is on the spot — the table talks over
// their own voice chat. Anyone can call the vote at any time.
import { el, pipsRow, selectControl, settingsScreen, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

// Free-text filter for questions & answers (sentences, punctuation allowed —
// unlike the one-word clue/guess fields). Strips control characters.
const filterSentence = (value, max = 140) => value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, max);

export class ImpostorQUi extends TableUi {
  qDraft = ''; // in-progress question, survives other players' re-renders
  aDraft = ''; // in-progress answer
  _draftKind = null; // which input ('q' | 'a') had focus before the wipe
  _target = null; // picked question target (this player's turn)

  // Any player action re-broadcasts everyone's view and re-renders the board —
  // capture whether a text input had focus BEFORE the wipe so it can be
  // restored (with its draft) on the fresh input.
  render(state) {
    const ae = document.activeElement;
    if (ae && ae.classList && ae.classList.contains('imq-input')) this._draftKind = ae.dataset.kind || 'q';
    if (this.state && state.phase !== this.state.phase) {
      this.qDraft = '';
      this.aDraft = '';
      this._target = null;
    }
    super.render(state);
  }

  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'questions': return this.buildQuestions(state);
      case 'vote': return this.buildVote(state);
      case 'guess': return this.buildGuess(state);
      case 'over': return this.buildOver(state);
      default: return this.buildQuestions(state);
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
        { v: 12, label: '12 minutes' },
      ], s.roundMinutes, send('roundMinutes')) },
      { label: 'Question timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 30, label: '30 seconds each' },
        { v: 45, label: '45 seconds each' }, { v: 60, label: '60 seconds each' },
        { v: 90, label: '90 seconds each' },
      ], s.questionSeconds, send('questionSeconds')) },
      { label: 'Typed Q&A', control: selectControl([
        { v: 'yes', label: 'Typed — on the game board' },
        { v: 'no', label: 'Untyped — talk over voice chat' },
      ], s.typedQa ? 'yes' : 'no', (v) => send('typedQa')(v === 'yes')) },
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
      title: '🕵️ Impostor - questions — table settings',
      subtitle: 'Everyone gets a secret word — the impostor gets a different one. Take turns asking questions, then discuss and vote.',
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

  // ---------- questions phase ----------

  buildQuestions(state) {
    const box = el('div', 'tbl table impostor');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', 'The questions — one at a time'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'Spectating — you join the next round.'));
      return box;
    }

    box.appendChild(this.qaList(state));

    const typed = state.settings && state.settings.typedQa;
    if (state.isMyTurn) {
      if (state.answering) {
        // I already asked — the exchange is running.
        if (typed) {
          box.appendChild(el('p', 'tbl-note', `${this.api.nameOf(state.answering) || 'They'} owes you an answer…`));
        } else {
          box.appendChild(el('p', 'tbl-note', `Asked ${this.api.nameOf(state.answering) || 'them'} out loud — click Done when they've answered.`));
          box.appendChild(this.doneButton());
        }
      } else if (typed) {
        box.appendChild(el('p', 'tbl-note turn-note', 'Your turn — pick who you\'re asking, then type your question.'));
        box.appendChild(this.targetGrid(state, (id) => { this._target = id; this.render(state); }));
        box.appendChild(this.sentenceInput(
          'Ask a question about your word…',
          'q',
          this.qDraft,
          (text) => {
            const target = this._target;
            this.qDraft = '';
            this._target = null;
            this.api.send('ask', { target, question: text });
          },
          () => !!this._target,
        ));
        if (!this._target) box.appendChild(el('p', 'im-hint', 'Pick someone above first — you can\'t ask back whoever just asked you.'));
      } else {
        box.appendChild(el('p', 'tbl-note turn-note', 'Your turn — pick who you\'re asking, ask out loud, then click Done.'));
        box.appendChild(this.targetGrid(state, (id) => this.api.send('ask', { target: id })));
      }
    } else if (state.answering === this.api.me && typed) {
      const last = (state.qa || [])[(state.qa || []).length - 1];
      const askedBy = last ? (this.api.nameOf(last.asker) || 'Someone') : 'Someone';
      box.appendChild(el('p', 'tbl-note turn-note', `${askedBy} asked you — answer on the board.`));
      if (last && last.question) box.appendChild(el('p', 'im-q-on-spot', `“${last.question}”`));
      box.appendChild(this.sentenceInput(
        'Your answer…',
        'a',
        this.aDraft,
        (text) => {
          this.aDraft = '';
          this.api.send('answer', { answer: text });
        },
        () => true,
      ));
    } else if (state.answering && typed) {
      box.appendChild(el('p', 'tbl-note', `${this.api.nameOf(state.answering) || 'Someone'} is thinking of an answer…`));
      box.appendChild(el('div', 'sf-waiting', '⏳'));
    } else if (state.answering) {
      // The turn list leads with the asker; the answerer trails it.
      box.appendChild(el('p', 'tbl-note', `${this.api.nameOf(state.turn?.[0]) || 'Someone'} is asking ${this.api.nameOf(state.answering) || 'someone'} out loud…`));
      box.appendChild(el('div', 'sf-waiting', '⏳'));
    } else {
      box.appendChild(el('p', 'tbl-note', `${this.api.nameOf(state.turn?.[0]) || 'Someone'} is thinking of a question…`));
      box.appendChild(el('div', 'sf-waiting', '⏳'));
    }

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
      'Discuss out loud or in the chat: whose answers don\'t add up? When half the table calls the vote, the impostor vote starts.'));
    return box;
  }

  doneButton() {
    const actions = el('div', 'tbl-actions');
    const done = el('button', 'tbl-act-alt', 'Done — next player');
    done.type = 'button';
    done.addEventListener('click', () => this.api.send('done'));
    actions.appendChild(done);
    return actions;
  }

  // One button per other player. disabledFor: Set of ids the asker may not
  // pick (the bounce-back rule). onPick is immediate for untyped mode, or
  // marks the selection for typed mode.
  targetGrid(state, onPick) {
    const targets = new Set(state.targets || []);
    const grid = el('div', 'sf-suspects');
    for (const p of state.players || []) {
      if (p.id === this.api.me) continue;
      const allowed = targets.has(p.id);
      const btn = el('button', 'sf-suspect' + (this._target === p.id ? ' selected' : ''));
      btn.type = 'button';
      if (!allowed) {
        btn.disabled = true;
        btn.title = 'They just asked you — pick someone else';
      }
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(p.id) || '#5b6474';
      dot.title = p.name || 'Player';
      btn.append(dot, el('span', null, p.name || '?'));
      if (allowed) btn.addEventListener('click', () => onPick(p.id));
      grid.appendChild(btn);
    }
    return grid;
  }

  // Text input row for questions & answers. Keeps the draft (and focus)
  // across re-renders triggered by other players' actions.
  sentenceInput(placeholder, kind, draft, onSend, canSend) {
    const row = el('div', 'im-input');
    const input = el('input', 'im-clue-input imq-input');
    input.type = 'text';
    input.maxLength = 140;
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.dataset.kind = kind;
    input.value = draft;
    const submit = () => {
      const text = filterSentence(input.value, 140).trim();
      if (text.length < 2 || !canSend()) return;
      if (kind === 'q') this.qDraft = '';
      else this.aDraft = '';
      onSend(text);
      input.value = '';
      input.disabled = true;
      btn.disabled = true;
    };
    input.addEventListener('input', () => {
      input.value = filterSentence(input.value, 140);
      if (kind === 'q') this.qDraft = input.value;
      else this.aDraft = input.value;
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    const btn = el('button', 'tbl-ready-btn off', 'Submit');
    btn.type = 'button';
    btn.addEventListener('click', submit);
    row.append(input, btn);
    if (this._draftKind === kind) {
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
        'Your word is different from everyone else\'s. Answer questions vague enough to pass — and never break cover.'));
      return card;
    }
    const card = el('div', 'im-card crew');
    card.appendChild(el('div', 'im-card-kicker', 'Your word is'));
    if (state.category) card.appendChild(el('div', 'im-card-cat', 'Category: ' + state.category));
    card.appendChild(el('div', 'im-card-word', state.word));
    card.appendChild(el('p', 'im-card-sub',
      'Answer questions honestly about your word — one of the players is answering about a different one. Listen for the slip.'));
    return card;
  }

  // ---------- public Q&A history ----------

  qaList(state) {
    const lookups = this.lookups();
    const wrap = el('div', 'imq-qa');
    for (const e of state.qa || []) {
      const row = el('div', 'im-clue imq-row');
      const dotA = el('span', 'pip');
      dotA.style.background = lookups.colorOf(e.asker) || '#5b6474';
      dotA.title = e.askerName || 'Player';
      const dotT = el('span', 'pip');
      dotT.style.background = lookups.colorOf(e.target) || '#5b6474';
      dotT.title = e.targetName || 'Player';
      row.append(
        dotA,
        el('span', 'im-clue-name', e.askerName || '?'),
        el('span', 'imq-arrow', '→'),
        dotT,
        el('span', 'im-clue-name', e.targetName || '?'),
      );
      if (e.question) {
        row.appendChild(el('span', 'im-clue-word', `“${e.question}”`));
        row.appendChild(el('span', 'imq-answer', e.answer ? `— “${e.answer}”` : '— …'));
      } else {
        row.appendChild(el('span', 'imq-answer', '— asked out loud'));
      }
      wrap.appendChild(row);
    }
    if (!(state.qa || []).length) wrap.appendChild(el('p', 'im-hint', 'No questions yet.'));
    return wrap;
  }

  // ---------- vote phase ----------

  buildVote(state) {
    const box = el('div', 'tbl table impostor');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', 'Vote — who is the impostor?'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state)); // your word stays visible while voting

    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'A vote is running — spectators watch.'));
      return box;
    }

    box.appendChild(this.qaList(state));

    const lookups = this.lookups();
    const grid = el('div', 'sf-suspects');
    for (const p of state.players || []) {
      if (p.id === this.api.me) continue;
      const btn = el('button', 'sf-suspect' + (state.myVote === p.id ? ' selected' : ''));
      btn.type = 'button';
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(p.id) || '#5b6474';
      dot.title = p.name || 'Player';
      btn.append(dot, el('span', null, p.name || '?'));
      btn.addEventListener('click', () => this.api.send('vote', { suspect: p.id }));
      grid.appendChild(btn);
    }
    box.appendChild(grid);

    box.appendChild(el('p', 'tbl-note', state.myVote
      ? 'Vote in — click another player to change it.'
      : 'Click whoever you think the impostor is. Most votes wins; a tie lets the impostor escape.'));
    const wrap = el('div', 'sf-voted');
    wrap.appendChild(pipsRow(state.voted || [], lookups));
    const count = (state.players || []).length;
    wrap.appendChild(el('span', 'tbl-ready-status', `${(state.voted || []).length}/${count} voted`));
    box.appendChild(wrap);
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

    box.appendChild(this.qaList(state));
    if (caughtMe) {
      box.appendChild(el('p', 'tbl-note', 'Name the crew\'s word and steal the win — or give up.'));
      const row = el('div', 'im-input');
      const input = el('input', 'im-clue-input');
      input.type = 'text';
      input.maxLength = 24;
      input.placeholder = 'The crew\'s word…';
      input.autocomplete = 'off';
      const submit = () => {
        const word = input.value.toUpperCase().replace(/[^A-Z '\-]/g, '').trim();
        if (word.length < 2) return;
        this.api.send('guess', { word });
        input.value = '';
        input.disabled = true;
        btn.disabled = true;
      };
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
      const btn = el('button', 'tbl-ready-btn off', 'Submit');
      btn.type = 'button';
      btn.addEventListener('click', submit);
      row.append(input, btn);
      box.appendChild(row);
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
    celebrate(r.winners, this.api.me, 'impostorq');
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

    const qaWrap = el('div', 'im-reveal');
    qaWrap.appendChild(el('div', 'sf-kicker', r.typed ? 'The questions & answers:' : 'Who asked whom:'));
    for (const e of r.qa || []) {
      const row = el('div', 'im-reveal-row');
      const dotA = el('span', 'pip');
      dotA.style.background = lookups.colorOf(e.asker) || '#5b6474';
      dotA.title = e.askerName || 'Player';
      const dotT = el('span', 'pip');
      dotT.style.background = lookups.colorOf(e.target) || '#5b6474';
      dotT.title = e.targetName || 'Player';
      row.append(dotA, el('span', 'im-clue-name', e.askerName || '?'), el('span', 'imq-arrow', '→'), dotT, el('span', 'im-clue-name', e.targetName || '?'));
      if (e.question) row.appendChild(el('span', 'im-clue-word', `“${e.question}”${e.answer ? ` — “${e.answer}”` : ''}`));
      qaWrap.appendChild(row);
    }
    box.appendChild(qaWrap);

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
