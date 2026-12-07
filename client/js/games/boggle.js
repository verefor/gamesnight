// Boggle client UI. Renders the per-player view sent by the server: the shared
// grid, the receiver's own found words, other players as word counts, and the
// results with everyone's word lists. The client only ever sends tile paths —
// the server reads the word off the grid itself.
import { el, standingsList } from './shared.js';
import { celebrate } from '../celebrate.js';

const SIZE = 4;

// Same scoring table as the host side — display only.
function wordScore(word) {
  if (word.length <= 4) return 1;
  if (word.length === 5) return 2;
  if (word.length === 6) return 3;
  if (word.length === 7) return 5;
  return 11;
}

export class BoggleUi {
  // api: { me, nameOf(id), colorOf(id), send(action, data), showLobby() }
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
    this.path = []; // selected tile indexes, in click order
    this.gridKey = null;
    this.timer = setInterval(() => this.tickTimer(), 500);
  }

  render(state) {
    this.state = state;
    // Reset the in-progress word only when the round itself changed — a new
    // view from someone else's submit must not wipe your half-built word.
    const key = state.phase + '|' + (state.grid || []).join(',');
    if (key !== this.gridKey) {
      this.gridKey = key;
      this.path = [];
    }
    this.root.textContent = '';
    this.root.appendChild(state.phase === 'over' ? this.buildOver(state) : this.buildPlay(state));
    if (state.phase !== 'over') this.refreshWord();
  }

  destroy() {
    clearInterval(this.timer);
    this.root.textContent = '';
    this.state = null;
    this.path = null;
  }

  tickTimer() {
    const node = this.root.querySelector('.bg-timer');
    if (!node || !this.state?.deadline) return;
    const left = Math.max(0, Math.ceil((this.state.deadline - Date.now()) / 1000));
    node.textContent = left > 0 ? `⏱ ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : '⏱ …';
  }

  // Click a tile: adjacent to the last pick → extend the word; clicking the
  // last tile again undoes it; anything else is ignored.
  pick(i) {
    const idx = this.path.indexOf(i);
    if (idx !== -1) {
      if (idx === this.path.length - 1) {
        this.path.pop();
        this.refreshWord();
      }
      return;
    }
    if (this.path.length === 0 || adjacent(this.path[this.path.length - 1], i)) {
      this.path.push(i);
      this.refreshWord();
    }
  }

  currentWord() {
    return this.path.map((i) => this.state.grid[i] || '').join('');
  }

  refreshWord() {
    const grid = this.root.querySelector('.bg-grid');
    const word = this.root.querySelector('.bg-word');
    const submit = this.root.querySelector('.bg-act');
    if (!grid || !word || !submit) return;
    grid.querySelectorAll('.bg-cell').forEach((cell, i) => {
      const sel = this.path.includes(i);
      cell.classList.toggle('sel', sel);
      cell.classList.toggle('last', this.path[this.path.length - 1] === i);
    });
    word.textContent = '';
    for (const i of this.path) {
      const cell = this.state.grid[i];
      word.appendChild(el('span', 'tile', cell === 'QU' ? 'Qu' : cell));
    }
    if (this.path.length === 0) word.appendChild(el('span', 'bg-word-hint', 'Click adjacent tiles…'));
    submit.disabled = this.currentWord().length < 3;
  }

  submit() {
    if (this.path.length === 0) return;
    this.api.send('submit', { path: [...this.path] });
    this.path = [];
    this.refreshWord();
  }

  lookups() {
    return { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) };
  }

  buildPlay(state) {
    const box = el('div', 'boggle play');
    const head = el('div', 'bg-head');
    head.append(el('h2', 'bg-title', 'Boggle'), el('span', 'bg-timer', '⏱ …'));
    box.appendChild(head);
    box.appendChild(el('p', 'bg-sub', 'Spell words from adjacent tiles — no tile twice in one word. Longer words score more.'));

    const word = el('div', 'bg-word');
    box.appendChild(word);

    const grid = el('div', 'bg-grid');
    grid.setAttribute('aria-label', 'Boggle grid');
    state.grid.forEach((cell, i) => {
      const btn = el('button', 'bg-cell' + (cell === 'QU' ? ' q' : ''), cell === 'QU' ? 'Qu' : cell);
      btn.type = 'button';
      btn.addEventListener('click', () => this.pick(i));
      grid.appendChild(btn);
    });
    box.appendChild(grid);

    const actions = el('div', 'bg-actions');
    const clear = el('button', 'bg-act-alt', 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => {
      this.path = [];
      this.refreshWord();
    });
    const submit = el('button', 'bg-act', 'Submit word');
    submit.type = 'button';
    submit.disabled = true;
    submit.addEventListener('click', () => this.submit());
    actions.append(clear, submit);
    box.appendChild(actions);

    const found = el('div', 'bg-found');
    for (const w of state.found || []) {
      found.appendChild(el('span', 'bg-word-chip', `${w} +${wordScore(w)}`));
    }
    if ((state.found || []).length === 0) found.appendChild(el('span', 'bg-found-empty', 'No words yet — go!'));
    box.appendChild(found);

    box.appendChild(this.countsRow(state));
    return box;
  }

  countsRow(state) {
    const row = el('div', 'bg-counts');
    for (const c of state.counts || []) {
      const mine = c.id === this.api.me;
      const item = el('span', 'bg-count' + (mine ? ' me' : ''));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(c.id) || '#5b6474';
      dot.title = this.api.nameOf(c.id) || 'Player';
      const name = mine ? 'You' : (this.api.nameOf(c.id) || '?');
      item.append(dot, el('span', null, `${name}: ${c.n}`));
      row.appendChild(item);
    }
    return row;
  }

  buildOver(state) {
    const result = state.result || { entries: [], winners: [] };
    celebrate(result.winners, this.api.me, 'boggle');
    const win = result.winners.includes(this.api.me);
    const box = el('div', 'boggle over');
    const names = result.winners.map((id) => this.api.nameOf(id) || '?').join(' & ');
    box.appendChild(el('h2', 'bg-title ' + (names ? 'win' : 'lose'), names ? `🏆 ${names}` : "Time's up!"));
    box.appendChild(el('p', 'bg-sub', win ? 'You found the top words!' : 'All words revealed — shared words score nothing.'));

    // Score rows (place medal, pip, name, score) — the shared standings list.
    box.appendChild(standingsList({
      entries: result.entries.map((e) => ({ ...e, chips: e.score })),
      winners: result.winners,
      lookups: this.lookups(),
      unit: 'pts',
    }));

    // Everyone's word lists: duplicates struck through with their 0 score.
    const lists = el('div', 'bg-results');
    for (const entry of result.entries) {
      const row = el('div', 'bg-result-row' + (result.winners.includes(entry.id) ? ' winner' : ''));
      const head = el('div', 'bg-result-head');
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(entry.id) || '#5b6474';
      head.append(dot, el('span', 'bg-name', this.api.nameOf(entry.id) || '?'));
      if (entry.words.length === 0) head.appendChild(el('span', 'bg-none', 'no words'));
      row.appendChild(head);
      const words = el('div', 'bg-result-words');
      for (const w of entry.words) {
        words.appendChild(el('span', 'bg-word-chip' + (w.dup ? ' dup' : ''), `${w.word} +${w.score}`));
      }
      row.appendChild(words);
      lists.appendChild(row);
    }
    box.appendChild(lists);
    box.appendChild(el('p', 'bg-hint', 'Vote below on what happens next.'));
    return box;
  }
}

function adjacent(a, b) {
  const ax = a % SIZE;
  const ay = Math.floor(a / SIZE);
  const bx = b % SIZE;
  const by = Math.floor(b / SIZE);
  return a !== b && Math.abs(ax - bx) <= 1 && Math.abs(ay - by) <= 1;
}
