// Bomber client UI. The server runs the simulation on a fixed tick and sends
// every player their view; this module only draws it and reports input.
// Blocks/players are plain DOM divs on a percentage-positioned board, so the
// board scales with the window and player circles glide via CSS transitions.
import { el } from './shared.js';
import { celebrate } from '../celebrate.js';

// WASD (plus arrows as a courtesy) — exactly what the round needs, nothing more.
const KEY_DIRS = {
  KeyW: 'up', ArrowUp: 'up',
  KeyS: 'down', ArrowDown: 'down',
  KeyA: 'left', ArrowLeft: 'left',
  KeyD: 'right', ArrowRight: 'right',
};

const POWER_LETTER = { bomb: 'B', flame: '🔥', speed: '⚡' };

export class BomberUi {
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
    this.held = []; // held directions, last pressed wins
    this.playerEls = new Map(); // id -> circle element
    this.gridKey = null;
    this.board = null;
    this.layers = null;
    this.status = null;
    this.timerEl = null;
    this.drawBtn = null;
    this.overlay = null;
    this._keydown = (e) => this.onKey(e, true);
    this._keyup = (e) => this.onKey(e, false);
    this._blur = () => this.clearHeld();
    document.addEventListener('keydown', this._keydown);
    document.addEventListener('keyup', this._keyup);
    window.addEventListener('blur', this._blur);
  }

  destroy() {
    document.removeEventListener('keydown', this._keydown);
    document.removeEventListener('keyup', this._keyup);
    window.removeEventListener('blur', this._blur);
    this.root.textContent = '';
    this.state = null;
    this.board = null;
    this.playerEls.clear();
  }

  render(state) {
    const fresh = !this.board || !this.state || this.state.phase !== state.phase;
    if (state.phase === 'over') {
      this.root.textContent = '';
      this.root.appendChild(this.buildOver(state));
      this.board = null;
      this.playerEls.clear();
      this.state = state;
      return;
    }
    if (fresh) this.buildShell(state);
    this.state = state;
    this.updateGrid(state);
    this.updateFx(state);
    this.updatePlayers(state);
    this.updateHeader(state);
  }

  // ---------- shell (built once per phase) ----------

  buildShell(state) {
    this.root.textContent = '';
    this.playerEls.clear();
    this.gridKey = null;

    const box = el('div', 'bomber');
    const head = el('div', 'bm-head');
    head.appendChild(el('h2', 'bm-title', '🧨 Bomber'));
    this.status = el('span', 'bm-status');
    head.appendChild(this.status);
    this.timerEl = el('span', 'bm-timer hidden');
    head.appendChild(this.timerEl);
    this.drawBtn = el('button', 'bm-draw-btn hidden');
    this.drawBtn.type = 'button';
    this.drawBtn.title = 'When everyone alive offers a draw, the round ends with no winner';
    this.drawBtn.addEventListener('click', () => this.api.send('draw'));
    head.appendChild(this.drawBtn);
    box.appendChild(head);

    const wrap = el('div', 'bm-boardwrap');
    this.board = el('div', 'bm-board');
    this.layers = {
      grid: el('div', 'bm-layer bm-grid'),
      fx: el('div', 'bm-layer bm-fx'),
      players: el('div', 'bm-layer bm-players'),
      overlay: el('div', 'bm-overlay hidden'),
    };
    this.overlay = el('span');
    this.layers.overlay.appendChild(this.overlay);
    this.board.append(this.layers.grid, this.layers.fx, this.layers.players, this.layers.overlay);
    wrap.appendChild(this.board);
    box.appendChild(wrap);
    box.appendChild(el('p', 'bm-hint', 'WASD move · Space drops a bomb · Soft blocks may hide power-ups'));
    this.root.appendChild(box);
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

  updateGrid(state) {
    const gridKey = state.grid.join('\n');
    if (gridKey === this.gridKey) return;
    this.gridKey = gridKey;
    const g = this.layers.grid;
    g.textContent = '';
    for (let y = 0; y < state.h; y++) {
      for (let x = 0; x < state.w; x++) {
        const ch = state.grid[y][x];
        const cls = ch === '#' ? 'hard' : ch === '*' ? 'soft' : 'floor' + ((x + y) % 2 ? ' alt' : '');
        g.appendChild(el('div', 'bm-cell ' + cls));
      }
    }
  }

  updateFx(state) {
    const fx = this.layers.fx;
    fx.textContent = '';
    for (const p of state.powerups) {
      const node = el('div', 'bm-power p-' + p.type, POWER_LETTER[p.type] || '?');
      node.title = p.type === 'bomb' ? 'Extra bomb' : p.type === 'flame' ? 'Bigger blast' : 'Speed up';
      this.place(node, p.x, p.y, state.w, state.h);
      fx.appendChild(node);
    }
    for (const b of state.bombs) {
      const node = el('div', 'bm-bomb');
      node.title = this.api.nameOf(b.owner) ? `${this.api.nameOf(b.owner)}'s bomb` : 'Bomb';
      this.place(node, b.x, b.y, state.w, state.h);
      fx.appendChild(node);
    }
    for (const f of state.flames) {
      const node = el('div', 'bm-flame');
      this.place(node, f.x, f.y, state.w, state.h);
      fx.appendChild(node);
    }
  }

  updatePlayers(state) {
    const layer = this.layers.players;
    const seen = new Set();
    for (const p of state.players) {
      seen.add(p.id);
      let node = this.playerEls.get(p.id);
      if (!node) {
        node = el('div', 'bm-player');
        node.style.background = this.api.colorOf(p.id) || '#8b93a3';
        node.title = this.api.nameOf(p.id) || 'Player';
        this.playerEls.set(p.id, node);
        layer.appendChild(node);
      }
      node.classList.toggle('me', p.id === this.api.me);
      node.classList.toggle('dead', !p.alive);
      this.place(node, p.x, p.y, state.w, state.h);
    }
    for (const [id, node] of this.playerEls) {
      if (!seen.has(id)) {
        node.remove();
        this.playerEls.delete(id);
      }
    }
  }

  updateHeader(state) {
    const me = state.players.find((p) => p.id === this.api.me);
    const spectating = !me && (state.spectators || []).includes(this.api.me);
    const alive = state.players.filter((p) => p.alive);
    const offers = state.drawOffers || [];
    let text;
    let cls = 'bm-status';
    if (state.phase === 'countdown') {
      text = `Starting in ${state.countdown}…`;
      this.overlay.textContent = state.countdown > 0 ? state.countdown : 'GO!';
      this.layers.overlay.classList.remove('hidden');
    } else {
      this.layers.overlay.classList.add('hidden');
      if (spectating) {
        text = 'Spectating — you join the next round.';
      } else if (me && !me.alive) {
        text = '💥 You blew up — watching until the round ends.';
      } else if (me) {
        text = `💣 ${me.bombs} · 🔥 ${me.range} · ⚡ ${me.speed}`;
      } else {
        text = '';
      }
      if (state.sudden) {
        text += ' ⚠ Walls closing in!';
        cls += ' danger';
      } else if (state.suddenIn !== null && state.suddenIn <= 20) {
        text += ` · Sudden death in ${state.suddenIn}s`;
      }
    }
    // Countdown to sudden death: ticks down from 2:00 all round, turns red
    // near the end, hides once the walls start closing in (status takes over).
    const showTimer = state.phase === 'play' && !state.sudden && state.suddenIn !== null;
    this.timerEl.classList.toggle('hidden', !showTimer);
    if (showTimer) {
      const s = state.suddenIn;
      this.timerEl.textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      this.timerEl.classList.toggle('urgent', s <= 20);
    }
    // Mutual draw offers appear once sudden death begins
    const showDraw = state.phase === 'play' && state.sudden && me && me.alive && alive.length >= 2;
    this.drawBtn.classList.toggle('hidden', !showDraw);
    if (showDraw) {
      const mine = offers.includes(this.api.me);
      this.drawBtn.textContent = mine
        ? `✓ Draw offered ${offers.length}/${alive.length}`
        : '🤝 Offer draw';
      this.drawBtn.classList.toggle('on', mine);
    }
    this.status.textContent = text;
    this.status.className = cls;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'bomber over');
    const result = state.result || { standings: [], winners: [], draw: false };
    celebrate(result.winners, this.api.me, 'bomber');
    const winnerNames = result.winners.map((id) => this.api.nameOf(id)).filter(Boolean);
    let title;
    let titleCls = '';
    if (result.draw) {
      title = '🤝 Draw — nobody wins';
      titleCls = 'lose';
    } else if (!result.winners.length) {
      title = '💥 Nobody survived';
      titleCls = 'lose';
    } else if (result.winners.includes(this.api.me)) {
      title = '🏆 You win!';
      titleCls = 'win';
    } else {
      title = `🏆 ${winnerNames.join(' & ')} win${result.winners.length > 1 ? '' : 's'}!`;
      titleCls = 'lose';
    }
    box.appendChild(el('h2', 'bm-title ' + titleCls, title));

    const list = el('ul', 'bm-standings');
    for (const e of result.standings) {
      const li = el('li', (result.winners.includes(e.id) || result.draw) && e.place === 1 ? 'winner' : '');
      li.appendChild(el('span', 'bm-place',
        e.place === 1 ? (result.draw ? '🤝' : '🥇') : e.place === 2 ? '🥈' : e.place === 3 ? '🥉' : `${e.place}.`));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(e.id) || '#5b6474';
      li.append(dot, el('span', 'bm-name', this.api.nameOf(e.id) || '?'));
      li.appendChild(el('span', 'bm-note',
        e.place === 1 ? (result.draw ? 'Agreed a draw' : 'Last player standing') : 'Blown up'));
      list.appendChild(li);
    }
    box.appendChild(list);
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }

  // ---------- input ----------

  onKey(e, down) {
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (down && !e.repeat) this.api.send('bomb');
      return;
    }
    const dir = KEY_DIRS[e.code];
    if (!dir) return;
    e.preventDefault();
    if (down) {
      if (e.repeat) return;
      this.held = this.held.filter((d) => d !== dir);
      this.held.push(dir);
      this.api.send('dir', { dir });
    } else {
      this.held = this.held.filter((d) => d !== dir);
      this.api.send('dir', { dir: this.held[this.held.length - 1] ?? null });
    }
  }

  clearHeld() {
    if (this.held.length === 0) return;
    this.held = [];
    this.api.send('dir', { dir: null });
  }
}
