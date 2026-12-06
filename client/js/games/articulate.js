// Art-iculate client: skribbl-style drawing & guessing. One player draws a
// secret word on a live canvas; everyone else types guesses. Guesses, "close!"
// nudges, correct-guess banners and hint letters arrive as `gameEvent`
// broadcasts; full views only arrive on actions that change visible state
// (settings, word picked, correct guess, turn end) and on join/resync.
//
// The canvas engine is the shared drawing engine (drawcanvas.js) — restricted
// to the artist while their turn runs. Every turn bumps `turnId`, which wipes
// the canvas for everyone.
import { el, selectControl, settingsScreen, standingsList, wordDisplay } from './shared.js';
import { DrawCanvas } from './drawcanvas.js';
import { celebrate } from '../celebrate.js';

const FEED_MAX = 40;

export class ArticulateUi extends DrawCanvas {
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

    this.canvasTurn = null; // turnId the canvas currently shows
    this.feed = [];         // guess-feed entries, newest last
    this.shell = null;      // the live-phase shell, built once per session
  }

  destroy() {
    clearInterval(this.timer);
    this.root.removeEventListener('focusout', this._onBlur);
    super.destroy();
    this.state = null;
    this.pending = null;
    this.feed = [];
    this.shell = null;
    this.canvasTurn = null;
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
    // Live phases (choosing / drawing / turnEnd): the shell is built once and
    // updated in place so the canvas, feed and input never flicker.
    if (!this.shell) this.buildShell();
    this.update(state);
  }

  // ---------- settings phase ----------

  renderSettings(state) {
    // Park incoming states while the user is editing a control (same trick as
    // the table games) — a re-render would otherwise rebuild under them.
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
        { label: 'Draw time', control: selectControl(
          [30, 40, 60, 80, 100, 120, 150, 180].map((v) => ({ v, label: `${v} seconds` })), s.drawTime, send('drawTime')) },
        { label: 'Rounds', control: selectControl(
          [1, 2, 3, 4, 5, 6, 7, 8].map((v) => ({ v, label: v === 1 ? '1 round' : `${v} rounds` })), s.rounds, send('rounds')) },
        { label: 'Words to pick from', control: selectControl(
          [1, 2, 3, 4, 5].map((v) => ({ v, label: String(v) })), s.choices, send('choices')) },
        { label: 'Hints shown', control: selectControl(
          [0, 1, 2, 3, 4, 5].map((v) => ({ v, label: v === 0 ? 'None' : v === 1 ? '1 letter' : `${v} letters` })), s.hints, send('hints')) },
      ];
      this.root.appendChild(settingsScreen({
        title: '🖼 Art-iculate — settings',
        subtitle: 'Take turns drawing a secret word while everyone guesses. Anyone can tweak; the game starts when everyone is ready.',
        rows,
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
      const result = state.result || { entries: [], winners: [] };
      celebrate(result.winners, this.api.me, 'articulate');
      const win = result.winners.includes(this.api.me);
      const names = result.winners.map((id) => this.api.nameOf(id) || '?').join(' & ');
      const box = el('div', 'articulate over');
      box.appendChild(el('h2', 'gp-title ' + (names ? 'win' : 'lose'), names ? `🏆 ${names}` : 'Game over!'));
      box.appendChild(el('p', 'gp-sub', win ? 'You guessed your way to the top!' : 'All pictures drawn — most points wins.'));
      box.appendChild(standingsList({
        entries: result.entries,
        winners: result.winners,
        lookups: this.lookups(),
        unit: 'pts',
      }));
      box.appendChild(el('p', 'gp-hint', 'Vote below on what happens next.'));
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
    const box = el('div', 'articulate play');
    const head = el('div', 'gp-head');
    head.appendChild(el('h2', 'gp-title', '🖼 Art-iculate'));
    this.roundNode = el('span', 'gp-round');
    head.appendChild(this.roundNode);
    this.statusNode = el('span', 'gp-status');
    head.appendChild(this.statusNode);
    head.appendChild(this.timerNode());
    box.appendChild(head);

    box.appendChild(this.buildCanvas());

    // Artist toolbar (hidden unless it is your turn to draw).
    this.buildToolbar();
    box.appendChild(this.toolbar);

    // Word display + word choices + guess input.
    const wordRow = el('div', 'gp-wordrow');
    this.choicesNode = el('div', 'gp-choices');
    wordRow.appendChild(this.choicesNode);
    this.wordNode = el('div', 'gp-word');
    wordRow.appendChild(this.wordNode);
    this.gainsNode = el('div', 'gp-gains');
    wordRow.appendChild(this.gainsNode);
    this.guessForm = el('form', 'gp-guessrow');
    this.guessInput = el('input', 'gp-guess-input');
    this.guessInput.type = 'text';
    this.guessInput.maxLength = '40';
    this.guessInput.autocomplete = 'off';
    this.guessInput.placeholder = 'Type your guess…';
    this.guessInput.setAttribute('aria-label', 'Your guess');
    const guessBtn = el('button', 'gp-guess-btn', 'Guess');
    guessBtn.type = 'submit';
    this.guessForm.append(this.guessInput, guessBtn);
    this.guessForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.guessInput.value.trim();
      if (!text) return;
      this.api.send('guess', { text });
      this.guessInput.value = '';
      this.guessInput.focus();
    });
    wordRow.appendChild(this.guessForm);
    box.appendChild(wordRow);

    // Guess feed + score strip.
    this.feedNode = el('div', 'gp-feed');
    this.feedNode.setAttribute('aria-live', 'polite');
    box.appendChild(this.feedNode);
    this.scoresNode = el('div', 'gp-scores');
    box.appendChild(this.scoresNode);

    box.appendChild(el('p', 'gp-hint',
      'Guesses live here while the artist draws — first correct guess scores the most, later ones score less, and the artist earns the average of their guessers.'));

    this.root.appendChild(box);
    this.shell = box;

    this.initCanvasEngine();
  }

  timerNode() {
    const node = el('span', 'tbl-timer gp-timer');
    return node;
  }

  tickTimer() {
    const node = this.root.querySelector('.tbl-timer');
    if (!node || !this.state?.deadline) return;
    const left = Math.max(0, Math.ceil((this.state.deadline - Date.now()) / 1000));
    node.textContent = left > 0 ? `⏱ ${left}s` : '⏱ …';
  }

  lookups() {
    return { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
  }

  amDrawer(state = this.state) {
    return !!state && state.drawer === this.api.me;
  }

  // ---------- live update ----------

  update(state) {
    const prevTurn = this.canvasTurn;
    this.state = state;
    if (state.turnId !== prevTurn) {
      // New turn: wipe the canvas mirror, the feed and the undo stamps.
      this.canvasTurn = state.turnId;
      this.strokes = [];
      this.byId.clear();
      this.seqSeen = 0;
      this.seq = 0;
      this.feed = [];
      this.renderFeed();
    }
    this.syncStrokes(state);

    // Header.
    const roundTxt = state.rounds > 0 ? `Round ${state.round}/${state.rounds}` : `Round ${state.round}`;
    this.roundNode.textContent = roundTxt;
    this.updateStatus(state);

    // Toolbar: only the artist, only while drawing.
    const showToolbar = state.phase === 'drawing' && this.amDrawer(state);
    this.toolbar.classList.toggle('hidden', !showToolbar);
    if (showToolbar) this.syncToolButtons();

    // Word choices (the artist picks one while everyone waits).
    this.choicesNode.textContent = '';
    if (state.phase === 'choosing' && this.amDrawer(state) && Array.isArray(state.choices)) {
      for (const word of state.choices) {
        const b = el('button', 'gp-choice', word);
        b.type = 'button';
        b.addEventListener('click', () => this.api.send('pickWord', { word }));
        this.choicesNode.appendChild(b);
      }
    }

    // Word display.
    this.wordNode.textContent = '';
    if (state.word) {
      this.wordNode.appendChild(wordDisplay(state.word));
    } else if (state.phase === 'drawing' || state.phase === 'turnEnd') {
      this.wordNode.appendChild(wordDisplay(state.masked || ''));
    }

    // Turn-end gains: who scored what this picture.
    this.gainsNode.textContent = '';
    if (state.phase === 'turnEnd' && state.gains) {
      const rows = Object.entries(state.gains)
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      for (const [id, pts] of rows) {
        const li = el('li', 'gp-gain');
        const dot = el('span', 'pip');
        dot.style.background = this.api.colorOf(id) || '#5b6474';
        dot.title = this.api.nameOf(id) || 'Player';
        li.append(dot,
          el('span', 'gp-gain-name', id === this.api.me ? 'You' : (this.api.nameOf(id) || '?')),
          el('span', 'gp-gain-pts', `+${pts}`));
        this.gainsNode.appendChild(li);
      }
    }

    // Guess input: guessers while drawing, until they got the word.
    const canGuess = state.phase === 'drawing' && !this.amDrawer(state) && !state.word;
    this.guessForm.classList.toggle('hidden', !canGuess);
    if (canGuess) {
      this.guessInput.disabled = false;
      this.guessInput.placeholder = 'Type your guess…';
    }

    // Scores strip.
    this.renderScores(state);
    this.redraw();
  }

  updateStatus(state) {
    const name = this.api.nameOf(state.drawer) || 'Someone';
    let text = '';
    if (state.phase === 'choosing') {
      text = this.amDrawer(state) ? 'Pick a word to draw!' : `${name} is choosing a word…`;
    } else if (state.phase === 'drawing') {
      if (this.amDrawer(state)) text = 'Draw the word — no letters, no numbers!';
      else if (state.word) text = '🎉 You got it! Watch the others guess.';
      else text = 'Guess the word!';
    } else if (state.phase === 'turnEnd') {
      text = 'The word is revealed — next artist up soon…';
    }
    this.statusNode.textContent = text;
    this.statusNode.className = 'gp-status' +
      (this.amDrawer(state) && state.phase === 'drawing' ? ' drawing' : '');
  }

  renderScores(state) {
    this.scoresNode.textContent = '';
    const entries = Object.entries(state.scores || {})
      .map(([id, score]) => ({ id, score }))
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    const guessed = new Set(state.guessedIds || []);
    for (const e of entries) {
      const row = el('span', 'gp-score' + (e.id === this.api.me ? ' me' : ''));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(e.id) || '#5b6474';
      dot.title = this.api.nameOf(e.id) || 'Player';
      row.appendChild(dot);
      row.appendChild(el('span', 'gp-score-name', e.id === this.api.me ? 'You' : (this.api.nameOf(e.id) || '?')));
      if (e.id === state.drawer) row.appendChild(el('span', 'gp-badge', '✏ drawing'));
      if (guessed.has(e.id) && state.phase === 'drawing') row.appendChild(el('span', 'gp-badge got', '✓'));
      row.appendChild(el('span', 'gp-score-pts', String(e.score)));
      this.scoresNode.appendChild(row);
    }
  }

  // ---------- guess feed ----------

  renderFeed() {
    this.feedNode.textContent = '';
    for (const f of this.feed) this.feedNode.appendChild(this.feedRow(f));
  }

  feedRow(f) {
    const row = el('div', 'gp-feed-row' + (f.cls ? ' ' + f.cls : ''));
    const dot = el('span', 'pip');
    dot.style.background = this.api.colorOf(f.id) || '#5b6474';
    row.appendChild(dot);
    row.appendChild(el('span', 'gp-feed-name', this.api.nameOf(f.id) || f.name || '?'));
    if (f.text !== undefined) row.appendChild(el('span', 'gp-feed-text', f.text));
    if (f.label) row.appendChild(el('span', 'gp-feed-label', f.label));
    return row;
  }

  pushFeed(entry) {
    this.feed.push(entry);
    if (this.feed.length > FEED_MAX) this.feed.splice(0, this.feed.length - FEED_MAX);
    this.feedNode.appendChild(this.feedRow(entry));
    while (this.feedNode.children.length > FEED_MAX) this.feedNode.firstChild.remove();
    this.feedNode.scrollTop = this.feedNode.scrollHeight;
  }

  // ---------- drawing gate ----------

  // Only the artist may draw, and only while the turn is running.
  canDraw() {
    return !!this.state && this.state.phase === 'drawing' && this.amDrawer() && !!this.g;
  }

  // ---------- server events ----------

  onEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (this.onDrawEvent(ev)) return; // canvas protocol (Free Draw's)
    switch (ev.type) {
      // guessing
      case 'guessed':
        this.pushFeed({ id: ev.id, name: ev.name, text: ev.text });
        break;
      case 'close':
        this.pushFeed({ id: ev.id, name: ev.name, label: 'is close!', cls: 'close' });
        break;
      case 'correct':
        this.pushFeed({ id: ev.id, name: ev.name, label: `guessed the word! +${ev.pts}`, cls: 'correct' });
        if (this.state) {
          this.state.guessedIds = [...(this.state.guessedIds || []), ev.id];
          if (ev.id === this.api.me) this.state.word = undefined; // the view refresh brings the real word
          this.renderScores(this.state);
        }
        break;
      case 'hint':
        if (this.state && !this.amDrawer() && !this.state.word) {
          this.state.masked = ev.masked;
          this.wordNode.textContent = '';
          this.wordNode.appendChild(wordDisplay(ev.masked || ''));
        }
        break;
      default:
        break;
    }
  }
}
