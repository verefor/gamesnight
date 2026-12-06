// Imp-poster client: Fake Artist on a shared canvas. Everyone but the
// impostor sees the secret word; on your turn you draw exactly ONE line
// (one continuous stroke) in your own player color — the canvas locks to it
// so every stroke is attributed. Releasing the line ends your turn; after
// two passes around the table the picture freezes and the table votes.
// The caught impostor gets one guess at the word to steal the win.
//
// The canvas engine is the shared drawing engine (drawcanvas.js): strokes
// stream as `gameEvent` broadcasts, full views only on turn/vote changes and
// join/resync. Strokes persist across the whole round — the picture builds
// up line by line.
import { el, pipsRow, selectControl, settingsScreen } from './shared.js';
import { DrawCanvas } from './drawcanvas.js';
import { celebrate } from '../celebrate.js';

export class ImpPosterUi extends DrawCanvas {
  constructor({ root, api }) {
    super({ root, api });
    this.state = null;
    this.pending = null;      // settings state parked while the user edits
    this._rendering = false;
    this._onBlur = () => {
      queueMicrotask(() => {
        if (this.pending && !this._rendering) this.render(this.pending);
      });
    };
    root.addEventListener('focusout', this._onBlur);
    this.timer = setInterval(() => this.tickTimer(), 500);

    this.shell = null;        // the live-phase shell, built once per session
    this.guessDraft = '';     // preserves in-progress typing across re-renders
    this.locked = false;      // true after endLine until the next view confirms
  }

  destroy() {
    clearInterval(this.timer);
    this.root.removeEventListener('focusout', this._onBlur);
    super.destroy();
    this.state = null;
    this.pending = null;
    this.shell = null;
    this.guessDraft = '';
    this.locked = false;
  }

  // ---------- render dispatch ----------

  render(state) {
    if (state.phase === 'settings') {
      this.renderSettings(state);
      return;
    }
    this.pending = null;
    if (state.phase === 'over') {
      this.renderOver(state);
      return;
    }
    // Live phases (drawing / vote / guess): the shell is built once and
    // updated in place so the canvas and its picture never flicker.
    if (!this.shell) this.buildShell();
    this.update(state);
  }

  // ---------- settings phase ----------

  renderSettings(state) {
    const ae = document.activeElement;
    if (!this._rendering && ae && this.root.contains(ae) &&
        (ae.tagName === 'INPUT' || ae.tagName === 'SELECT')) {
      this.pending = state;
      return;
    }
    this.pending = null;
    this._rendering = true;
    try {
      this.state = state;
      this.root.textContent = '';
      const s = state.settings;
      const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
      const rows = [
        { label: 'Time per line', control: selectControl([
          { v: 0, label: 'Off' }, { v: 20, label: '20 seconds' },
          { v: 30, label: '30 seconds' }, { v: 45, label: '45 seconds' },
          { v: 60, label: '60 seconds' }, { v: 90, label: '90 seconds' },
        ], s.lineSeconds, send('lineSeconds')) },
      ];
      this.root.appendChild(settingsScreen({
        title: '🕵️ Imp-poster — table settings',
        subtitle: 'Everyone gets the secret word except the impostor. Draw ONE line each, twice around the table, then vote out the fake.',
        rows,
        notes: [
          { title: 'How it plays', text: 'Every player sees the word — except one impostor, who must fake it. On your turn you draw a single line in your own color; the picture builds up stroke by stroke, and the colors show who drew what.' },
          { title: 'The vote', text: 'After everyone has drawn twice, vote on who the impostor is. Catch them and they get one guess at the word — a correct guess steals the win.' },
        ],
        ready: {
          ids: Object.keys(state.ready || {}),
          players: state.players,
          amReady: !!state.ready[this.api.me],
          onToggle: () => this.api.send('ready'),
          lookups: this.lookups(),
        },
      }));
    } finally {
      this._rendering = false;
    }
  }

  // ---------- results ----------

  renderOver(state) {
    this._rendering = true;
    try {
      this.state = state;
      this.root.textContent = '';
      this.shell = null; // a rematch rebuilds the live shell from scratch
      const r = state.result || {};
      celebrate(r.winners, this.api.me, 'imp-poster');
      const win = (r.winners || []).includes(this.api.me);
      const box = el('div', 'iposter over');
      const title = el('h2', 'gp-title ' + (win ? 'win' : 'lose'));
      title.textContent = r.impostorWon
        ? (r.impostorCaught ? '💀 Caught — but the impostor guessed it!' : '💀 The impostor got away')
        : '🎉 The impostor was caught!';
      box.appendChild(title);

      const line = el('p', 'ip-reason');
      line.textContent = REASON_TEXT(r);
      box.appendChild(line);

      const lookups = this.lookups();
      const words = el('div', 'im-words');
      const w = el('div', 'im-word-box');
      w.appendChild(el('div', 'sf-kicker', 'The word'));
      w.appendChild(el('div', 'im-word', r.word || '—'));
      words.appendChild(w);
      box.appendChild(words);

      const spyRow = el('div', 'sf-reveal-row');
      spyRow.appendChild(el('span', 'sf-kicker', 'The impostor:'));
      spyRow.appendChild(pipsRow([r.impostor].filter(Boolean), lookups));
      spyRow.appendChild(el('span', 'sf-reveal-name', this.api.nameOf(r.impostor) || '?'));
      box.appendChild(spyRow);

      const winRow = el('div', 'sf-reveal-row');
      winRow.appendChild(el('span', 'sf-kicker', r.impostorWon ? 'Winner (impostor):' : 'Winners (crew):'));
      winRow.appendChild(pipsRow(r.winners || [], lookups));
      box.appendChild(winRow);

      box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
      this.root.appendChild(box);
    } finally {
      this._rendering = false;
    }
  }

  // ---------- live shell ----------

  buildShell() {
    // The settings screen (or a stale view) may still be in the root when
    // the first live state arrives — clear it before appending the shell.
    this.root.textContent = '';
    const box = el('div', 'iposter play');
    const head = el('div', 'gp-head');
    head.appendChild(el('h2', 'gp-title', '🕵️ Imp-poster'));
    this.progressNode = el('span', 'gp-round');
    head.appendChild(this.progressNode);
    this.statusNode = el('span', 'gp-status');
    head.appendChild(this.statusNode);
    this.timerEl = el('span', 'tbl-timer gp-timer');
    head.appendChild(this.timerEl);
    box.appendChild(head);

    box.appendChild(this.buildCanvas());

    // Artist toolbar, locked to the player's own color: the picture's color
    // attribution IS the game, so swatches, eyedropper, fill and shapes are
    // hidden — brush only.
    this.buildToolbar();
    this.toolbar.classList.add('ip-toolbar');
    const row1 = this.toolbar.querySelector('.fd-row-tools');
    if (row1) row1.classList.add('hidden');
    this.dropBtn.classList.add('hidden');
    const undoBtn = this.toolbar.querySelector('.fd-undo');
    if (undoBtn) undoBtn.classList.add('hidden');
    for (const m of ['fill', 'line', 'square', 'circle']) {
      const b = this.modeBtns.get(m);
      if (b) b.classList.add('hidden');
    }
    box.appendChild(this.toolbar);

    // Role card: the word (crew) or the impostor card.
    this.roleNode = el('div');
    box.appendChild(this.roleNode);

    // Roster: who has drawn, who is drawing, who has votes.
    this.rosterNode = el('div', 'ip-roster');
    box.appendChild(this.rosterNode);

    // Phase action zone: waiting note / vote buttons / guess input.
    this.actionNode = el('div');
    box.appendChild(this.actionNode);

    box.appendChild(el('p', 'gp-hint',
      'Draw ONE continuous line on your turn — it ends the moment you let go. Your color marks your lines, so the impostor can\'t hide behind the brush.'));
    this.root.appendChild(box);
    this.shell = box;

    this.initCanvasEngine();
  }

  tickTimer() {
    if (!this.timerEl || !this.state?.deadline) return;
    const left = Math.max(0, Math.ceil((this.state.deadline - Date.now()) / 1000));
    this.timerEl.textContent = left > 0 ? `⏱ ${left}s` : '⏱ …';
  }

  lookups() {
    return { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
  }

  amDrawer(state = this.state) {
    return !!state && state.myTurn === true;
  }

  // ---------- live update ----------

  update(state) {
    this.state = state;
    if (state.phase !== 'drawing' || !state.myTurn) this.locked = false;
    this.syncStrokes(state);

    // Progress + status.
    if (state.phase === 'drawing') {
      this.progressNode.textContent = `Line ${state.lineIndex}/${state.lineTotal}`;
    } else {
      this.progressNode.textContent = state.phase === 'vote' ? 'The vote' : 'Last chance';
    }
    this.updateStatus(state);

    // Toolbar: only the current drawer, only while drawing.
    const showToolbar = state.phase === 'drawing' && this.amDrawer(state) && !this.locked;
    this.toolbar.classList.toggle('hidden', !showToolbar);
    if (showToolbar) {
      this.setTool({ color: this.api.colorOf(this.api.me) || this.tool.color });
      this.syncToolButtons();
    }

    this.renderRole(state);
    this.renderRoster(state);
    this.renderAction(state);
    this.redraw();
  }

  updateStatus(state) {
    let text = '';
    if (state.phase === 'drawing') {
      if (state.role === 'spectator') text = 'A round is running — you join the next one.';
      else if (this.amDrawer(state)) text = 'Your turn — draw ONE line, then you\'re done.';
      else text = `${this.api.nameOf(state.turn) || 'Someone'} is drawing…`;
    } else if (state.phase === 'vote') {
      text = state.role === 'spectator' ? 'A vote is running — spectators watch.' : 'Vote — who is the impostor?';
    } else if (state.phase === 'guess') {
      text = state.accused === this.api.me
        ? 'Caught! Name the crew\'s word to steal the win.'
        : `${this.api.nameOf(state.accused) || 'The impostor'} gets one guess at the word…`;
    }
    this.statusNode.textContent = text;
    this.statusNode.className = 'gp-status' +
      (this.amDrawer(state) && state.phase === 'drawing' ? ' drawing' : '');
  }

  // ---------- role card ----------

  renderRole(state) {
    const node = this.roleNode;
    node.textContent = '';
    if (state.role === 'spectator') {
      const card = el('div', 'im-card');
      card.appendChild(el('div', 'im-card-role', 'Spectator'));
      card.appendChild(el('p', 'im-card-sub', 'You joined mid-round — next game you get a word.'));
      node.appendChild(card);
      return;
    }
    if (state.role === 'impostor') {
      const card = el('div', 'im-card spy');
      card.appendChild(el('div', 'im-card-role', 'YOU ARE THE IMPOSTOR'));
      card.appendChild(el('div', 'im-card-kicker', 'You don\'t know the word'));
      card.appendChild(el('p', 'im-card-sub',
        'Everyone else can see it. Draw a line that fits in with whatever they\'re building — and remember the picture for your last-chance guess.'));
      node.appendChild(card);
      return;
    }
    const card = el('div', 'im-card crew');
    card.appendChild(el('div', 'im-card-kicker', 'The word is'));
    card.appendChild(el('div', 'im-card-word', state.word || '…'));
    card.appendChild(el('p', 'im-card-sub',
      'One of the players can\'t see it. Draw your line so the word takes shape — but not so clearly that the impostor gets it for free.'));
    node.appendChild(card);
  }

  // ---------- roster ----------

  renderRoster(state) {
    const node = this.rosterNode;
    node.textContent = '';
    const voting = state.phase === 'vote';
    for (const p of state.players || []) {
      const row = el('div', 'ip-row' + (p.id === this.api.me ? ' me' : ''));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(p.id) || '#5b6474';
      dot.title = this.api.nameOf(p.id) || 'Player';
      row.appendChild(dot);
      row.appendChild(el('span', 'ip-row-name', p.id === this.api.me ? 'You' : (this.api.nameOf(p.id) || '?')));
      if (state.phase === 'drawing' && state.turn === p.id) row.appendChild(el('span', 'gp-badge', '✏ drawing'));
      const goneN = (state.gone || {})[p.id] || 0;
      if (state.phase !== 'vote' && goneN >= 2) row.appendChild(el('span', 'gp-badge got', '✓✓ done'));
      else if (state.phase !== 'vote' && goneN === 1) row.appendChild(el('span', 'gp-badge half', '✓ once'));
      if (voting && (state.voted || []).includes(p.id)) row.appendChild(el('span', 'gp-badge', '✓ voted'));
      node.appendChild(row);
    }
    if (voting) {
      const wrap = el('div', 'sf-voted');
      wrap.appendChild(pipsRow(state.voted || [], this.lookups()));
      const count = (state.players || []).length;
      wrap.appendChild(el('span', 'tbl-ready-status', `${(state.voted || []).length}/${count} voted`));
      node.appendChild(wrap);
    }
  }

  // ---------- action zone ----------

  renderAction(state) {
    const node = this.actionNode;
    node.textContent = '';
    if (state.role === 'spectator') {
      node.appendChild(el('div', 'sf-waiting', '⏳'));
      return;
    }
    if (state.phase === 'drawing') {
      if (this.amDrawer(state)) {
        node.appendChild(el('p', 'tbl-note turn-note',
          'Draw one continuous line on the canvas. Lift the pointer and your turn ends.'));
      } else {
        node.appendChild(el('div', 'sf-waiting', '⏳'));
      }
      return;
    }
    if (state.phase === 'vote') {
      node.appendChild(this.buildVoteButtons(state));
      node.appendChild(el('p', 'im-hint',
        state.myVote
          ? 'Vote in — click another player to change it. A tie lets the impostor escape.'
          : 'Click the player you think the impostor is. Most votes catches them; a tie lets them escape.'));
      return;
    }
    if (state.phase === 'guess') {
      if (state.accused === this.api.me) {
        node.appendChild(this.guessInput());
        const actions = el('div', 'tbl-actions');
        const give = el('button', 'tbl-act-alt', 'Give up');
        give.type = 'button';
        give.addEventListener('click', () => this.api.send('giveUp'));
        actions.appendChild(give);
        node.appendChild(actions);
      } else {
        node.appendChild(el('div', 'sf-waiting', '⏳'));
      }
    }
  }

  buildVoteButtons(state) {
    const wrap = el('div', 'ip-vote-row');
    for (const p of state.players || []) {
      if (p.id === this.api.me) continue; // can't vote for yourself
      const btn = el('button', 'ip-vote' + (state.myVote === p.id ? ' selected' : ''));
      btn.type = 'button';
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(p.id) || '#5b6474';
      btn.append(dot, el('span', 'ip-vote-name', this.api.nameOf(p.id) || '?'));
      btn.addEventListener('click', () => this.api.send('vote', { suspect: p.id }));
      wrap.appendChild(btn);
    }
    return wrap;
  }

  guessInput() {
    const row = el('div', 'gp-guessrow');
    const input = el('input', 'gp-guess-input');
    input.type = 'text';
    input.maxLength = 40;
    input.autocomplete = 'off';
    input.placeholder = 'The crew\'s word…';
    input.setAttribute('aria-label', 'Your guess');
    input.value = this.guessDraft;
    const submit = () => {
      const word = input.value.trim();
      if (word.length < 2) return;
      this.guessDraft = '';
      this.api.send('guess', { word });
      input.value = '';
      input.disabled = true;
      btn.disabled = true;
    };
    input.addEventListener('input', () => {
      this.guessDraft = input.value;
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') submit(); });
    const btn = el('button', 'gp-guess-btn', 'Guess');
    btn.type = 'submit';
    btn.addEventListener('click', submit);
    row.append(input, btn);
    queueMicrotask(() => {
      input.focus();
      const end = input.value.length;
      input.setSelectionRange(end, end);
    });
    return row;
  }

  // ---------- drawing gate ----------

  // Only the current drawer may draw, only while their turn runs — and one
  // line per turn: after the pointer lifts, the turn is locked until the
  // server's next view confirms it moved on.
  canDraw() {
    return !!this.state && this.state.phase === 'drawing' && this.state.myTurn === true &&
      !this.locked && !!this.g;
  }

  // A released pointer ends the line — and with it the turn. The stroke's
  // final points flush before this (same ordered channel), so the server has
  // the whole line when endLine lands.
  onUp(e) {
    const wasLive = !!this.live;
    super.onUp(e);
    if (wasLive && this.canDraw()) {
      this.locked = true;
      this.api.send('endLine');
    }
  }

  // A cancelled drag (browser gesture took over) still ends the line — the
  // partial stroke stands, and the turn passes like a normal release.
  onCancel(e) {
    const wasLive = !!this.live && e.pointerId === this.pointerId;
    super.onCancel(e);
    if (wasLive) this.onUp(e);
  }

  // ---------- server events ----------

  onEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    this.onDrawEvent(ev); // canvas protocol (Free Draw's) — no other events
  }
}

function REASON_TEXT(r) {
  switch (r.reason) {
    case 'caught-right': return 'Caught red-handed — but the impostor named the word and stole the win.';
    case 'caught-wrong':
      return r.guess
        ? `The impostor guessed “${r.guess}” — wrong. The crew takes it.`
        : 'The impostor had no guess. The crew takes it.';
    case 'wrong': return 'The vote accused the wrong player — the impostor slips away.';
    case 'split': return 'The vote split — the impostor slips away.';
    case 'fled': return 'The impostor left — the crew wins by default.';
    default: return '';
  }
}
