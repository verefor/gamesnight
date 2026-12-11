// Liar's Dice client UI. Renders the per-player view sent by the host — the
// host owns the dice, the bid and every rule; the client only draws. Your own
// dice are shown as faces; opponents as die counts. On your turn pick a
// quantity and a face and bid, or call Liar! on the live bid.
import {
  el, selectControl, settingsScreen, standingsList, TableUi,
} from './shared.js';
import { celebrate } from '../celebrate.js';

// ⚀ ⚁ ⚂ ⚃ ⚄ ⚅ — one glyph per face.
const PIP_GLYPHS = ['', '\u2680', '\u2681', '\u2682', '\u2683', '\u2684', '\u2685'];
const FACE_NAMES = { 1: 'ones', 2: 'twos', 3: 'threes', 4: 'fours', 5: 'fives', 6: 'sixes' };

export function dieEl(face, small = false) {
  const die = el('span', 'ld-die' + (small ? ' sm' : '') + (face ? '' : ' back'));
  die.textContent = face ? PIP_GLYPHS[face] : '\u{1F3B2}';
  die.title = face ? String(face) : 'Hidden die';
  return die;
}

export class LiarsDiceUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'over': return this.buildOver(state);
      default: return this.buildTable(state); // play | reveal
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Dice per player', control: selectControl([
        { v: 1, label: '1 die' }, { v: 2, label: '2 dice' }, { v: 3, label: '3 dice' },
        { v: 4, label: '4 dice' }, { v: 5, label: '5 dice (classic)' },
      ], s.diceCount, (v) => send('diceCount')(Number(v))) },
      { label: 'Turn timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 15, label: '15 seconds' },
        { v: 30, label: '30 seconds' }, { v: 60, label: '60 seconds' },
      ], s.turnSeconds, (v) => send('turnSeconds')(Number(v))) },
    ];
    return settingsScreen({
      title: '🎲 Liar\u2019s Dice — table settings',
      subtitle: 'Anyone can tweak the table. The first roll starts once everyone is ready.',
      notes: [
        { title: 'How to play', text: 'Everyone rolls dice only they can see. On your turn, bid how many of a face you think are on the whole table — or call Liar! on the current bid and the dice are revealed. A raise must go up in quantity, or keep the quantity and raise the face. Whoever loses the challenge loses a die and opens the next round; run out of dice and you are out. Last dice standing wins.' },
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

  // ---------- table (play / reveal) ----------

  buildTable(state) {
    const box = el('div', 'tbl table liarsdice');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🎲 Liar\u2019s Dice'));
    head.appendChild(el('span', 'tbl-round', `${state.diceTotal} dice on the table`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const felt = el('div', 'tbl-felt');
    const rs = state.settings;
    felt.appendChild(el('div', 'tbl-rules',
      'raise the bid or call Liar! · ' +
      'the challenge loser loses a die — last dice standing wins'));
    felt.appendChild(this.buildBid(state));
    felt.appendChild(this.buildSeats(state));
    felt.appendChild(this.buildMyDice(state));
    if (state.reveal) felt.appendChild(this.buildReveal(state));
    felt.appendChild(this.buildLog(state));
    box.appendChild(felt);
    box.appendChild(this.buildControls(state));
    return box;
  }

  buildBid(state) {
    const line = el('div', 'ld-bidline');
    if (state.reveal) {
      const { qty, face } = state.reveal.bid;
      line.textContent = `Challenged bid: ${qty} × ${FACE_NAMES[face]}`;
      return line;
    }
    if (state.bid) {
      const by = this.api.nameOf(state.bid.by) || 'someone';
      line.textContent = `Current bid: ${state.bid.qty} × ${FACE_NAMES[state.bid.face]} — by ${by}`;
    } else {
      line.textContent = 'No bid yet — the table waits for an opening bid.';
    }
    return line;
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
    // Opponent dice stay hidden — show backs, up to five.
    const shown = Math.min(p.dice, 5);
    for (let i = 0; i < shown; i++) hand.appendChild(dieEl(0, true));
    if (p.dice > 5) hand.appendChild(el('span', 'tbl-flag', `+${p.dice - 5}`));
    box.appendChild(hand);

    const who = el('div', 'tbl-who');
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(p.id) || '#5b6474';
    who.append(dot, el('span', 'tbl-name', lookups.nameOf(p.id) || p.name || '?'));
    box.appendChild(who);

    if (state.reveal && state.reveal.loser === p.id) {
      box.appendChild(el('div', 'ld-alert lose', 'Lost the challenge — −1 die'));
    } else if (state.reveal && state.reveal.winner === p.id) {
      box.appendChild(el('div', 'ld-alert win', 'Bid stood!'));
    }
    box.appendChild(el('div', 'tbl-betline' + (p.out ? ' out' : ''),
      p.out ? 'Out of dice' : `${p.dice} die${p.dice === 1 ? '' : 's'} left`));
    return box;
  }

  buildMyDice(state) {
    const wrap = el('div', 'gf-mine');
    wrap.appendChild(el('div', 'tbl-dealer-label', 'Your dice'));
    const row = el('div', 'ld-dice');
    for (const face of state.myDice) row.appendChild(dieEl(face));
    wrap.appendChild(row);
    return wrap;
  }

  // Challenge reveal: every live die is public.
  buildReveal(state) {
    const rv = state.reveal;
    const box = el('div', 'ld-reveal');
    box.appendChild(el('div', 'ld-reveal-title',
      rv.truthful ? 'The bid was good!' : 'Liar! The bid was a bluff.'));
    const grid = el('div', 'ld-reveal-dice');
    for (const { id, dice } of rv.dice) {
      const cell = el('div', 'ld-reveal-cell');
      const who = el('div', 'tbl-who');
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(id) || '#5b6474';
      who.append(dot, el('span', 'tbl-name', this.api.nameOf(id) || '?'));
      const row = el('div', 'ld-dice sm-row');
      for (const face of dice) row.appendChild(dieEl(face, true));
      cell.append(who, row);
      grid.appendChild(cell);
    }
    box.appendChild(grid);
    box.appendChild(el('div', 'ld-reveal-count',
      `${rv.actual} × ${FACE_NAMES[rv.bid.face]} on the table` +
      ` — ${this.api.nameOf(rv.loser) || 'someone'} loses a die.`));
    return box;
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
    if (state.phase === 'reveal') {
      box.appendChild(el('p', 'tbl-note', 'Dice revealed — the next round rolls in a moment…'));
      return box;
    }
    if (state.phase !== 'play') return box;

    if (state.turn !== this.api.me) {
      box.appendChild(el('p', 'tbl-note', `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
      return box;
    }

    // Mirror of the host's raise rule (canRaise in the game's host module):
    // a raise must go up in quantity, or keep the quantity and raise the
    // face, and never bid more dice than the table holds.
    const canRaise = (qty, face) => {
      if (!Number.isInteger(qty) || !Number.isInteger(face) || qty < 1 || face < 1 || face > 6) return false;
      if (qty > state.diceTotal) return false;
      if (!state.bid) return true;
      return qty > state.bid.qty || (qty === state.bid.qty && face > state.bid.face);
    };
    // A bid of every table die × sixes admits no raise — Liar! is the only
    // legal move. Showing bid controls there would reject every click
    // silently, so they give way to a call-out instead.
    const raiseExists = !state.bid || state.bid.qty < state.diceTotal || state.bid.face < 6;

    const actions = el('div', 'tbl-actions');
    if (raiseExists) {
      // Defaults form the lowest legal bid: an opening bid starts at
      // 1 × ones; on a raise the quantity goes up while it can, otherwise the
      // face (the bid quantity is already the table maximum).
      const qtyUp = !state.bid || state.bid.qty < state.diceTotal;
      const qty = selectControl(
        Array.from({ length: state.diceTotal }, (_, i) => ({ v: i + 1, label: String(i + 1) })),
        qtyUp ? Math.min((state.bid?.qty ?? 0) + 1, state.diceTotal) : state.bid.qty,
        (v) => { this.selQty = Number(v); syncBid(); },
      );
      const face = selectControl(
        [1, 2, 3, 4, 5, 6].map((f) => ({ v: f, label: `${f} — ${FACE_NAMES[f]}` })),
        qtyUp ? (state.bid?.face ?? 1) : state.bid.face + 1,
        (v) => { this.selFace = Number(v); syncBid(); },
      );
      qty.setAttribute('aria-label', 'Quantity');
      face.setAttribute('aria-label', 'Face');
      this.selQty = Number(qty.value);
      this.selFace = Number(face.value);

      const bidBtn = el('button', 'tbl-act', state.bid ? 'Raise the bid' : 'Open the bid');
      bidBtn.type = 'button';
      const syncBid = () => {
        bidBtn.disabled = !canRaise(this.selQty, this.selFace);
        bidBtn.title = bidBtn.disabled
          ? 'A raise must go up in quantity, or keep the quantity and raise the face'
          : '';
      };
      syncBid();
      bidBtn.addEventListener('click', () =>
        this.api.send('bid', { qty: this.selQty, face: this.selFace }));
      actions.append(qty, face, bidBtn);
    } else {
      box.appendChild(el('p', 'tbl-note', 'No raise is possible — call Liar!'));
    }

    if (state.bid && state.bid.by !== this.api.me) {
      const liar = el('button', 'tbl-act-alt ld-liar', 'Liar!');
      liar.type = 'button';
      liar.addEventListener('click', () => this.api.send('challenge'));
      actions.appendChild(liar);
    }
    box.appendChild(actions);
    box.appendChild(el('p', 'tbl-note',
      'Bid how many of a face you think are on the whole table' +
      (state.deadline ? ' — the timer is running.' : '.')));
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'tbl over');
    const lookups = this.lookups();
    celebrate(state.winners, this.api.me, 'liarsdice');
    const winnerNames = (state.winners || []).map((id) => lookups.nameOf(id)).filter(Boolean);
    let title;
    if (!state.winners?.length) title = '💀 Every cup is empty';
    else if (state.winners.includes(this.api.me)) title = '🏆 You win!';
    else title = `🏆 ${winnerNames.join(' & ')} win${state.winners.length > 1 ? '' : 's'}!`;
    box.appendChild(el('h2', 'tbl-title ' + (state.winners?.includes(this.api.me) ? 'win' : 'lose'), title));

    box.appendChild(standingsList({ entries: state.standings, winners: state.winners, lookups, unit: 'dice' }));
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
