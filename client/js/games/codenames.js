// Codenames client UI. Renders the per-player view sent by the host — the
// key card (which word is which color) lives only in spymaster views and is
// rendered only there; guessers see plain tiles. The board shows the 5×5
// words; the side panel holds the teams, the clue, the turn state and the
// spymaster's clue form. Discussion happens in the room chat.
import { el, pipsRow, selectControl, settingsScreen, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

const OUTCOME_LABELS = {
  pass: 'passed',
  timeout: 'ran out of time',
  miss: 'missed',
  neutral: 'bystander',
  assassin: 'ASSASSIN 💥',
  'all-found': '🏆 all found',
  fled: 'walkover',
};

const TEAM_ICON = { red: '🔴', blue: '🔵' };

export class CodenamesUi extends TableUi {
  clueDraft = ''; // preserves the spymaster's half-typed clue across re-renders

  render(state) {
    const ae = document.activeElement;
    if (ae && ae.classList && ae.classList.contains('cn-clue-input')) {
      this.clueDraft = ae.value; // capture before the wipe
    }
    if (this.state && state.phase !== this.state.phase) this.clueDraft = '';
    super.render(state);
  }

  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'clue': return this.buildRound(state);
      case 'guess': return this.buildRound(state);
      case 'over': return this.buildOver(state);
      default: return this.buildRound(state);
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Clue timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 30, label: '30 seconds' },
        { v: 60, label: '60 seconds' }, { v: 90, label: '90 seconds' },
        { v: 120, label: '2 minutes' },
      ], s.clueSeconds, send('clueSeconds')) },
      { label: 'Guess timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 45, label: '45 seconds' },
        { v: 90, label: '90 seconds' }, { v: 120, label: '2 minutes' },
        { v: 180, label: '3 minutes' },
      ], s.guessSeconds, send('guessSeconds')) },
    ];
    return settingsScreen({
      title: '🔤 Codenames — table settings',
      subtitle: 'Two teams, two spymasters, one 5×5 board. Spymasters give one-word clues; guessers touch their team\'s words — but dodge the assassin.',
      notes: [
        { title: 'How it plays:', text: 'Teams are dealt automatically when everyone is ready — one spymaster per team. The opening team gets 9 words, the other 8. Each turn the active spymaster gives one word and a number — the number is a hint for how many board words the clue covers, nothing more. The guessers vote on the board (touch every tile they are considering, touch again to take a vote back), then everyone votes to lock in — every word the whole team voted for is revealed, and the first miss ends the turn. The single black assassin loses the game on the spot.' },
        { title: 'Clue rules:', text: 'The clue must be one word and may not be — or contain — any word on the board (in either direction). The clue\'s number never limits guesses — it is information only. Talk about the clues in the room chat; the board is where you guess.' },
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

  // ---------- clue & guess phases (same board, different panel) ----------

  buildRound(state) {
    const box = el('div', 'tbl table codenames');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🔤 Codenames'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const wrap = el('div', 'cn-wrap');
    wrap.appendChild(this.buildBoard(state));
    wrap.appendChild(this.buildPanel(state));
    box.appendChild(wrap);
    return box;
  }

  buildBoard(state) {
    const grid = el('div', 'cn-board');
    const key = state.key || null; // spymasters (and the reveal) only
    const votes = state.tileVotes || {}; // word -> [voter ids], active team only
    for (let i = 0; i < state.board.length; i++) {
      const { word, revealed } = state.board[i];
      const color = key ? key[i] : null;
      const tile = el('button', 'cn-tile');
      tile.type = 'button';
      tile.appendChild(el('span', 'cn-tile-word', word));
      if (revealed) {
        tile.classList.add('cn-revealed', 'cn-' + (state.revealedColors?.[word] || 'neutral'));
      } else if (color) {
        tile.classList.add('cn-key', 'cn-key-' + color);
      }
      const voters = votes[word];
      if (voters?.length) {
        tile.appendChild(el('span', 'cn-votes', '')).appendChild(pipsRow(voters, this.lookups()));
      }
      if (state.phase === 'guess' && state.canVote && !revealed) {
        tile.addEventListener('click', () => this.api.send('voteTile', { word }));
      } else {
        tile.disabled = true;
      }
      grid.appendChild(tile);
    }
    return grid;
  }

  buildPanel(state) {
    const panel = el('div', 'cn-panel');
    const lookups = this.lookups();

    // Turn / clue card.
    const turn = el('div', 'panel cn-turn');
    turn.appendChild(el('div', 'cn-kicker', 'Now playing'));
    turn.appendChild(el('div', 'cn-active', `${TEAM_ICON[state.activeTeam]} ${state.activeTeam === 'red' ? 'Red' : 'Blue'} team`));
    if (state.clue) {
      const line = el('div', 'cn-clue');
      line.append(
        el('span', 'cn-clue-word', state.clue.word),
        el('span', 'cn-clue-count', state.clue.count === 0 ? '∞' : String(state.clue.count)),
      );
      turn.appendChild(line);
    } else if (state.phase === 'clue') {
      turn.appendChild(el('div', 'cn-guesses-left', 'Waiting for the clue…'));
    }
    // Only remaining counts the table can already derive from revealed cards.
    const rem = el('div', 'cn-remaining');
    rem.textContent = `${TEAM_ICON.red} ${state.remaining.red} · ${TEAM_ICON.blue} ${state.remaining.blue} · ⬜ ${state.remaining.neutral} · 💀 ${state.remaining.assassin}`;
    turn.appendChild(rem);
    panel.appendChild(turn);

    // Action area.
    panel.appendChild(this.buildActions(state));

    // Teams.
    panel.appendChild(this.buildTeams(state));

    // Turn history.
    if (state.history?.length) {
      const hist = el('div', 'panel cn-history');
      hist.appendChild(el('div', 'cn-kicker', 'Turns'));
      for (const h of state.history) {
        const row = el('div', 'cn-history-row');
        const clue = h.clue ? `${h.clue.word} · ${h.clue.count === 0 ? '∞' : h.clue.count}` : '—';
        const guesses = h.guesses.length ? h.guesses.join(', ') : 'no guesses';
        row.textContent = `${TEAM_ICON[h.team]} ${clue} → ${guesses} (${OUTCOME_LABELS[h.outcome] || h.outcome})`;
        hist.appendChild(row);
      }
      panel.appendChild(hist);
    }

    // Recent events.
    if (state.log?.length) {
      const log = el('div', 'cn-log');
      for (const line of state.log.slice(-4)) log.appendChild(el('div', 'cn-log-line', line));
      panel.appendChild(log);
    }
    return panel;
  }

  buildActions(state) {
    const box = el('div', 'panel cn-actions');
    const lookups = this.lookups();
    if (state.role === 'spectator') {
      box.appendChild(el('p', 'tbl-note', 'Spectating — you join the next game.'));
      return box;
    }
    if (state.phase === 'clue') {
      if (state.canClue) {
        box.appendChild(el('div', 'cn-kicker', 'Your clue'));
        box.appendChild(this.clueForm());
      } else {
        const spymasterId = (state.players || []).find((p) => p.team === state.activeTeam && p.spymaster)?.id;
        box.appendChild(el('p', 'tbl-note',
          `${TEAM_ICON[state.activeTeam]} ${lookups.nameOf(spymasterId) || 'The spymaster'} is thinking…`));
      }
      return box;
    }
    // guess phase: tile votes + lock-in
    if (state.canVote) {
      box.appendChild(el('p', 'tbl-note turn-note', 'Vote on every word you are considering — touch tiles to add or remove votes.'));
    } else if (state.canEndTurn) {
      box.appendChild(el('p', 'tbl-note', 'Your team is voting.'));
    } else {
      box.appendChild(el('p', 'tbl-note', `${TEAM_ICON[state.activeTeam]} The ${state.activeTeam === 'red' ? 'Red' : 'Blue'} team is voting.`));
    }
    if (state.canEndTurn && state.locks) {
      // Lock-in: every guesser must lock before the unanimous words are revealed.
      if (state.canLock) {
        const lockBtn = el('button', 'cn-lock-btn' + (state.myLock ? ' on' : ''),
          state.myLock ? '✓ Locked in — click to back out' : '🔒 Lock in the answers');
        lockBtn.type = 'button';
        lockBtn.addEventListener('click', () => this.api.send('lockIn'));
        box.appendChild(lockBtn);
      }
      const prog = el('div', 'cn-lock-progress');
      prog.appendChild(pipsRow(state.locks, this.lookups()));
      prog.appendChild(el('span', 'tbl-ready-status',
        `${state.locks.length}/${state.guesserCount} locked in`));
      box.appendChild(prog);
    }
    if (state.canEndTurn) {
      const end = el('button', 'cn-end-turn', 'End turn');
      end.type = 'button';
      end.addEventListener('click', () => this.api.send('endTurn'));
      box.appendChild(end);
    }
    return box;
  }

  clueForm() {
    const row = el('div', 'cn-clue-form');
    const input = el('input', 'cn-clue-input');
    input.type = 'text';
    input.maxLength = 20;
    input.placeholder = 'One word…';
    input.autocomplete = 'off';
    input.value = this.clueDraft;
    const select = selectControl(
      [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ v: n, label: n === 0 ? '∞ — no count' : String(n) })),
      1,
      () => {},
    );
    select.classList.add('cn-clue-count');
    const submit = () => {
      const word = input.value.toUpperCase().replace(/[^A-Z]/g, '');
      if (word.length < 2) return;
      const count = Number(select.value);
      this.clueDraft = '';
      this.api.send('clue', { word, count });
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    const btn = el('button', 'cn-give-clue', 'Give clue');
    btn.type = 'button';
    btn.addEventListener('click', submit);
    row.append(input, select, btn);
    return row;
  }

  buildTeams(state) {
    const lookups = this.lookups();
    const wrap = el('div', 'cn-teams');
    for (const color of ['red', 'blue']) {
      const box = el('div', 'panel cn-team' + (state.activeTeam === color ? ' active' : ''));
      box.appendChild(el('div', 'cn-kicker', `${TEAM_ICON[color]} ${color === 'red' ? 'Red' : 'Blue'}`));
      for (const p of state.players || []) {
        if (p.team !== color) continue;
        const row = el('div', 'cn-team-row');
        const dot = el('span', 'pip');
        dot.style.background = lookups.colorOf(p.id) || '#5b6474';
        dot.title = lookups.nameOf(p.id) || 'Player';
        row.append(dot, el('span', 'cn-team-name', lookups.nameOf(p.id) || '?'));
        if (p.spymaster) row.appendChild(el('span', 'badge badge-master', '🕵️ spymaster'));
        if (state.activeTeam === color && p.id === this.api.me) row.classList.add('me');
        box.appendChild(row);
      }
      wrap.appendChild(box);
    }
    return wrap;
  }

  // ---------- over ----------

  buildOver(state) {
    const r = state.result || {};
    celebrate(r.winners, this.api.me, 'codenames');
    const lookups = this.lookups();
    const won = (r.winners || []).includes(this.api.me);
    const box = el('div', 'tbl over codenames');
    const title = el('h2', 'tbl-title ' + (won ? 'win' : 'lose'));
    title.textContent = `${TEAM_ICON[r.winner]} ${r.winner === 'red' ? 'Red' : 'Blue'} team wins!`;
    box.appendChild(title);

    const sub = el('p', 'tbl-sub');
    if (r.reason === 'assassin') sub.textContent = '💥 The assassin was touched — game over on the spot.';
    else if (r.reason === 'all-found') sub.textContent = 'Every word of their color found.';
    else sub.textContent = 'The other team couldn\'t go on.';
    box.appendChild(sub);

    // Reveal board with the full key.
    const grid = el('div', 'cn-board cn-reveal');
    for (const word of r.board || []) {
      const tile = el('button', 'cn-tile cn-revealed cn-' + (r.key?.[word] || 'neutral'));
      tile.type = 'button';
      tile.textContent = word;
      tile.disabled = true;
      grid.appendChild(tile);
    }
    box.appendChild(grid);

    // Who was on which team.
    const teams = el('div', 'cn-teams cn-reveal-teams');
    for (const color of ['red', 'blue']) {
      const t = el('div', 'panel cn-team');
      t.appendChild(el('div', 'cn-kicker', `${TEAM_ICON[color]} ${color === 'red' ? 'Red' : 'Blue'}`));
      const members = Object.entries(r.teams || {}).filter(([, c]) => c === color).map(([id]) => id);
      const row = el('div', 'cn-team-row');
      row.append(pipsRow(members, lookups));
      const spy = Object.entries(r.spymasters || {}).find(([, c]) => c === color)?.[0];
      if (spy) {
        const spyRow = el('div', 'cn-team-row');
        spyRow.append(el('span', 'cn-team-name', `🕵️ ${lookups.nameOf(spy) || '?'} (spymaster)`));
        t.appendChild(spyRow);
      }
      t.appendChild(row);
      teams.appendChild(t);
    }
    box.appendChild(teams);

    // The full story, turn by turn.
    if (r.history?.length) {
      const hist = el('div', 'panel cn-history');
      hist.appendChild(el('div', 'cn-kicker', 'The game:'));
      for (const h of r.history) {
        const row = el('div', 'cn-history-row');
        const clue = h.clue ? `${h.clue.word} · ${h.clue.count === 0 ? '∞' : h.clue.count}` : '—';
        const guesses = h.guesses.length ? h.guesses.join(', ') : 'no guesses';
        row.textContent = `${TEAM_ICON[h.team]} ${clue} → ${guesses} (${OUTCOME_LABELS[h.outcome] || h.outcome})`;
        hist.appendChild(row);
      }
      box.appendChild(hist);
    }

    const winRow = el('div', 'sf-reveal-row');
    winRow.appendChild(el('span', 'sf-kicker', 'Winners:'));
    winRow.appendChild(pipsRow(r.winners || [], lookups));
    box.appendChild(winRow);

    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
