// Go Fish client UI. Renders the per-player view sent by the server — the
// server owns the deck, the books and every rule; the client only draws.
// Opponents appear as face-down stacks (cardEl(null) backs), your own hand as
// real cards; the ask controls reuse the shared table-button styles.
import {
  el, cardEl, selectControl, settingsScreen, standingsList, TableUi,
} from './shared.js';
import { celebrate } from '../celebrate.js';

const rankOf = (code) => code.slice(0, -1);

export class GoFishUi extends TableUi {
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
      { label: 'Books are', control: selectControl([
        { v: 4, label: 'Four of a kind (classic)' }, { v: 2, label: 'Pairs (quick game)' },
      ], s.bookSize, send('bookSize')) },
      { label: 'Cards per hand', control: selectControl([
        { v: 5, label: '5' }, { v: 6, label: '6' }, { v: 7, label: '7' }, { v: 8, label: '8' },
      ], s.handSize, send('handSize')) },
      { label: 'Turn timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 15, label: '15 seconds' },
        { v: 30, label: '30 seconds' }, { v: 60, label: '60 seconds' },
      ], s.turnSeconds, send('turnSeconds')) },
    ];
    return settingsScreen({
      title: '🐟 Go Fish — table settings',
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
    const box = el('div', 'tbl table gofish');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🐟 Go Fish'));
    head.appendChild(el('span', 'tbl-round', `Book ${state.booksMade}/${state.totalBooks}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const felt = el('div', 'tbl-felt');
    felt.appendChild(el('div', 'tbl-rules',
      `Books of ${state.settings.bookSize} · ${state.settings.handSize} cards dealt` +
      ' · ask for a rank you hold — a hit goes again, a miss goes fishing'));
    felt.appendChild(this.buildDeck(state));
    felt.appendChild(this.buildSeats(state));
    felt.appendChild(this.buildMyHand(state));
    felt.appendChild(this.buildLog(state));
    box.appendChild(felt);
    box.appendChild(this.buildControls(state));
    return box;
  }

  buildDeck(state) {
    const row = el('div', 'gf-deckrow');
    const pile = el('div', 'gf-pile');
    const backs = Math.min(3, Math.max(1, Math.ceil(state.deck / 8)));
    for (let i = 0; i < backs; i++) pile.appendChild(cardEl(null));
    pile.appendChild(el('span', 'pk-pot', `Deck: ${state.deck}`));
    row.appendChild(pile);
    row.appendChild(el('span', 'pk-pot', `Books: ${state.booksMade}/${state.totalBooks}`));
    return row;
  }

  buildSeats(state) {
    const wrap = el('div', 'tbl-seats');
    const lookups = this.lookups();
    for (const p of state.players) {
      wrap.appendChild(this.buildSeat(state, p, lookups));
    }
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
    const shown = Math.min(p.cards, 7);
    for (let i = 0; i < shown; i++) hand.appendChild(cardEl(null));
    if (p.cards > 7) hand.appendChild(el('span', 'tbl-flag', `+${p.cards - 7}`));
    box.appendChild(hand);

    // Laid books sit under the hand, face up in deck-style piles.
    const laid = p.bookCards ?? [];
    if (laid.length) {
      const bookRow = el('div', 'gf-bookrow');
      for (const book of laid) {
        const pile = el('div', 'gf-pile gf-book');
        for (const code of book) pile.appendChild(cardEl(code));
        bookRow.appendChild(pile);
      }
      box.appendChild(bookRow);
    }

    const who = el('div', 'tbl-who');
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(p.id) || '#5b6474';
    who.append(dot, el('span', 'tbl-name', lookups.nameOf(p.id) || p.name || '?'));
    box.appendChild(who);

    const line = p.out ? 'Out of cards'
      : `${p.cards} card${p.cards === 1 ? '' : 's'}` +
        (p.books ? ` ${p.books} book${p.books === 1 ? '' : 's'}` : '');
    box.appendChild(el('div', 'tbl-betline' + (p.out ? ' out' : ''), line));
    return box;
  }

  buildMyHand(state) {
    const wrap = el('div', 'gf-mine');
    wrap.appendChild(el('div', 'tbl-dealer-label', 'Your hand'));
    const row = el('div', 'gf-handrow');
    for (const code of state.hand) {
      const card = cardEl(code);
      if (state.drawn?.includes(code)) card.classList.add('drawn'); // freshly fished
      row.appendChild(card);
    }
    wrap.appendChild(row);
    return wrap;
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
    if (state.turn !== this.api.me) {
      box.appendChild(el('p', 'tbl-note',
        `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
      return box;
    }

    const others = state.players.filter((p) => p.id !== this.api.me && !p.out);
    const ranks = [...new Set(state.hand.map(rankOf))];
    // Keep selections valid across re-renders; default to the first options.
    if (!ranks.includes(this.selRank)) this.selRank = ranks[0] ?? null;
    if (!others.some((p) => p.id === this.selTarget)) this.selTarget = others[0]?.id ?? null;

    box.appendChild(el('p', 'tbl-note turn-note', 'Your turn — pick a rank and a player, then ask'));
    if (!this.selRank || !this.selTarget) {
      box.appendChild(el('p', 'tbl-note', 'No cards to ask with…'));
      return box;
    }

    const rankRow = el('div', 'tbl-chips-row');
    for (const r of ranks) {
      const count = state.hand.filter((c) => rankOf(c) === r).length;
      const b = el('button', 'tbl-small-btn' + (this.selRank === r ? ' selected' : ''), `${r} ×${count}`);
      b.type = 'button';
      b.title = `Ask for ${r}s`;
      b.addEventListener('click', () => {
        this.selRank = r;
        this.render(this.state);
      });
      rankRow.appendChild(b);
    }
    box.appendChild(rankRow);

    const targetRow = el('div', 'tbl-chips-row');
    for (const p of others) {
      const b = el('button', 'tbl-small-btn' + (this.selTarget === p.id ? ' selected' : ''),
        this.api.nameOf(p.id) || '?');
      b.type = 'button';
      b.addEventListener('click', () => {
        this.selTarget = p.id;
        this.render(this.state);
      });
      targetRow.appendChild(b);
    }
    box.appendChild(targetRow);

    const actions = el('div', 'tbl-actions');
    const ask = el('button', 'tbl-act',
      `Ask ${this.api.nameOf(this.selTarget) || '?'} for ${this.selRank}s`);
    ask.type = 'button';
    ask.addEventListener('click', () => this.api.send('ask', { player: this.selTarget, rank: this.selRank }));
    actions.appendChild(ask);
    box.appendChild(actions);
    box.appendChild(el('p', 'tbl-note',
      'They hand over every card of that rank — or you go fish.' +
      (state.deadline ? ' The timer is running.' : '')));
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'tbl over');
    const lookups = this.lookups();
    celebrate(state.winners, this.api.me, 'gofish');
    const winnerNames = (state.winners || []).map((id) => lookups.nameOf(id)).filter(Boolean);
    let title;
    if (!state.winners?.length) title = '💀 Nobody caught a single book';
    else if (state.winners.includes(this.api.me)) title = '🏆 You win!';
    else title = `🏆 ${winnerNames.join(' & ')} win${state.winners.length > 1 ? '' : 's'}!`;
    box.appendChild(el('h2', 'tbl-title ' + (state.winners?.includes(this.api.me) ? 'win' : 'lose'), title));

    box.appendChild(standingsList({ entries: state.standings, winners: state.winners, lookups, unit: 'books' }));
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
