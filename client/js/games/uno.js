// Uno client UI. Renders the per-player view sent by the server — the server
// owns the deck, the discard pile and every rule; the client only draws.
// Opponents appear as face-down mini stacks (card counts), your own hand as
// real Uno cards; clicking a playable card plays it, Wilds ask for a color.
import {
  el, selectControl, settingsScreen, standingsList, TableUi,
} from './shared.js';
import { celebrate } from '../celebrate.js';

const FACES = { S: '⦸', R: '⇄', D: '+2', F: '+4' };
const COLOR_CLASS = { R: 'red', Y: 'yellow', G: 'green', B: 'blue' };
const COLOR_LABEL = { R: 'Red', Y: 'Yellow', G: 'Green', B: 'Blue' };

// One Uno card from a code like 'R7' / 'RS' / 'W' / 'WF'; null renders the back.
export function unoCardEl(code) {
  if (!code) return el('div', 'uno-card back', 'UNO');
  const wild = code === 'W' || code === 'WF';
  const c = el('div', 'uno-card ' + (wild ? 'wild' : COLOR_CLASS[code[0]]));
  if (wild) {
    const dots = el('span', 'uno-dots');
    for (const cls of Object.values(COLOR_CLASS)) dots.appendChild(el('span', 'uno-dot ' + cls));
    c.append(el('span', 'uno-face', FACES[code[1]] ?? 'W'), dots);
  } else {
    c.appendChild(el('span', 'uno-face', FACES[code[1]] ?? code[1]));
  }
  return c;
}

export class UnoUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'over': return this.buildOver(state);
      default: return this.buildTable(state); // play
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Draw rule', control: selectControl([
        { v: 'one', label: 'Draw one (official)' }, { v: 'until', label: 'Draw until playable (house)' },
      ], s.drawRule, send('drawRule')) },
      { label: 'UNO call', control: selectControl([
        { v: 'on', label: 'Enforced — catchable at one card' }, { v: 'off', label: 'Off' },
      ], s.unoCall ? 'on' : 'off', (v) => send('unoCall')(v === 'on')) },
      { label: 'Turn timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 15, label: '15 seconds' },
        { v: 30, label: '30 seconds' }, { v: 60, label: '60 seconds' },
      ], s.turnSeconds, send('turnSeconds')) },
    ];
    return settingsScreen({
      title: '🃏 Uno — table settings',
      subtitle: 'Anyone can tweak the table. The deal starts once everyone is ready.',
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

  // ---------- table (play) ----------

  buildTable(state) {
    const box = el('div', 'tbl table uno');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🃏 Uno'));
    head.appendChild(el('span', 'tbl-round',
      state.direction === -1 ? '↺ counter-clockwise' : '↻ clockwise'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const felt = el('div', 'tbl-felt');
    const rs = state.settings;
    felt.appendChild(el('div', 'tbl-rules',
      `${rs.drawRule === 'until' ? 'Draw until playable' : 'Official draw-one'}` +
      ` · ${rs.unoCall ? 'UNO call enforced' : 'no UNO call'}` +
      ' · match the pile by color or symbol — Wild +4 only with no matching color — first empty hand wins'));
    felt.appendChild(this.buildPiles(state));
    felt.appendChild(this.buildSeats(state));
    felt.appendChild(this.buildMyHand(state));
    felt.appendChild(this.buildLog(state));
    box.appendChild(felt);
    box.appendChild(this.buildControls(state));
    return box;
  }

  buildPiles(state) {
    const row = el('div', 'uno-piles');
    const draw = el('div', 'uno-pile');
    draw.appendChild(unoCardEl(null));
    draw.appendChild(el('span', 'pk-pot', `Deck: ${state.drawPile}`));
    const disc = el('div', 'uno-pile');
    disc.appendChild(unoCardEl(state.top));
    const col = el('span', 'pk-pot' + (state.activeColor ? ` uno-active ${COLOR_CLASS[state.activeColor]}` : ''));
    col.textContent = state.activeColor ? COLOR_LABEL[state.activeColor] : 'Pick a color';
    disc.appendChild(col);
    row.append(draw, disc);
    return row;
  }

  buildSeats(state) {
    const wrap = el('div', 'tbl-seats');
    const lookups = this.lookups();
    for (const p of state.players) wrap.appendChild(this.buildSeat(state, p, lookups));
    for (const sp of state.spectators) {
      const s = el('div', 'tbl-seat spectate');
      const who = el('div', 'tbl-who');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(sp.id) || '#5b6474';
      who.append(dot, el('span', 'tbl-name', lookups.nameOf(sp.id) || '?'));
      s.appendChild(who);
      s.appendChild(el('div', 'tbl-betline out', 'Joins next game'));
      wrap.appendChild(s);
    }
    return wrap;
  }

  buildSeat(state, p, lookups) {
    const isMe = p.id === this.api.me;
    const box = el('div', 'tbl-seat' +
      (isMe ? ' me' : '') +
      (state.turn === p.id ? ' turn' : '') +
      (p.out ? ' out' : ''));

    const hand = el('div', 'tbl-hand');
    const shown = Math.min(p.cards, 5);
    for (let i = 0; i < shown; i++) hand.appendChild(el('div', 'uno-card sm back', 'UNO'));
    if (p.cards > 5) hand.appendChild(el('span', 'tbl-flag', `+${p.cards - 5}`));
    box.appendChild(hand);

    const who = el('div', 'tbl-who');
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(p.id) || '#5b6474';
    who.append(dot, el('span', 'tbl-name', lookups.nameOf(p.id) || p.name || '?'));
    who.appendChild(el('span', 'tbl-chips', `🂠 ${p.cards}`));
    box.appendChild(who);

    if (state.uno?.id === p.id) box.appendChild(el('div', 'uno-alert', 'UNO? — catch!'));
    box.appendChild(el('div', 'tbl-betline' + (p.out ? ' out' : ''),
      p.out ? 'Left the game' : `${p.cards} card${p.cards === 1 ? '' : 's'}`));
    return box;
  }

  buildMyHand(state) {
    const wrap = el('div', 'gf-mine');
    wrap.appendChild(el('div', 'tbl-dealer-label', 'Your hand'));
    const row = el('div', 'uno-hand');
    const myTurn = state.turn === this.api.me && !state.awaitColor;
    for (const code of state.hand) {
      const card = unoCardEl(code);
      if (code === state.drawn) card.classList.add('drawn'); // just drew it
      if (myTurn && !state.drawn && this.canPlay(code, state)) {
        card.classList.add('pick');
        if (this.selCard === code) card.classList.add('sel');
        card.addEventListener('click', () => this.pickCard(code));
      }
      row.appendChild(card);
    }
    wrap.appendChild(row);
    return wrap;
  }

  canPlay(code, state) {
    if (code === 'W') return true;
    if (code === 'WF') {
      // Official: Wild +4 only with no card matching the color in force.
      return !state.hand.some((c) => c[0] === state.activeColor);
    }
    if (state.activeColor && code[0] === state.activeColor) return true;
    return Boolean(state.top) && code.slice(1) === state.top.slice(1);
  }

  pickCard(code) {
    if (code === 'W' || code === 'WF') {
      this.selCard = code; // Wilds pick a color first — controls show the picker
      this.render(this.state);
      return;
    }
    this.selCard = null;
    this.api.send('play', { card: code });
  }

  buildLog(state) {
    if (!state.log?.length) return el('div');
    const box = el('div', 'gf-log');
    for (const line of state.log) box.appendChild(el('div', null, line));
    return box;
  }

  // ---------- controls ----------

  buildControls(state) {
    const box = el('div', 'tbl-controls');
    if (state.phase !== 'play') return box;

    // Open UNO window: the holder must call, everyone else may catch.
    if (state.uno) {
      if (state.uno.id === this.api.me) {
        box.appendChild(el('p', 'tbl-note turn-note',
          'One card left — call UNO before someone catches you!'));
        const call = el('button', 'tbl-act uno-call', 'UNO!');
        call.type = 'button';
        call.addEventListener('click', () => this.api.send('uno'));
        box.appendChild(call);
      } else {
        const catchBtn = el('button', 'tbl-act uno-catch',
          `Catch ${this.api.nameOf(state.uno.id) || 'them'} — no UNO call!`);
        catchBtn.type = 'button';
        catchBtn.addEventListener('click', () => this.api.send('catch', { player: state.uno.id }));
        box.appendChild(catchBtn);
      }
    }

    if (state.turn !== this.api.me) {
      box.appendChild(el('p', 'tbl-note', `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
      return box;
    }

    // First-flip Wild: pick the starting color.
    if (state.awaitColor === this.api.me) {
      box.appendChild(el('p', 'tbl-note turn-note', 'The first card is a Wild — pick the color'));
      box.appendChild(this.colorRow((color) => this.api.send('chooseColor', { color })));
      return box;
    }

    // A Wild was picked (from the hand, or the card just drew): the color
    // picker comes first, the drawn-card buttons wait.
    const wildPending = this.selCard && (this.selCard === state.drawn || !state.drawn);
    if (wildPending) {
      box.appendChild(el('p', 'tbl-note turn-note',
        `Playing ${this.selCard === 'WF' ? 'Wild Draw Four' : 'a Wild'} — pick the color`));
      box.appendChild(this.colorRow((color) => {
        const card = this.selCard;
        this.selCard = null;
        this.api.send('play', { card, color });
      }));
      return box;
    }

    // Just drew a card: play it (if it lands) or keep it.
    if (state.drawn) {
      box.appendChild(el('p', 'tbl-note turn-note', 'You drew a card'));
      const actions = el('div', 'tbl-actions');
      const wild = state.drawn === 'W' || state.drawn === 'WF';
      if (this.canPlay(state.drawn, state)) {
        const play = el('button', 'tbl-act', wild ? 'Play it — pick a color' : 'Play it');
        play.type = 'button';
        play.addEventListener('click', () => {
          if (wild) {
            this.selCard = state.drawn;
            this.render(this.state);
          } else {
            this.api.send('play', { card: state.drawn });
          }
        });
        actions.appendChild(play);
      }
      const keep = el('button', 'tbl-act-alt', 'Keep it — pass');
      keep.type = 'button';
      keep.addEventListener('click', () => {
        this.selCard = null;
        this.api.send('pass');
      });
      actions.appendChild(keep);
      box.appendChild(actions);
      return box;
    }

    const actions = el('div', 'tbl-actions');
    const draw = el('button', 'tbl-act', 'Draw a card');
    draw.type = 'button';
    draw.addEventListener('click', () => this.api.send('draw'));
    actions.appendChild(draw);
    box.appendChild(actions);
    box.appendChild(el('p', 'tbl-note',
      'Click a highlighted card to play it, or draw.' +
      (state.deadline ? ' The timer is running.' : '')));
    return box;
  }

  colorRow(onPick) {
    const row = el('div', 'uno-colors');
    for (const c of ['R', 'Y', 'G', 'B']) {
      const b = el('button', 'uno-color ' + COLOR_CLASS[c]);
      b.type = 'button';
      b.title = COLOR_LABEL[c];
      b.setAttribute('aria-label', `${COLOR_LABEL[c]} color`);
      b.addEventListener('click', () => onPick(c));
      row.appendChild(b);
    }
    return row;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'tbl over');
    const lookups = this.lookups();
    celebrate(state.winners, this.api.me, 'uno');
    const winnerNames = (state.winners || []).map((id) => lookups.nameOf(id)).filter(Boolean);
    let title;
    if (!state.winners?.length) title = '💀 Nobody shed a single card';
    else if (state.winners.includes(this.api.me)) title = '🏆 You win!';
    else title = `🏆 ${winnerNames.join(' & ')} win${state.winners.length > 1 ? '' : 's'}!`;
    box.appendChild(el('h2', 'tbl-title ' + (state.winners?.length ? 'win' : 'lose'), title));

    box.appendChild(standingsList({ entries: state.standings, winners: state.winners, lookups, unit: 'cards' }));
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
