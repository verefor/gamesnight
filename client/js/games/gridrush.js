// Grid Rush client UI. The server runs the simulation on a fixed tick and
// sends every player their view; this module only draws it and reports clicks.
// The board is plain DOM cells on a percentage-positioned layer, so it scales
// with the window. Remote players' shared cursors stay visible over the board
// — pointing is part of the game.
import { el } from './shared.js';
import { celebrate } from '../celebrate.js';

// Mirrors the server's tile lifetimes (ticks): used to fade tiles as they decay.
const TILE_LIFE = { 1: 32, 3: 24 };

export class GridRushUi {
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
    this.board = null;
    this.layers = null;
    this.status = null;
    this.timerEl = null;
    this.overlay = null;
    this.seenClaims = new Set(); // tile ids already popped (+N) on screen
  }

  destroy() {
    this.root.textContent = '';
    this.state = null;
    this.board = null;
    this.layers = null;
    this.seenClaims.clear();
  }

  render(state) {
    if (state.phase === 'over') {
      this.root.textContent = '';
      this.root.appendChild(this.buildOver(state));
      this.board = null;
      this.layers = null;
      this.state = state;
      return;
    }
    const fresh = !this.board || !this.state || this.state.phase !== state.phase;
    if (fresh) this.buildShell(state);
    this.state = state;
    this.updateTiles(state);
    this.updateFx(state);
    this.updateHeader(state);
  }

  // ---------- shell (built once per phase) ----------

  buildShell(state) {
    this.root.textContent = '';
    this.seenClaims.clear();

    const box = el('div', 'gridrush');
    const head = el('div', 'gr-head');
    head.appendChild(el('h2', 'gr-title', '⚡ Grid Rush'));
    this.status = el('span', 'gr-status');
    head.appendChild(this.status);
    this.timerEl = el('span', 'gr-timer hidden');
    head.appendChild(this.timerEl);
    box.appendChild(head);

    const wrap = el('div', 'gr-boardwrap');
    this.board = el('div', 'gr-board');
    this.layers = {
      grid: el('div', 'gr-layer gr-grid'),
      tiles: el('div', 'gr-layer gr-tiles'),
      fx: el('div', 'gr-layer gr-fx'),
      overlay: el('div', 'gr-overlay hidden'),
    };
    this.overlay = el('span');
    this.layers.overlay.appendChild(this.overlay);
    this.board.append(this.layers.grid, this.layers.tiles, this.layers.fx, this.layers.overlay);
    // One delegated press handler on the board, hit-testing the grid by
    // coordinates: immune to the 10 Hz tile rebuilds and fires on press, not
    // on release. The server no-ops dark tiles for free.
    this.board.addEventListener('pointerdown', (e) => this.onBoardPress(e));
    wrap.appendChild(this.board);
    box.appendChild(wrap);
    box.appendChild(el('p', 'gr-hint',
      'Click glowing tiles before they fade — gold tiles are worth 3 · missed clicks cost nothing'));
    this.root.appendChild(box);

    for (let i = 0; i < state.w * state.h; i++) {
      const x = i % state.w;
      const y = Math.floor(i / state.w);
      this.layers.grid.appendChild(el('div', 'gr-cell' + ((x + y) % 2 ? ' alt' : '')));
    }
  }

  pct(v, n) {
    return (v * 100) / n + '%';
  }

  place(node, x, y, w, h) {
    node.style.left = this.pct(x, w);
    node.style.top = this.pct(y, h);
    node.style.width = this.pct(1, w);
    node.style.height = this.pct(1, h);
  }

  // ---------- board layers ----------

  onBoardPress(e) {
    if (!this.state || this.state.phase !== 'play') return;
    const rect = this.board.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = Math.floor(((e.clientX - rect.left) / rect.width) * this.state.w);
    const y = Math.floor(((e.clientY - rect.top) / rect.height) * this.state.h);
    if (x < 0 || y < 0 || x >= this.state.w || y >= this.state.h) return;
    this.api.send('claim', { x, y });
  }

  updateTiles(state) {
    const layer = this.layers.tiles;
    layer.textContent = '';
    for (const t of state.tiles) {
      const max = TILE_LIFE[t.v] || 32;
      const node = el('div', 'gr-tile' + (t.v === 3 ? ' gold' : ''));
      node.title = t.v === 3 ? 'Gold tile — worth 3 points!' : 'Tile — worth 1 point';
      node.style.opacity = String(Math.max(0.15, Math.min(1, t.ttl / max)));
      this.place(node, t.x, t.y, state.w, state.h);
      layer.appendChild(node);
    }
  }

  updateFx(state) {
    const fx = this.layers.fx;
    for (const c of state.claims || []) {
      if (this.seenClaims.has(c.n)) continue;
      this.seenClaims.add(c.n);
      if (this.seenClaims.size > 200) {
        // Keep the seen-set bounded on long sessions.
        for (const n of state.claims.slice(0, Math.max(0, state.claims.length - 12))) {
          this.seenClaims.delete(n);
        }
      }
      const pop = el('div', 'gr-pop', `+${c.v}`);
      pop.style.background = this.api.colorOf(c.id) || '#8b93a3';
      pop.title = this.api.nameOf(c.id) ? `${this.api.nameOf(c.id)} +${c.v}` : `+${c.v}`;
      this.place(pop, c.x, c.y, state.w, state.h);
      pop.addEventListener('animationend', () => pop.remove());
      fx.appendChild(pop);
    }
  }

  updateHeader(state) {
    const spectating = !state.you && (state.spectators || []).includes(this.api.me);
    let text;
    let cls = 'gr-status';
    if (state.phase === 'countdown') {
      text = 'Get your clicking finger ready…';
      this.overlay.textContent = state.countdown > 0 ? state.countdown : 'GO!';
      this.layers.overlay.classList.remove('hidden');
    } else {
      this.layers.overlay.classList.add('hidden');
      if (spectating) {
        text = 'Spectating — you join the next round.';
      } else if (state.you) {
        text = `You: ${state.you.points} pts · ${state.you.claims} tile${state.you.claims === 1 ? '' : 's'}`;
      } else {
        text = '';
      }
      const lead = (state.scores || [])[0];
      if (lead && lead.points > 0) {
        const leadName = this.api.nameOf(lead.id) || '?';
        text += ` · Lead: ${leadName} ${lead.points}`;
      }
    }
    const showTimer = state.phase === 'play' && state.timeLeft !== null;
    this.timerEl.classList.toggle('hidden', !showTimer);
    if (showTimer) {
      const s = state.timeLeft;
      this.timerEl.textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      this.timerEl.classList.toggle('urgent', s <= 10);
    }
    this.status.textContent = text;
    this.status.className = cls;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'gridrush over');
    const result = state.result || { standings: [], winners: [] };
    celebrate(result.winners, this.api.me, 'gridrush');
    const winnerNames = result.winners.map((id) => this.api.nameOf(id)).filter(Boolean);
    let title;
    let titleCls = '';
    if (!result.winners.length) {
      title = '💤 Nobody scored';
      titleCls = 'lose';
    } else if (result.winners.includes(this.api.me)) {
      title = '🏆 You win!';
      titleCls = 'win';
    } else {
      title = `🏆 ${winnerNames.join(' & ')} win${result.winners.length > 1 ? '' : 's'}!`;
      titleCls = 'lose';
    }
    box.appendChild(el('h2', 'gr-title ' + titleCls, title));

    const list = el('ul', 'gr-standings');
    for (const e of result.standings) {
      const li = el('li', result.winners.includes(e.id) && e.place === 1 ? 'winner' : '');
      li.appendChild(el('span', 'gr-place',
        e.place === 1 ? '🥇' : e.place === 2 ? '🥈' : e.place === 3 ? '🥉' : `${e.place}.`));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(e.id) || '#5b6474';
      li.append(dot, el('span', 'gr-name', this.api.nameOf(e.id) || '?'));
      li.appendChild(el('span', 'gr-note',
        `${e.points} point${e.points === 1 ? '' : 's'} · ${e.claims} tile${e.claims === 1 ? '' : 's'}`));
      list.appendChild(li);
    }
    box.appendChild(list);
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
