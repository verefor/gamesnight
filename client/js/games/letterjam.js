// Letter Jam client UI. The host sends every player their own view: stand
// letters are public EXCEPT your own (always "?"), your guessing sheet is
// private, and clue proposals from others show metadata only (length, how
// many players/extra stands/bonus letters they use, wildcard) — never the
// word. Clues are spelled with numbered tokens: each position shows the stand
// it took its letter from, so you write the clue down with a "?" wherever
// your own letter was used.
import { el, pipsRow, selectControl, settingsScreen, wordDisplay, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

const tokenLine = (t) => `🔴 ${t.reds} red · 🟢 ${t.greens} green · 🔒 ${t.locked} locked`;

// Letters printed gray on the original guessing sheet — they are not in the
// deck, so a word needing one spells it with the wildcard.
const DECK_ABSENT = new Set(['J', 'Q', 'V', 'X', 'Z']);

export class LetterJamUi extends TableUi {
  clueDraft = [];   // sources of the clue being built (clue phase)
  finalDraft = [];  // final-word builder slots (final phase)

  render(state) {
    // Keep half-typed guess boxes alive across re-renders (other players'
    // actions resend views while the user is writing).
    const ae = document.activeElement;
    const guessCapture = ae && ae.classList && ae.classList.contains('lj-guessbox')
      ? { pos: ae.dataset.pos, value: ae.value }
      : null;
    const phaseChanged = this.state && state.phase !== this.state.phase;
    if (phaseChanged) {
      this.clueDraft = [];
      this.finalDraft = [];
    }
    super.render(state);
    if (guessCapture && !phaseChanged) {
      const box = this.root.querySelector(`.lj-guessbox[data-pos="${guessCapture.pos}"]`);
      if (box && !box.disabled) {
        box.value = guessCapture.value;
        box.focus();
        try { box.setSelectionRange(box.value.length, box.value.length); } catch { /* not focusable */ }
      }
    }
  }

  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'clue': return this.buildRound(state, this.buildProposals);
      case 'mark': return this.buildRound(state, this.buildMarkActions);
      case 'final': return this.buildFinal(state);
      case 'over': return this.buildOver(state);
      default: return this.buildRound(state, () => el('div'));
    }
  }

  // ---------- settings ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Letters per word', control: selectControl(
        [3, 4, 5, 6, 7].map((n) => ({ v: n, label: `${n} letters${n === 5 ? ' — classic' : ''}` })),
        s.wordLength, send('wordLength')) },
      { label: 'Green clue tokens', control: selectControl(
        [6, 9, 12, 15].map((n) => ({ v: n, label: `${n}` })),
        s.greenTokens, send('greenTokens')) },
      { label: 'Check final words', control: selectControl([
        { v: 'yes', label: 'Against the dictionary' },
        { v: 'no', label: 'Honor system' },
      ], s.strictWords ? 'yes' : 'no', (v) => send('strictWords')(v === 'yes')) },
    ];
    return settingsScreen({
      title: '✉️ Letter Jam — table settings',
      subtitle: 'A cooperative word hunt: everyone holds a secret word they cannot see. Spell clues out of the letters you CAN see and let the table deduce theirs.',
      notes: [
        { title: 'How it plays:', text: 'Each round, find a word you can spell from the letters on the other stands (yours is face down!), propose it, and the table votes on whose clue to give. The cluegiver spells with numbered tokens — the word is never spoken. Your letter\'s positions in the clue are your only hints: write the clue down with a ? where your letter was used, guess, and move on when you are sure. Clue tokens are limited: a player\'s first clue costs red, the rest green, and the game ends when the box is empty.' },
        { title: 'The reveal:', text: 'When the tokens run out (or the table votes to stop), everyone arranges their letters — plus earned bonus letters or the one wildcard — into a word, face down. Only then are the cards turned over. Everyone spelling a real word wins together; the score rates the jam from edible to supersweet.' },
        { title: 'Table talk:', text: 'Discuss clue candidates in chat, but announce only their shape — how many letters, how many players they help, whether the wildcard appears. Never say (or type) the word itself, and never hint at anyone\'s letter.' },
      ],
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

  // ---------- clue & mark phases (shared board) ----------

  buildRound(state, actions) {
    const box = el('div', 'tbl table letterjam');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '✉️ Letter Jam'));
    head.appendChild(el('span', 'tbl-round', `Round ${state.round}`));
    head.appendChild(el('span', 'lj-tokens', tokenLine(state.tokens)));
    box.appendChild(head);

    const wrap = el('div', 'lj-wrap');
    wrap.appendChild(this.buildBoard(state));
    const panel = el('div', 'lj-panel');
    panel.appendChild(actions.call(this, state));
    if (state.phase === 'clue' || state.phase === 'mark') panel.appendChild(this.buildEndVote(state));
    panel.appendChild(this.buildHistory(state));
    panel.appendChild(this.buildLog(state));
    wrap.appendChild(panel);
    box.appendChild(wrap);
    return box;
  }

  buildBoard(state) {
    const board = el('div', 'lj-board');
    const stands = el('div', 'lj-stands');
    for (const st of state.stands || []) {
      stands.appendChild(this.buildStand(st, state));
    }
    board.appendChild(stands);

    const extras = el('div', 'lj-bonus-row');
    extras.appendChild(el('span', 'lj-bonus-label', 'Bonus letters:'));
    if ((state.bonus || []).length === 0) extras.appendChild(el('span', 'lj-bonus-empty', 'none yet'));
    for (const letter of state.bonus || []) extras.appendChild(el('span', 'lj-bonus-letter', letter));
    extras.appendChild(el('span', 'lj-bonus-wild', '＊ wildcard'));
    board.appendChild(extras);
    return board;
  }

  buildStand(st, state) {
    const card = el('div', 'lj-stand' + (st.mine ? ' mine' : '') + (st.kind === 'ghost' ? ' ghost' : ''));
    const letter = el('div', 'lj-stand-letter');
    if (st.letter) letter.textContent = st.letter;
    else if (st.mine) letter.textContent = '?';
    else letter.textContent = '—';
    card.appendChild(letter);
    card.appendChild(el('div', 'lj-stand-label', st.label || '?'));
    const meta = el('div', 'lj-stand-meta');
    if (st.kind === 'player') {
      const p = (state.players || []).find((x) => x.id === st.playerId);
      if (p?.done) meta.textContent = '🌟 word done';
      else if (p) meta.textContent = `letter ${p.pointer + 1} of ${p.rowLen}`;
    } else if (st.kind === 'nonplayer') {
      meta.textContent = `${st.stack} cards left`;
    } else {
      meta.textContent = 'left the table';
    }
    card.appendChild(meta);
    return card;
  }

  // My guessing sheet, styled after the physical record sheet: the A–Z strip
  // (gray letters are not in the deck), the numbered clue grid — one row per
  // clue that touched you, ? for your letter, ＊ for wildcards, 10+ letters
  // overflow into the ??? cell — and the pencil guess boxes with the
  // rearrangement row underneath.
  buildSheet(state) {
    const me = state.me;
    if (!me) return null;
    const sheet = el('div', 'panel lj-sheet');
    sheet.appendChild(el('div', 'cn-kicker', 'Your guessing sheet (private)'));

    const alpha = el('div', 'lj-alpha');
    for (let i = 0; i < 26; i++) {
      const ch = String.fromCharCode(65 + i);
      alpha.appendChild(el('span', 'lj-alpha-chip' + (DECK_ABSENT.has(ch) ? ' absent' : ''), ch));
    }
    sheet.appendChild(alpha);

    const rows = me.positions.flatMap((p) => p.clues);
    const grid = el('div', 'lj-grid');
    const head = el('div', 'lj-grid-row lj-grid-head');
    for (let c = 0; c < 8; c++) head.appendChild(el('span', `lj-colchip lj-col-${c}`, String(c + 1)));
    head.appendChild(el('span', 'lj-colchip lj-col-8', '9…'));
    head.appendChild(el('span', 'lj-colchip lj-col-q', '???'));
    grid.appendChild(head);
    if (rows.length === 0) {
      grid.appendChild(el('div', 'lj-grid-empty', 'No clues for your letters yet — each clue lands here as one row.'));
    }
    for (const text of rows) {
      const row = el('div', 'lj-grid-row');
      for (let c = 0; c < 9; c++) {
        const ch = text[c] ?? '';
        row.appendChild(el('span', `lj-cell lj-col-${c}` + (ch === '?' ? ' mine' : ''), this.prettyCell(ch)));
      }
      const overflow = text.slice(9);
      row.appendChild(el('span', 'lj-cell lj-col-q lj-cell-wide' + (overflow ? '' : ' empty'), this.prettyCell(overflow)));
      grid.appendChild(row);
    }
    sheet.appendChild(grid);

    // Pencil boxes: one per letter of your word, editable at any time; the
    // dimmed row underneath is the rearrangement scratch row (it fills with
    // your final word while you build it in the reveal).
    const guessWrap = el('div', 'lj-guesswrap');
    guessWrap.appendChild(el('span', 'lj-swap', '⤨'));
    const guessRow = el('div', 'lj-guessrow');
    for (let i = 0; i < 7; i++) {
      const box = el('input', 'lj-guessbox');
      box.type = 'text';
      box.maxLength = 1;
      box.autocomplete = 'off';
      box.dataset.pos = String(i);
      const active = i < me.rowLen;
      box.disabled = !active;
      box.value = (active && me.positions[i]?.guess) || '';
      if (active) {
        box.addEventListener('change', () => {
          const letter = box.value.toUpperCase().replace(/[^A-Z]/g, '');
          box.value = letter;
          this.api.send('noteGuess', { position: i, letter: letter || undefined });
        });
      }
      guessRow.appendChild(box);
    }
    guessWrap.appendChild(guessRow);
    const previewRow = el('div', 'lj-guessrow lj-guessrow-preview');
    const preview = state.phase === 'final'
      ? this.finalDraft.map((item) => {
        if (item.t === 'card') return item.cover?.b !== undefined ? state.bonus[item.cover.b] : (item.cover?.w || item.letter || '?');
        if (item.t === 'bonus') return state.bonus[item.b] ?? '?';
        return item.letter || '＊';
      })
      : [];
    for (let i = 0; i < 7; i++) {
      previewRow.appendChild(el('span', 'lj-guessbox preview' + (preview[i] ? '' : ' empty'), preview[i] ?? ''));
    }
    guessWrap.appendChild(previewRow);
    sheet.appendChild(guessWrap);
    sheet.appendChild(el('p', 'lj-hint', 'Write your guesses in the boxes — the ⤨ row is where your final word lands during the reveal. Gray letters are not in the deck; spell them with the wildcard.'));
    return sheet;
  }

  prettyCell(ch) {
    return ch === '*' ? '＊' : ch;
  }

  // ---------- clue phase: proposals + votes ----------

  buildProposals(state) {
    const box = el('div', 'panel lj-actions');
    const lookups = this.lookups();
    if (!state.seated) {
      box.appendChild(el('p', 'tbl-note', 'Spectating — you join the next game.'));
      return box;
    }

    // My proposal builder.
    const builder = el('div', 'lj-builder');
    builder.appendChild(el('div', 'cn-kicker', 'Build a clue from letters you can see'));
    const seq = el('div', 'lj-seq');
    if (this.clueDraft.length === 0) seq.appendChild(el('span', 'lj-seq-empty', 'Click letters below to spell a word…'));
    for (const src of this.clueDraft) {
      const chip = el('span', 'lj-chip');
      chip.appendChild(el('span', 'lj-chip-letter', this.sourceLetter(state, src)));
      chip.appendChild(el('span', 'lj-chip-label', this.sourceLabel(state, src)));
      seq.appendChild(chip);
    }
    builder.appendChild(seq);
    const picks = el('div', 'lj-picks');
    (state.stands || []).forEach((st, i) => {
      if (st.mine || !st.letter) return;
      const btn = el('button', 'lj-pick', st.letter);
      btn.type = 'button';
      btn.title = st.label;
      btn.addEventListener('click', () => { this.clueDraft.push({ s: i }); this.render(state); });
      picks.appendChild(btn);
    });
    (state.bonus || []).forEach((letter, j) => {
      const btn = el('button', 'lj-pick lj-pick-bonus', letter);
      btn.type = 'button';
      btn.title = 'Bonus letter';
      btn.addEventListener('click', () => { this.clueDraft.push({ b: j }); this.render(state); });
      picks.appendChild(btn);
    });
    const wild = el('button', 'lj-pick lj-pick-wild', '＊');
    wild.type = 'button';
    wild.title = 'Wildcard — stands for one letter (your secret)';
    wild.addEventListener('click', () => { this.clueDraft.push({ w: true }); this.render(state); });
    picks.appendChild(wild);
    builder.appendChild(picks);
    const btnRow = el('div', 'lj-builder-btns');
    const undo = el('button', 'hm-secondary', 'Undo');
    undo.type = 'button';
    undo.addEventListener('click', () => { this.clueDraft.pop(); this.render(state); });
    const clear = el('button', 'hm-secondary', 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => { this.clueDraft = []; this.render(state); });
    const submit = el('button', 'hm-primary', this.hasProposal(state) ? 'Update proposal' : 'Propose clue');
    submit.type = 'button';
    submit.disabled = this.clueDraft.length < 2;
    submit.addEventListener('click', () => {
      this.api.send('propose', { sources: [...this.clueDraft] });
      this.render(state);
    });
    btnRow.append(undo, clear, submit);
    builder.appendChild(btnRow);
    builder.appendChild(el('p', 'lj-hint', 'Discuss in chat — announce the length and how many players it helps, never the word.'));
    box.appendChild(builder);

    // The table's proposals.
    const list = el('div', 'lj-proposals');
    list.appendChild(el('div', 'cn-kicker', 'Clue proposals — vote for one'));
    if ((state.proposals || []).length === 0) list.appendChild(el('p', 'tbl-note', 'No proposals yet.'));
    for (const p of state.proposals || []) {
      const row = el('div', 'lj-proposal' + (p.mine ? ' mine' : ''));
      const head = el('div', 'lj-proposal-head');
      head.appendChild(el('span', 'lj-proposal-author', `${p.mine ? 'Your clue' : `${this.api.nameOf(p.author) || '?'}'s clue`}`));
      head.appendChild(el('span', 'lj-proposal-meta', this.metaText(p.meta)));
      const voters = Object.entries(state.votes || {}).filter(([, c]) => c === p.id).map(([id]) => id);
      head.appendChild(pipsRow(voters, lookups));
      row.appendChild(head);
      if (p.mine) {
        const seq = el('div', 'lj-seq');
        for (const src of p.sources) {
          const chip = el('span', 'lj-chip');
          chip.append(el('span', 'lj-chip-letter', this.sourceLetter(state, src)), el('span', 'lj-chip-label', this.sourceLabel(state, src)));
          seq.appendChild(chip);
        }
        row.appendChild(seq);
      }
      const voteBtn = el('button', 'lj-vote-btn' + ((state.votes || {})[this.api.me] === p.id ? ' on' : ''), 'Vote');
      voteBtn.type = 'button';
      voteBtn.addEventListener('click', () => this.api.send('vote', { choice: p.id }));
      row.appendChild(voteBtn);
      list.appendChild(row);
    }
    // Skip option.
    const skipRow = el('div', 'lj-proposal');
    const skipVoters = Object.entries(state.votes || {}).filter(([, c]) => c === 'skip').map(([id]) => id);
    const skipHead = el('div', 'lj-proposal-head');
    skipHead.appendChild(el('span', 'lj-proposal-author', 'No clue this round'));
    skipHead.appendChild(pipsRow(skipVoters, lookups));
    skipRow.appendChild(skipHead);
    const skipBtn = el('button', 'lj-vote-btn' + ((state.votes || {})[this.api.me] === 'skip' ? ' on' : ''), 'Vote skip');
    skipBtn.type = 'button';
    skipBtn.addEventListener('click', () => this.api.send('vote', { choice: 'skip' }));
    skipRow.appendChild(skipBtn);
    list.appendChild(skipRow);
    box.appendChild(list);

    const sheet = this.buildSheet(state);
    if (sheet) box.appendChild(sheet);
    return box;
  }

  hasProposal(state) {
    return (state.proposals || []).some((p) => p.mine);
  }

  metaText(meta) {
    const bits = [`${meta.len} letters`];
    bits.push(meta.players === 1 ? 'helps 1 player' : `helps ${meta.players} players`);
    if (meta.extras) bits.push(`${meta.extras} extra stand${meta.extras === 1 ? '' : 's'}`);
    if (meta.bonus) bits.push(`${meta.bonus} bonus`);
    if (meta.wild) bits.push('wildcard');
    return bits.join(' · ');
  }

  sourceLetter(state, src) {
    if (src.w) return '＊';
    if (src.b !== undefined) return state.bonus[src.b] ?? '?';
    const st = state.stands[src.s];
    return st?.letter ?? '?';
  }

  sourceLabel(state, src) {
    if (src.w) return 'wild';
    if (src.b !== undefined) return 'bonus';
    return state.stands[src.s]?.label ?? '?';
  }

  // ---------- mark phase: record the clue, guess, decide ----------

  buildMarkActions(state) {
    const box = el('div', 'panel lj-actions');
    const lookups = this.lookups();
    if (!state.seated) {
      box.appendChild(el('p', 'tbl-note', 'Spectating.'));
      return box;
    }

    // The clue, spelled with tokens.
    if (state.clue) {
      const clue = el('div', 'lj-clue');
      clue.appendChild(el('div', 'cn-kicker', `Round ${state.clue.round} — ${this.api.nameOf(state.clue.giver) || '?'} gave a clue`));
      const chips = el('div', 'lj-seq lj-clue-seq');
      for (const src of state.clue.sources) {
        const chip = el('span', 'lj-chip' + (src.letter === null && src.s !== undefined ? ' mine' : ''));
        chip.append(
          el('span', 'lj-chip-letter', src.s !== undefined && src.letter === null ? '?' : (src.letter ?? '＊')),
          el('span', 'lj-chip-label', this.sourceLabel(state, src)),
        );
        chips.appendChild(chip);
      }
      clue.appendChild(chips);
      // My reconstruction of the word (never shown as plain text by the host).
      const myStand = state.me?.stand;
      const text = state.clue.sources.map((src) => {
        if (src.s !== undefined) return src.s === myStand ? '?' : (src.letter ?? '?');
        if (src.b !== undefined) return src.letter ?? '?';
        return '*';
      }).join('');
      clue.appendChild(el('div', 'cn-kicker', 'As you write it down:'));
      clue.appendChild(wordDisplay(text.split('').map((c) => (c === '?' ? '_' : c)).join('')));
      box.appendChild(clue);
    }

    // My action.
    if (state.myInvolved) {
      if (state.mySubmitted) {
        box.appendChild(el('p', 'tbl-note', 'Recorded — waiting for the table…'));
      } else {
        box.appendChild(el('div', 'cn-kicker', 'Your letter was used — record your guess'));
        const form = el('div', 'lj-mark-form');
        const input = el('input', 'lj-guess-input');
        input.type = 'text';
        input.maxLength = 1;
        input.placeholder = '?';
        input.autocomplete = 'off';
        input.value = state.me.positions[state.me.pointer]?.guess || '';
        form.appendChild(input);
        const submit = (moveOn) => {
          const guess = input.value.toUpperCase().replace(/[^A-Z]/g, '');
          this.api.send('mark', { guess: guess || undefined, moveOn });
        };
        const stay = el('button', 'hm-secondary', 'Stay — not sure yet');
        stay.type = 'button';
        stay.addEventListener('click', () => submit(false));
        const move = el('button', 'hm-primary', '✓ Move on');
        move.type = 'button';
        move.addEventListener('click', () => submit(true));
        form.append(stay, move);
        box.appendChild(form);
        box.appendChild(el('p', 'lj-hint', 'Moving on advances to your next letter — there is no going back.'));
      }
    } else if (state.myBonusAsked) {
      if (state.mySubmitted) {
        box.appendChild(el('p', 'tbl-note', 'Waiting for the table…'));
      } else {
        box.appendChild(el('div', 'cn-kicker', 'Your stand letter was used — guess it aloud'));
        const form = el('div', 'lj-mark-form');
        const input = el('input', 'lj-guess-input');
        input.type = 'text';
        input.maxLength = 1;
        input.placeholder = '?';
        input.autocomplete = 'off';
        form.appendChild(input);
        const guessBtn = el('button', 'hm-primary', 'Guess aloud');
        guessBtn.type = 'button';
        guessBtn.addEventListener('click', () => {
          const guess = input.value.toUpperCase().replace(/[^A-Z]/g, '');
          if (guess) this.api.send('bonusGuess', { guess });
        });
        const passBtn = el('button', 'hm-secondary', 'Keep it secret');
        passBtn.type = 'button';
        passBtn.addEventListener('click', () => this.api.send('bonusGuess', { guess: 'PASS' }));
        form.append(guessBtn, passBtn);
        box.appendChild(form);
        box.appendChild(el('p', 'lj-hint', 'Right → it becomes a bonus letter for the team. Wrong → discarded. Either way you draw a fresh letter.'));
      }
    } else if (state.me && !state.me.done) {
      const canMove = (state.me.positions[state.me.pointer]?.clues.length ?? 0) > 0;
      const moved = (state.decisions || {})[this.api.me] === 'move';
      const btn = el('button', 'lj-vote-btn' + (moved ? ' on' : ''), moved ? '✓ Moving on' : 'Move on (from an earlier clue)');
      btn.type = 'button';
      btn.disabled = !canMove && !moved;
      btn.addEventListener('click', () => this.api.send('moveOn'));
      box.appendChild(btn);
      if (!canMove) box.appendChild(el('p', 'lj-hint', 'You need a clue for this letter before you can move on.'));
    } else if (state.me?.done) {
      box.appendChild(el('p', 'tbl-note', 'Your word is done — your stand feeds the bonus letters now.'));
    }

    // Who has recorded / who is moving.
    const movers = (state.players || []).filter((p) => p.decision === 'move').map((p) => p.id);
    const submitted = (state.players || []).filter((p) => p.submitted).map((p) => p.id);
    const progress = el('div', 'lj-progress');
    if (movers.length) {
      progress.appendChild(el('span', 'lj-progress-label', 'Moving on:'));
      progress.appendChild(pipsRow(movers, lookups));
    }
    if (submitted.length) {
      progress.appendChild(el('span', 'lj-progress-label', 'Recorded:'));
      progress.appendChild(pipsRow(submitted, lookups));
    }
    if (movers.length || submitted.length) box.appendChild(progress);

    const sheet = this.buildSheet(state);
    if (sheet) box.appendChild(sheet);
    return box;
  }

  buildEndVote(state) {
    const box = el('div', 'lj-endvote');
    const btn = el('button', 'lj-vote-btn' + ((state.endVotes || []).includes(this.api.me) ? ' on' : ''), '🏁 Vote: reveal now');
    btn.type = 'button';
    btn.addEventListener('click', () => this.api.send('endGame'));
    box.appendChild(btn);
    box.appendChild(pipsRow(state.endVotes || [], this.lookups()));
    return box;
  }

  buildHistory(state) {
    const history = state.history || [];
    if (!history.length) return el('div');
    const box = el('div', 'panel cn-history');
    box.appendChild(el('div', 'cn-kicker', 'Clues given'));
    for (const h of history) {
      const text = h.sources.map((src) => {
        if (src.s !== undefined) return src.letter === null ? '?' : (src.letter ?? '＊');
        if (src.b !== undefined) return src.letter ?? '?';
        return '＊';
      }).join('');
      const row = el('div', 'cn-history-row');
      row.textContent = `R${h.round} · ${h.giverName || '?'} · ${text}`;
      box.appendChild(row);
    }
    return box;
  }

  buildLog(state) {
    const log = el('div', 'cn-log');
    for (const line of (state.log || []).slice(-6)) log.appendChild(el('div', 'cn-log-line', line));
    return log;
  }

  // ---------- final phase: build your word blind ----------

  buildFinal(state) {
    const box = el('div', 'tbl table letterjam');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '✉️ Letter Jam — spell your word'));
    head.appendChild(el('span', 'lj-tokens', tokenLine(state.tokens)));
    box.appendChild(head);

    const wrap = el('div', 'lj-wrap');
    const panel = el('div', 'lj-panel');
    if (!state.seated) {
      panel.appendChild(el('p', 'tbl-note', 'Spectating — the table is spelling.'));
    } else if (state.myAttempt) {
      panel.appendChild(el('p', 'tbl-note', 'Your word is in — waiting for the table…'));
    } else {
      panel.appendChild(this.finalBuilder(state));
    }
    const submitted = (state.players || []).filter((p) => (state.attempts || []).includes(p.id)).map((p) => p.id);
    const progress = el('div', 'lj-progress');
    progress.appendChild(el('span', 'lj-progress-label', 'Submitted:'));
    progress.appendChild(pipsRow(submitted, this.lookups()));
    panel.appendChild(progress);
    wrap.appendChild(panel);

    const board = el('div', 'lj-board');
    board.appendChild(this.buildSheet(state));
    const bonus = el('div', 'lj-bonus-row');
    bonus.appendChild(el('span', 'lj-bonus-label', 'Team bonus letters:'));
    if (!(state.bonus || []).length) bonus.appendChild(el('span', 'lj-bonus-empty', 'none'));
    for (const letter of state.bonus || []) bonus.appendChild(el('span', 'lj-bonus-letter', letter));
    bonus.appendChild(el('span', 'lj-bonus-wild', '＊ one wildcard — first player to claim it'));
    board.appendChild(bonus);
    wrap.appendChild(board);
    box.appendChild(wrap);
    return box;
  }

  finalBuilder(state) {
    const me = state.me;
    const box = el('div', 'lj-builder');
    box.appendChild(el('div', 'cn-kicker', 'Arrange your cards into a word — they stay face down until everyone is in'));

    const seq = el('div', 'lj-seq lj-final-seq');
    if (this.finalDraft.length === 0) seq.appendChild(el('span', 'lj-seq-empty', 'Click your cards below…'));
    this.finalDraft.forEach((item, idx) => {
      const chip = el('div', 'lj-final-chip');
      if (item.t === 'card') {
        chip.appendChild(el('span', 'lj-final-num', `#${item.card + 1}`));
        const input = el('input', 'lj-final-letter');
        input.type = 'text';
        input.maxLength = 1;
        input.placeholder = '?';
        input.autocomplete = 'off';
        input.value = item.letter || '';
        input.disabled = item.cover?.b !== undefined;
        input.addEventListener('input', () => { item.letter = input.value.toUpperCase(); });
        chip.appendChild(input);
        // Cover: replace this card with a bonus letter or the wildcard.
        const coverSel = el('select', 'lj-final-cover');
        coverSel.appendChild(el('option', null, 'use card')).value = '';
        (state.bonus || []).forEach((letter, j) => {
          if (this.bonusUsed(state, j) && item.cover?.b !== j) return;
          const opt = el('option', null, `cover with ${letter}`);
          opt.value = String(j);
          coverSel.appendChild(opt);
        });
        if (!this.wildUsed(state) || item.cover?.w !== undefined) {
          const opt = el('option', null, 'cover with ＊');
          opt.value = 'wild';
          coverSel.appendChild(opt);
        }
        coverSel.value = item.cover?.b !== undefined ? String(item.cover.b) : item.cover?.w !== undefined ? 'wild' : '';
        coverSel.addEventListener('change', () => {
          item.cover = coverSel.value === '' ? null : coverSel.value === 'wild' ? { w: item.letter || '' } : { b: Number(coverSel.value) };
          this.render(state);
        });
        chip.appendChild(coverSel);
      } else if (item.t === 'bonus') {
        chip.append(el('span', 'lj-final-num', 'bonus'), el('span', 'lj-bonus-letter', state.bonus[item.b]));
      } else {
        const input = el('input', 'lj-final-letter');
        input.type = 'text';
        input.maxLength = 1;
        input.placeholder = '＊';
        input.autocomplete = 'off';
        input.value = item.letter || '';
        input.addEventListener('input', () => { item.letter = input.value.toUpperCase(); });
        chip.append(el('span', 'lj-final-num', 'wild'), input);
      }
      const del = el('button', 'lj-final-del', '✕');
      del.type = 'button';
      del.title = 'Remove';
      del.addEventListener('click', () => { this.finalDraft.splice(idx, 1); this.render(state); });
      chip.appendChild(del);
      seq.appendChild(chip);
    });
    box.appendChild(seq);

    const picks = el('div', 'lj-picks');
    me.positions.forEach((pos, i) => {
      if (this.finalDraft.some((item) => item.t === 'card' && item.card === i)) return;
      const btn = el('button', 'lj-pick', `${i + 1}·${pos.guess || '?'}`);
      btn.type = 'button';
      btn.title = `Card ${i + 1}${pos.guess ? ` — you guessed ${pos.guess}` : ' — unknown'}`;
      btn.addEventListener('click', () => {
        this.finalDraft.push({ t: 'card', card: i, letter: pos.guess || '', cover: null });
        this.render(state);
      });
      picks.appendChild(btn);
    });
    (state.bonus || []).forEach((letter, j) => {
      if (this.bonusUsed(state, j)) return;
      const btn = el('button', 'lj-pick lj-pick-bonus', `+${letter}`);
      btn.type = 'button';
      btn.title = 'Add bonus letter to the word';
      btn.addEventListener('click', () => { this.finalDraft.push({ t: 'bonus', b: j }); this.render(state); });
      picks.appendChild(btn);
    });
    if (!this.wildUsed(state)) {
      const btn = el('button', 'lj-pick lj-pick-wild', '+＊');
      btn.type = 'button';
      btn.title = 'Add the wildcard to the word';
      btn.addEventListener('click', () => { this.finalDraft.push({ t: 'wild', letter: '' }); this.render(state); });
      picks.appendChild(btn);
    }
    box.appendChild(picks);

    const btnRow = el('div', 'lj-builder-btns');
    const undo = el('button', 'hm-secondary', 'Undo');
    undo.type = 'button';
    undo.addEventListener('click', () => { this.finalDraft.pop(); this.render(state); });
    const placed = this.finalDraft.filter((i) => i.t === 'card').length;
    const submit = el('button', 'hm-primary', `Reveal (${placed}/${me.rowLen} cards)`);
    submit.type = 'button';
    submit.disabled = placed < me.rowLen;
    submit.addEventListener('click', () => {
      const slots = this.finalDraft.filter((i) => i.t === 'card').map((i) => ({
        card: i.card,
        letter: i.letter || undefined,
        ...(i.cover ? { cover: i.cover } : {}),
      }));
      const extras = this.finalDraft.filter((i) => i.t !== 'card').map((i) => (i.t === 'bonus' ? { b: i.b } : { w: i.letter || '' }));
      this.api.send('finalWord', { slots, extras });
    });
    btnRow.append(undo, submit);
    box.appendChild(btnRow);
    box.appendChild(el('p', 'lj-hint', 'Every card must be placed (order = your word). Unsure letters: type your best guess. Stuck on one? Cover it with a bonus letter or the wildcard.'));
    return box;
  }

  bonusUsed(state, j) {
    return this.finalDraft.some((i) => (i.t === 'bonus' && i.b === j) || (i.t === 'card' && i.cover?.b === j))
      || (state.reservedBonus || []).includes(j);
  }

  wildUsed(state) {
    return this.finalDraft.some((i) => (i.t === 'wild') || (i.t === 'card' && i.cover?.w !== undefined)) || state.reservedWild;
  }

  // ---------- over ----------

  buildOver(state) {
    const r = state.result || {};
    celebrate(r.winners, this.api.me, 'letterjam');
    const lookups = this.lookups();
    const won = (r.winners || []).includes(this.api.me);
    const box = el('div', 'tbl over letterjam');

    const title = el('h2', 'tbl-title ' + (won ? 'win' : ''));
    title.textContent = `${r.total} points — ${r.band}`;
    box.appendChild(title);
    const sub = el('p', 'tbl-sub', won
      ? 'Every letter card spelled a real word — a perfect jam!'
      : 'Close counts in jam: the score rates the team\'s spelling below.');
    box.appendChild(sub);

    // Each player's row, revealed, with their attempt.
    const rows = el('div', 'lj-reveal');
    for (const a of r.attempts || []) {
      const card = el('div', 'panel lj-reveal-card' + (a.correct ? ' correct' : ''));
      const head = el('div', 'lj-reveal-head');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(a.id) || '#5b6474';
      head.append(dot, el('span', 'lj-reveal-name', a.name || '?'));
      head.appendChild(el('span', 'lj-reveal-score', a.correct ? `${a.score} pts` : `${a.score} pt${a.score === 1 ? '' : 's'}`));
      card.appendChild(head);
      card.appendChild(wordDisplay((a.letters || []).join('')));
      const attempt = el('div', 'lj-reveal-attempt');
      attempt.appendChild(el('span', 'lj-reveal-intended', a.intended ? `“${a.intended}”` : '— no word —'));
      if (a.intended && a.intended !== a.actual) {
        attempt.appendChild(el('span', 'lj-reveal-actual', ` cards spelled “${a.actual}”`));
      }
      card.appendChild(attempt);
      if (!a.correct && a.correctGuesses !== undefined) {
        card.appendChild(el('div', 'lj-reveal-note', `${a.correctGuesses} letter${a.correctGuesses === 1 ? '' : 's'} guessed right`));
      }
      if (a.correct) card.appendChild(el('div', 'lj-reveal-note win', r.strictWords ? 'in the dictionary ✓' : 'the table accepts it ✓'));
      rows.appendChild(card);
    }
    box.appendChild(rows);

    // The clues that got them here, fully spelled out.
    if (r.clues?.length) {
      const hist = el('div', 'panel cn-history');
      hist.appendChild(el('div', 'cn-kicker', 'Every clue of the game:'));
      for (const c of r.clues) {
        const row = el('div', 'cn-history-row');
        row.textContent = `R${c.round} · ${c.giverName} · ${c.text}`;
        hist.appendChild(row);
      }
      box.appendChild(hist);
    }

    const winRow = el('div', 'sf-reveal-row');
    winRow.appendChild(el('span', 'sf-kicker', won ? 'Winners:' : 'Best effort:'));
    winRow.appendChild(pipsRow(r.winners || (r.attempts || []).map((a) => a.id), lookups));
    box.appendChild(winRow);

    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
