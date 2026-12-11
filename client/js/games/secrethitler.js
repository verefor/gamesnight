// Secret Hitler client UI. Renders the per-player view sent by the host —
// the Fascist team list, policy hands, peeks and investigation results never
// leave their owners' views. The board shows the two policy tracks, the
// election tracker and the deck counts; discussion happens in the room chat.
import { el, pipsRow, selectControl, settingsScreen, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

// Fascist-track powers by table size — keep in sync with
// client/js/host/games/secrethitler.js (BOARDS).
const BOARDS = {
  5: [null, null, 'peek', 'execute', 'execute'],
  7: [null, 'investigate', 'special', 'execute', 'execute'],
  9: ['investigate', 'investigate', 'special', 'execute', 'execute'],
};
const POWER_LABELS = {
  peek: 'Policy Peek',
  investigate: 'Investigate Loyalty',
  special: 'Special Election',
  execute: 'Execution',
};

const POWER_TIPS = {
  peek: 'Look at the top three tiles of the deck.',
  investigate: "Learn one player's Party loyalty — Fascist or Liberal. Hitler reads as Fascist. Nobody twice.",
  special: 'Pick the next Presidential Candidate — anyone, even term-limited.',
  execute: 'Kill a player. If it is Hitler, the Liberals win instantly.',
};

export class SecretHitlerUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'election': return this.buildElection(state);
      case 'vote': return this.buildVote(state);
      case 'legislate': return this.buildLegislate(state);
      case 'action': return this.buildAction(state);
      case 'over': return this.buildOver(state);
      default: return this.buildWaiting(state, 'The table is busy…');
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Ballot timer', control: selectControl([
        { v: 0, label: 'Off — wait until everyone votes' }, { v: 30, label: '30 seconds' },
        { v: 60, label: '60 seconds' }, { v: 90, label: '90 seconds' },
      ], s.voteSeconds, send('voteSeconds')) },
      { label: 'Decision timer', control: selectControl([
        { v: 0, label: 'Off — wait for each decision' }, { v: 60, label: '60 seconds' },
        { v: 90, label: '90 seconds' }, { v: 120, label: '2 minutes' },
      ], s.turnSeconds, send('turnSeconds')) },
    ];
    return settingsScreen({
      title: '🇩🇪 Secret Hitler — table settings',
      subtitle: 'Liberals vs hidden Fascists: pass five Liberal policies or shoot Hitler before six Fascist policies pass — or Hitler gets elected.',
      notes: [
        { title: 'Liberals win', text: 'Enact 5 Liberal policies, or execute Hitler.' },
        { title: 'Fascists win', text: 'Enact 6 Fascist policies, or elect Hitler Chancellor after 3 Fascist policies.' },
        { title: 'Each round', text: 'Elect a President & Chancellor (everyone votes Ja/Nein), then they secretly pass one policy: the President discards 1 of 3 tiles, the Chancellor enacts 1 of 2. Fascist policies grant the President a power.' },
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

  // ---------- shared pieces ----------

  // The policy board: Liberal track, Fascist track with power labels, the
  // election tracker, and the hidden deck/discard pile sizes.
  boardNode(state) {
    const box = el('div', 'sh-board');
    const liberalRow = el('div', 'sh-track-row');
    liberalRow.append(el('span', 'sh-track-label liberal', 'Liberal'));
    const liberalTrack = el('div', 'sh-track');
    for (let i = 0; i < 5; i++) {
      liberalTrack.appendChild(el('div', 'sh-slot' + (state.liberal > i ? ' filled liberal' : ''), String(i + 1)));
    }
    liberalRow.appendChild(liberalTrack);
    box.appendChild(liberalRow);

    const fascistRow = el('div', 'sh-track-row');
    fascistRow.append(el('span', 'sh-track-label fascist', 'Fascist'));
    const fascistTrack = el('div', 'sh-track');
    const powers = BOARDS[state.boardKey] || [];
    for (let i = 0; i < 6; i++) {
      const slot = el('div', 'sh-slot' + (state.fascist > i ? ' filled fascist' : ''));
      if (state.fascist <= i) {
        const label = i === 5 ? 'Fascists win' : powers[i] ? POWER_LABELS[powers[i]] : 'No power';
        slot.appendChild(el('span', 'sh-slot-label', label));
      }
      fascistTrack.appendChild(slot);
    }
    fascistRow.appendChild(fascistTrack);
    box.appendChild(fascistRow);

    const metaRow = el('div', 'sh-meta');
    const tracker = el('div', 'sh-tracker');
    tracker.appendChild(el('span', 'sh-track-label', 'Tracker'));
    for (let i = 0; i < 3; i++) tracker.appendChild(el('span', 'sh-tracker-dot' + (state.tracker > i ? ' filled' : '')));
    metaRow.appendChild(tracker);
    metaRow.appendChild(el('span', 'sh-piles', `🂠 ${state.deckCount} · ✕ ${state.discardCount}`));
    box.appendChild(metaRow);
    return box;
  }

  // President / Chancellor placards.
  placardsNode(state) {
    const lookups = this.lookups();
    const row = el('div', 'sh-placards');
    const mk = (label, id) => {
      const chip = el('span', 'sh-placard' + (id ? '' : ' empty'));
      chip.appendChild(el('span', 'sh-placard-label', label));
      if (id) {
        const dot = el('span', 'pip');
        dot.style.background = lookups.colorOf(id) || '#5b6474';
        chip.append(dot, el('span', 'sh-placard-name', lookups.nameOf(id) || '?'));
      } else chip.appendChild(el('span', 'sh-placard-name', '—'));
      return chip;
    };
    row.appendChild(mk('President', state.presidentId));
    row.appendChild(mk('Chancellor', state.chancellorId));
    return row;
  }

  roleCard(state) {
    const r = state.role;
    if (r === 'spectator') {
      const card = el('div', 'sf-card');
      card.appendChild(el('div', 'sf-card-role', 'Spectator'));
      card.appendChild(el('p', 'sf-card-sub', 'You joined mid-game — the next round you get a role.'));
      return card;
    }
    if (r === 'liberal') {
      const card = el('div', 'sf-card crew' + (state.isAlive ? '' : ' out'));
      card.appendChild(el('div', 'sf-card-role' + (state.isAlive ? ' sh-role-liberal' : ''), state.isAlive ? 'YOU ARE A LIBERAL' : '💀 You are out'));
      card.appendChild(el('p', 'sf-card-sub', 'Majority rules — but you don\'t know who to trust. Enact 5 Liberal policies or execute Hitler.'));
      return card;
    }
    const card = el('div', 'sf-card spy' + (state.isAlive ? '' : ' out'));
    card.appendChild(el('div', 'sf-card-role', r === 'hitler' ? 'YOU ARE HITLER' : state.isAlive ? 'YOU ARE A FASCIST' : '💀 You are out'));
    if (state.fascistTeam) {
      const mates = el('div', 'sf-roles');
      for (const id of state.fascistTeam) {
        if (id === this.api.me) continue;
        mates.appendChild(el('span', 'sf-role', this.api.nameOf(id) || '?'));
      }
      if (mates.childNodes.length) card.appendChild(mates);
    }
    card.appendChild(el('p', 'sf-card-sub', r === 'hitler'
      ? 'The Fascists may know you — you don\'t know them. Play Liberal, win trust, get elected after 3 Fascist policies.'
      : 'You know Hitler. Smuggle Fascist policies through and protect your leader.'));
    return card;
  }

  // Target grid over living players. `tone` colors the pick text: 'green'
  // for Chancellor nominations, 'red' for executions. `disabledIds` renders
  // un-clickable picks with a reason (term limits); `selected` highlights.
  targetGrid(state, { includeSelf = false, selected = null, disabledIds = null, disabledNote = '', tone = null, onPick }) {
    const lookups = this.lookups();
    const grid = el('div', 'sf-suspects');
    for (const p of state.players || []) {
      if (p.dead) continue;
      if (p.id === this.api.me && !includeSelf) continue;
      const disabled = disabledIds?.has(p.id);
      const btn = el('button', 'sf-suspect' + (selected === p.id ? ' selected' : ''));
      btn.type = 'button';
      btn.disabled = !!disabled;
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(p.id) || '#5b6474';
      const name = el('span', 'tbl-name' + (tone ? ` sh-pick-${tone}` : ''), lookups.nameOf(p.id) || p.name || '?');
      btn.append(dot, name);
      if (disabled) btn.appendChild(el('span', 'sh-disabled-note', disabledNote));
      if (!disabled) btn.addEventListener('click', () => onPick(p.id));
      grid.appendChild(btn);
    }
    return grid;
  }

  // Log lines with color: player names get their room-color pip, Ja/Nein
  // tokens render green/red. Names are matched against the current roster —
  // lines written before a rename stay plain text.
  logList(state) {
    const box = el('div', 'mf-log');
    const roster = (state.players || []).filter((p) => p.name);
    const escaped = roster.map((p) => p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .sort((a, b) => b.length - a.length);
    const re = escaped.length ? new RegExp(`(${escaped.join('|')}|\\bJa\\b|\\bNein\\b)`, 'g') : null;
    for (const line of state.log || []) {
      const p = el('p');
      if (!re) { p.textContent = line; box.appendChild(p); continue; }
      let last = 0;
      for (const m of line.matchAll(re)) {
        if (m.index > last) p.appendChild(document.createTextNode(line.slice(last, m.index)));
        const token = m[0];
        if (token === 'Ja') p.appendChild(el('span', 'sh-log-ja', 'Ja'));
        else if (token === 'Nein') p.appendChild(el('span', 'sh-log-nein', 'Nein'));
        else {
          const player = roster.find((r) => r.name === token);
          const wrap = el('span', 'sh-log-name');
          const dot = el('span', 'pip');
          dot.style.background = this.api.colorOf(player.id) || '#5b6474';
          wrap.append(dot, document.createTextNode(token));
          p.appendChild(wrap);
        }
        last = m.index + token.length;
      }
      if (last < line.length) p.appendChild(document.createTextNode(line.slice(last)));
      if (!p.childNodes.length) p.textContent = line;
      box.appendChild(p);
    }
    return box;
  }

  waiting(text = '⏳') {
    return el('div', 'sf-waiting', text);
  }

  timerLine(state) {
    return this.timerNode(state);
  }

  buildWaiting(state, text) {
    const box = el('div', 'tbl table secrethitler');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', `🗳 Election ${state.round}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);
    box.appendChild(this.boardNode(state));
    box.appendChild(this.placardsNode(state));
    box.appendChild(this.roleCard(state));
    box.appendChild(el('p', 'tbl-note', text));
    box.appendChild(this.waiting());
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- election phase ----------

  buildElection(state) {
    const box = el('div', 'tbl table secrethitler');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', `🗳 Election ${state.round}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);
    box.appendChild(this.boardNode(state));
    box.appendChild(this.placardsNode(state));
    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator' || !state.isAlive) {
      box.appendChild(el('p', 'tbl-note', 'You watch the election from the sidelines.'));
      box.appendChild(this.logList(state));
      return box;
    }

    if (state.presidentId === this.api.me) {
      const note = el('p', 'tbl-note');
      note.append(
        document.createTextNode('You are Presidential Candidate — '),
        el('span', 'sh-note-green', 'nominate a Chancellor'),
        document.createTextNode('. Discuss in chat first!'),
      );
      box.appendChild(note);
      const limited = new Set();
      if (state.lastChancellor) limited.add(state.lastChancellor);
      if (state.lastPresident && (state.players || []).filter((p) => !p.dead).length > 5) limited.add(state.lastPresident);
      box.appendChild(this.targetGrid(state, {
        tone: 'green',
        disabledIds: limited,
        disabledNote: 'term-limited',
        onPick: (id) => this.api.send('nominate', { target: id }),
      }));
    } else {
      box.appendChild(el('p', 'tbl-note', `${this.api.nameOf(state.presidentId) || 'The President'} is picking a Chancellor candidate. Lobby hard in chat.`));
      box.appendChild(this.waiting());
    }
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- vote phase ----------

  buildVote(state) {
    const box = el('div', 'tbl table secrethitler');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', 'Vote on the government'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);
    box.appendChild(this.boardNode(state));
    box.appendChild(this.placardsNode(state));
    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator' || !state.isAlive) {
      box.appendChild(el('p', 'tbl-note', 'A vote is running — you watch.'));
      box.appendChild(this.logList(state));
      return box;
    }

    const actions = el('div', 'tbl-actions');
    const ja = el('button', 'tbl-act-alt sh-vote-ja', 'Ja!');
    const nein = el('button', 'tbl-act-alt sh-vote-nein', 'Nein');
    ja.type = nein.type = 'button';
    if (state.myVote === 'ja') ja.classList.add('selected');
    if (state.myVote === 'nein') nein.classList.add('selected');
    ja.addEventListener('click', () => this.api.send('vote', { vote: 'ja' }));
    nein.addEventListener('click', () => this.api.send('vote', { vote: 'nein' }));
    actions.append(ja, nein);
    box.appendChild(actions);
    box.appendChild(el('p', 'tbl-note', state.myVote
      ? 'Ballot in — click the other card to change it.'
      : 'Ja elects the government; Nein (or silence, on a timer) rejects it. Majority Ja wins.'));

    const wrap = el('div', 'sf-voted sh-voted');
    wrap.appendChild(pipsRow(state.voted || [], this.lookups()));
    const living = (state.players || []).filter((p) => !p.dead).length;
    wrap.appendChild(el('span', 'tbl-ready-status', `${(state.voted || []).length}/${living} voted`));
    box.appendChild(wrap);
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- legislative session ----------

  tilesRow(tiles, onPick) {
    const row = el('div', 'sh-tiles');
    for (const tile of tiles || []) {
      const btn = el('button', 'sh-tile ' + (tile === 'L' ? 'liberal' : 'fascist'), tile === 'L' ? 'Liberal' : 'Fascist');
      btn.type = 'button';
      if (onPick) btn.addEventListener('click', () => onPick(tile));
      else btn.disabled = true;
      row.appendChild(btn);
    }
    return row;
  }

  buildLegislate(state) {
    const box = el('div', 'tbl table secrethitler');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '📜 Legislative session'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);
    box.appendChild(this.boardNode(state));
    box.appendChild(this.placardsNode(state));
    box.appendChild(this.roleCard(state));

    const step = state.step;
    const me = this.api.me;
    if (state.role === 'spectator' || !state.isAlive) {
      box.appendChild(el('p', 'tbl-note', 'The government legislates in secret — you watch.'));
      box.appendChild(this.logList(state));
      return box;
    }

    if (step === 'president') {
      if (state.presidentId === me) {
        box.appendChild(el('p', 'tbl-note', 'Your hand of 3 — click one to discard face-down. The Chancellor gets the other two.'));
        box.appendChild(this.tilesRow(state.hand, (tile) => this.api.send('discard', { tile })));
      } else {
        box.appendChild(el('p', 'tbl-note', 'The President is choosing a policy to discard…'));
        box.appendChild(this.waiting());
      }
    } else if (step === 'chancellor') {
      if (state.chancellorId === me) {
        box.appendChild(el('p', 'tbl-note', 'Your hand of 2 — click one to enact. The other is discarded in secret.'));
        box.appendChild(this.tilesRow(state.hand, (tile) => this.api.send('enact', { tile })));
        if (state.canVeto) {
          const actions = el('div', 'tbl-actions');
          const veto = el('button', 'tbl-act-alt', '🚫 Propose veto');
          veto.type = 'button';
          veto.addEventListener('click', () => this.api.send('veto'));
          actions.appendChild(veto);
          box.appendChild(actions);
          box.appendChild(el('p', 'tbl-note', 'A veto discards both policies — the President must agree, and it advances the election tracker.'));
        }
      } else {
        box.appendChild(el('p', 'tbl-note', 'The Chancellor is enacting a policy…'));
        box.appendChild(this.waiting());
      }
    } else if (step === 'vetoAnswer') {
      if (state.presidentId === me) {
        box.appendChild(el('p', 'tbl-note', 'The Chancellor proposed a veto — both policies would be discarded and the tracker advances.'));
        const actions = el('div', 'tbl-actions');
        const yes = el('button', 'tbl-act ja', 'Agree to veto');
        const no = el('button', 'tbl-act-alt nein', 'Refuse');
        yes.type = no.type = 'button';
        yes.addEventListener('click', () => this.api.send('vetoAnswer', { accept: true }));
        no.addEventListener('click', () => this.api.send('vetoAnswer', { accept: false }));
        actions.append(yes, no);
        box.appendChild(actions);
      } else {
        box.appendChild(el('p', 'tbl-note', 'The President is deciding on the veto…'));
        box.appendChild(this.waiting());
      }
    }
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- executive action ----------

  buildAction(state) {
    const box = el('div', 'tbl table secrethitler');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', `⚡ ${POWER_LABELS[state.power] || 'Executive action'}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);
    box.appendChild(this.boardNode(state));
    box.appendChild(this.placardsNode(state));
    box.appendChild(this.roleCard(state));

    const me = this.api.me;
    const isPresident = state.presidentId === me && state.role !== 'spectator' && state.isAlive;
    if (state.power === 'peek') {
      if (isPresident) {
        box.appendChild(el('p', 'tbl-note', 'The top three policies of the deck, in order — they go back on top untouched.'));
        box.appendChild(this.tilesRow(state.peek));
        const actions = el('div', 'tbl-actions');
        const done = el('button', 'tbl-act', 'Done — keep it to yourself (or lie)');
        done.type = 'button';
        done.addEventListener('click', () => this.api.send('peekDone'));
        actions.appendChild(done);
        box.appendChild(actions);
      } else {
        box.appendChild(el('p', 'tbl-note', 'The President is peeking at the deck…'));
        box.appendChild(this.waiting());
      }
    } else if (isPresident) {
      if (state.power === 'execute') {
        const note = el('p', 'tbl-note');
        note.append(
          el('span', 'sh-note-red', 'Kill a player'),
          document.createTextNode('. If it is Hitler, the Liberals win instantly.'),
        );
        box.appendChild(note);
      } else {
        box.appendChild(el('p', 'tbl-note', POWER_TIPS[state.power] || 'Pick a player.'));
      }
      box.appendChild(this.targetGrid(state, {
        tone: state.power === 'execute' ? 'red' : null,
        onPick: (id) => this.api.send('powerTarget', { target: id }),
      }));
    } else {
      box.appendChild(el('p', 'tbl-note', 'The President is using their power…'));
      box.appendChild(this.waiting());
    }
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const r = state.result || {};
    celebrate(r.winners, this.api.me, 'secrethitler');
    const box = el('div', 'tbl over secrethitler');
    const youWon = (r.winners || []).includes(this.api.me);
    const title = el('h2', 'tbl-title ' + (youWon ? 'win' : 'lose'));
    title.textContent = r.winner === 'fascist' ? '🔴 The Fascists win!' : '🎉 The Liberals win!';
    box.appendChild(title);

    const line = el('p', 'tbl-sub');
    const reasons = {
      policies: r.winner === 'fascist' ? 'Six Fascist policies enacted.' : 'Five Liberal policies enacted.',
      hitlerElected: 'Hitler was elected Chancellor.',
      hitlerKilled: 'Hitler was executed.',
      fled: 'Too many players left the game.',
    };
    line.textContent = reasons[r.reason] || '';
    box.appendChild(line);

    const lookups = this.lookups();
    const reveal = el('div', 'sf-reveal');
    reveal.appendChild(el('div', 'sf-kicker', 'Who was who:'));
    const grid = el('div', 'sf-roles');
    for (const [id, role] of Object.entries(r.roles || {})) {
      const chip = el('span', 'mf-reveal');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(id) || '#5b6474';
      chip.append(dot, el('span', 'sf-reveal-name', lookups.nameOf(id) || '?'), el('span', 'sf-role', role));
      grid.appendChild(chip);
    }
    reveal.appendChild(grid);
    box.appendChild(reveal);

    const winRow = el('div', 'sf-reveal-row');
    winRow.appendChild(el('span', 'sf-kicker', 'Winners:'));
    winRow.appendChild(pipsRow(r.winners || [], lookups));
    box.appendChild(winRow);

    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
