// Dodgeball client UI. The host runs the whole simulation on a fixed tick and
// sends every player their view; this module only draws it and reports input.
// Input is the pointer itself: cursor moves stream through the ordinary cursor
// relay (main.js keeps it alive for this game) and clicks send `throw` — the
// host aims the ball from its own cursor history.
//
// The board is plain DOM on a percentage-positioned layer so it scales with
// the window. Remote avatars and balls glide via CSS transitions; your own
// avatar tracks the pointer instantly and is clamped to your half locally
// (the host clamps the authoritative position the same way).
import { el, selectControl, settingsScreen } from './shared.js';
import { celebrate } from '../celebrate.js';

const TEAM_NAME = ['West', 'East']; // mirror of the host engine's court sides
const OVER_DELAY_MS = 1200; // the final board stays up briefly before the result screen

export class DodgeballUi {
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
    this.board = null;
    this.layers = null;
    this.avatarEls = new Map(); // id -> avatar element
    this.ballEls = new Map();   // ball n -> ball element
    this.seenEvents = new Set();
    this.selfPos = null;        // local pointer position, clamped to own half
    this.status = null;
    this.timerEl = null;
    this.overlay = null;
    this.overTimer = null;
  }

  clearOverDelay() {
    if (this.overTimer) clearTimeout(this.overTimer);
    this.overTimer = null;
  }

  destroy() {
    this.clearOverDelay();
    this.root.textContent = '';
    this.state = null;
    this.board = null;
    this.layers = null;
    this.avatarEls.clear();
    this.ballEls.clear();
    this.seenEvents.clear();
    this.selfPos = null;
  }

  render(state) {
    if (state.phase === 'settings') {
      this.clearOverDelay();
      this.root.textContent = '';
      this.root.appendChild(this.buildSettings(state));
      this.board = null;
      this.avatarEls.clear();
      this.ballEls.clear();
      this.state = state;
      return;
    }
    if (state.phase === 'over') {
      // The final board holds for a beat so the last knockout is seen before
      // the result screen replaces it. With no board (reload into the result)
      // the result screen shows immediately.
      if (this.board && !this.overTimer) {
        this.state = state;
        this.updateAvatars(state);
        this.updateBalls(state);
        this.updateFx(state);
        this.updateHeader(state);
        this.overTimer = setTimeout(() => {
          this.overTimer = null;
          this.root.textContent = '';
          this.root.appendChild(this.buildOver(this.state));
          this.board = null;
          this.avatarEls.clear();
          this.ballEls.clear();
        }, OVER_DELAY_MS);
        return;
      }
      if (this.overTimer) return; // delay running — the board stays as it is
      this.root.textContent = '';
      this.root.appendChild(this.buildOver(state));
      this.board = null;
      this.avatarEls.clear();
      this.ballEls.clear();
      this.state = state;
      return;
    }
    const fresh = !this.board || !this.state || this.state.phase !== state.phase;
    if (fresh) this.buildShell(state);
    this.state = state;
    this.updateAvatars(state);
    this.updateBalls(state);
    this.updateFx(state);
    this.updateHeader(state);
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      {
        label: 'Friendly fire',
        control: selectControl([
          { v: 'off', label: 'Off — teammates are safe' },
          { v: 'on', label: 'On — teammates can be hit' },
        ], state.settings.friendlyFire ? 'on' : 'off', send('friendlyFire')),
      },
    ];
    return settingsScreen({
      title: '🤾 Dodgeball — court settings',
      subtitle: 'Anyone can tweak the court. The countdown starts once everyone is ready.',
      rows,
      notes: [
        {
          title: 'How to play',
          text:
            'Your cursor is your player, confined to your own half. Glide over a ball to grab it, then click to throw it along your movement. A flying ball knocks out anyone it touches — teammates too when friendly fire is on. Your own ricochet can always knock you out.',
        },
      ],
      ready: {
        ids: Object.keys(state.ready || {}),
        players: state.players,
        amReady: !!(state.ready && state.ready[this.api.me]),
        onToggle: () => this.api.send('ready'),
        lookups: { colorOf: (id) => this.api.colorOf(id), nameOf: (id) => this.api.nameOf(id) },
      },
    });
  }

  // ---------- shell (built once per phase) ----------

  buildShell(state) {
    this.clearOverDelay();
    this.root.textContent = '';
    this.seenEvents.clear();
    this.avatarEls.clear();
    this.ballEls.clear();
    this.selfPos = null;

    const box = el('div', 'dodge');
    const head = el('div', 'gr-head');
    head.appendChild(el('h2', 'gr-title', '🤾 Dodgeball'));
    this.status = el('span', 'gr-status');
    head.appendChild(this.status);
    this.timerEl = el('span', 'gr-timer hidden');
    head.appendChild(this.timerEl);
    box.appendChild(head);

    const wrap = el('div', 'gr-boardwrap');
    this.board = el('div', 'gr-board dodge-board');
    this.layers = {
      court: el('div', 'gr-layer dodge-court'),
      avatars: el('div', 'gr-layer dodge-avatars'),
      balls: el('div', 'gr-layer dodge-balls'),
      fx: el('div', 'gr-layer gr-fx'),
      overlay: el('div', 'gr-overlay hidden'),
    };
    this.overlay = el('span');
    this.layers.overlay.appendChild(this.overlay);
    this.layers.court.append(
      el('div', 'dodge-half left'),
      el('div', 'dodge-half right'),
      el('div', 'dodge-line'),
    );
    this.board.append(this.layers.court, this.layers.avatars, this.layers.balls, this.layers.fx, this.layers.overlay);
    this.board.addEventListener('pointermove', (e) => this.onPointerMove(e));
    this.board.addEventListener('pointerdown', (e) => this.onPointerDown(e));
    wrap.appendChild(this.board);
    box.appendChild(wrap);
    box.appendChild(el('p', 'gr-hint',
      'Your cursor is your player — glide over a ball to grab it · click to throw where you move · dodge everything else'));
    this.root.appendChild(box);
  }

  pct(v, n) {
    return (v * 100) / n + '%';
  }

  clampX(team, x) {
    const min = team === 0 ? 0.4 : 7.4;
    const max = team === 0 ? 6.6 : 13.6;
    return Math.min(max, Math.max(min, x));
  }

  onPointerMove(e) {
    if (!this.state || !this.state.you || this.state.you.out) return;
    const rect = this.board.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const x = this.clampX(this.state.you.team, ((e.clientX - rect.left) / rect.width) * this.state.w);
    const y = Math.min(this.state.h - 0.4, Math.max(0.4, ((e.clientY - rect.top) / rect.height) * this.state.h));
    this.selfPos = { x, y };
    const avatar = this.avatarEls.get(this.api.me);
    if (avatar) this.placeAvatar(avatar, x, y);
  }

  onPointerDown() {
    if (!this.state || this.state.phase !== 'play') return;
    if (!this.state.you || this.state.you.out) return;
    this.api.send('throw');
  }

  // ---------- board layers ----------

  placeAvatar(avatar, x, y) {
    avatar.style.left = this.pct(x, this.state.w);
    avatar.style.top = this.pct(y, this.state.h);
  }

  updateAvatars(state) {
    const seen = new Set();
    for (const p of state.players) {
      seen.add(p.id);
      let avatar = this.avatarEls.get(p.id);
      if (!avatar) {
        avatar = el('div', 'dodge-avatar');
        const dot = el('span', 'dodge-dot');
        dot.style.background = this.api.colorOf(p.id) || '#8b93a3';
        avatar.appendChild(dot);
        avatar.appendChild(el('span', 'dodge-tag', this.api.nameOf(p.id) || '?'));
        this.layers.avatars.appendChild(avatar);
        this.avatarEls.set(p.id, avatar);
      }
      avatar.classList.toggle('out', p.out);
      avatar.classList.toggle('self', p.id === this.api.me);
      avatar.classList.toggle('carrying', p.carry);
      if (p.id === this.api.me) {
        // Own avatar follows the pointer instantly; fall back to the host
        // position when the pointer hasn't moved over the board yet.
        const pos = this.selfPos || p;
        this.placeAvatar(avatar, pos.x, pos.y);
      } else {
        this.placeAvatar(avatar, p.x, p.y);
      }
    }
    for (const [id, avatar] of this.avatarEls) {
      if (!seen.has(id)) {
        avatar.remove();
        this.avatarEls.delete(id);
      }
    }
  }

  updateBalls(state) {
    const seen = new Set();
    for (const b of state.balls) {
      seen.add(b.n);
      let ball = this.ballEls.get(b.n);
      if (!ball) {
        ball = el('div', 'dodge-ball');
        this.layers.balls.appendChild(ball);
        this.ballEls.set(b.n, ball);
      }
      ball.classList.toggle('idle', b.s === 'idle');
      // A thrown ball flies in its thrower's color; untouched spawns stay gold.
      ball.style.background = b.color || '';
      ball.style.left = this.pct(b.x, state.w);
      ball.style.top = this.pct(b.y, state.h);
    }
    for (const [n, ball] of this.ballEls) {
      if (!seen.has(n)) {
        ball.remove();
        this.ballEls.delete(n);
      }
    }
  }

  updateFx(state) {
    for (const ev of state.events || []) {
      if (this.seenEvents.has(ev.n)) continue;
      this.seenEvents.add(ev.n);
      if (this.seenEvents.size > 200) {
        for (const n of (state.events || []).slice(0, Math.max(0, state.events.length - 12))) {
          this.seenEvents.delete(n);
        }
      }
      const pop = el('div', 'dodge-pop', '💥');
      pop.title = this.api.nameOf(ev.id) ? `${this.api.nameOf(ev.id)} scored a hit` : 'Knockout';
      pop.style.left = this.pct(ev.x, state.w);
      pop.style.top = this.pct(ev.y, state.h);
      pop.addEventListener('animationend', () => pop.remove());
      this.layers.fx.appendChild(pop);
    }
  }

  updateHeader(state) {
    const spectating = !state.you && (state.spectators || []).includes(this.api.me);
    const alive = [0, 0];
    for (const p of state.players) if (!p.out) alive[p.team] += 1;
    let text;
    if (state.phase === 'countdown') {
      text = 'Positions — get your cursor ready…';
      this.overlay.textContent = state.countdown > 0 ? state.countdown : 'GO!';
      this.layers.overlay.classList.remove('hidden');
    } else {
      this.layers.overlay.classList.add('hidden');
      if (spectating) {
        text = 'Spectating — you join the next game.';
      } else if (state.you?.out) {
        text = '💀 You\'re out — spectating.';
      } else if (state.you) {
        text = `You: ${TEAM_NAME[state.you.team]}` +
          (state.you.carry ? ' · 🤾 carrying — click to throw' : ' · glide over a ball to grab it');
      } else {
        text = '';
      }
    }
    if (state.phase === 'play') text += ` · ${TEAM_NAME[0]} ${alive[0]} — ${alive[1]} ${TEAM_NAME[1]}`;
    this.status.textContent = text;

    const showTimer = state.phase === 'play' && state.timeLeft !== null;
    this.timerEl.classList.toggle('hidden', !showTimer);
    if (showTimer) {
      const s = state.timeLeft;
      this.timerEl.textContent = `⏱ ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
      this.timerEl.classList.toggle('urgent', s <= 10);
    }
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'dodge over');
    const result = state.result || { standings: [], winners: [] };
    celebrate(result.winners, this.api.me, 'dodgeball');
    const youWon = result.winners.includes(this.api.me);
    const winnerTeam = result.winners.length
      ? (state.players.find((p) => p.id === result.winners[0])?.team ?? 0)
      : null;
    let title;
    let titleCls = '';
    if (!result.winners.length) {
      title = '💤 Draw — nobody wins';
      titleCls = 'lose';
    } else if (youWon) {
      title = '🏆 Your team wins!';
      titleCls = 'win';
    } else {
      title = `🏆 ${TEAM_NAME[winnerTeam]} wins!`;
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
        `${TEAM_NAME[e.team]} · ${e.kos} KO${e.kos === 1 ? '' : 's'}`));
      list.appendChild(li);
    }
    box.appendChild(list);
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
