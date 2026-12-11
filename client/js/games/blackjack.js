// Blackjack client UI. Renders the per-player view sent by the server — the
// server owns the shoe, the totals and every rule; the client only draws.
// Reused pieces (cards, settings screen, standings, timer) live in shared.js.
import {
  el, cardEl, resultBadge, selectControl, numberControl, settingsScreen, standingsList, TableUi,
} from './shared.js';
import { celebrate } from '../celebrate.js';

const BJ_RESULT = {
  win: ['win', 'WIN'],
  blackjack: ['nat', 'BLACKJACK'],
  push: ['push', 'PUSH'],
  lose: ['lose', 'LOSE'],
  bust: ['lose', 'BUST'],
};

function cardValue(code) {
  if (code[0] === 'A') return 11;
  if (code[0] === '1' || code[0] === 'J' || code[0] === 'Q' || code[0] === 'K') return 10;
  return Number(code[0]);
}

export class BlackjackUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'over': return this.buildOver(state);
      default: return this.buildTable(state);
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Starting chips per player', control: numberControl({ value: s.startingChips, min: 10, max: 100000, step: 10, onChange: send('startingChips') }) },
      { label: 'Minimum bet', control: selectControl([
        { v: 1, label: '1' }, { v: 2, label: '2' }, { v: 5, label: '5' },
        { v: 10, label: '10' }, { v: 25, label: '25' }, { v: 50, label: '50' }, { v: 100, label: '100' },
      ], s.minBet, send('minBet')) },
      { label: 'Table max', control: selectControl([
        { v: 0, label: 'No limit' }, { v: 50, label: '50' }, { v: 100, label: '100' },
        { v: 250, label: '250' }, { v: 500, label: '500' }, { v: 1000, label: '1000' }, { v: 5000, label: '5000' },
      ], s.maxBet, send('maxBet')) },
      { label: 'Decks in the shoe', control: selectControl([
        { v: 1, label: '1' }, { v: 2, label: '2' }, { v: 4, label: '4' },
        { v: 6, label: '6' }, { v: 8, label: '8' },
      ], s.decks, send('decks')) },
      { label: 'Dealer on soft 17', control: selectControl([
        { v: 'false', label: 'Stands (S17)' }, { v: 'true', label: 'Hits (H17)' },
      ], s.dealerHitsSoft17, send('dealerHitsSoft17')) },
      { label: 'Blackjack pays', control: selectControl([
        { v: '3:2', label: '3 : 2' }, { v: '6:5', label: '6 : 5' },
      ], s.blackjackPays, send('blackjackPays')) },
      { label: 'Rounds', control: selectControl([
        { v: 5, label: '5' }, { v: 10, label: '10' }, { v: 15, label: '15' },
        { v: 20, label: '20' }, { v: 25, label: '25' }, { v: 50, label: '50' },
      ], s.rounds, send('rounds')) },
      { label: 'Turn timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 15, label: '15 seconds' },
        { v: 30, label: '30 seconds' }, { v: 60, label: '60 seconds' },
      ], s.turnSeconds, send('turnSeconds')) },
    ];
    return settingsScreen({
      title: '🃏 Blackjack — table settings',
      subtitle: 'Anyone can tweak the table. The first deal starts once everyone is ready.',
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

  // ---------- table (bet / play / dealer / roundEnd) ----------

  mySeat(state) {
    return state.seats.find((s) => s.id === this.api.me) ?? null;
  }

  buildTable(state) {
    const box = el('div', 'tbl table');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', '🃏 Blackjack'));
    const finalRound = state.round >= state.totalRounds;
    head.appendChild(el('span', 'tbl-round',
      `Round ${state.round}/${state.totalRounds}${finalRound ? ' (final)' : ''}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const felt = el('div', 'tbl-felt');
    felt.appendChild(el('div', 'tbl-rules',
      `Min bet ${state.settings.minBet}` +
      (state.settings.maxBet > 0 ? ` · Table max ${state.settings.maxBet}` : ' · No table max') +
      ` · Blackjack pays ${state.settings.blackjackPays} · ${state.settings.decks} deck${state.settings.decks > 1 ? 's' : ''}` +
      (state.settings.dealerHitsSoft17 ? ' · Dealer hits soft 17' : '')));
    felt.appendChild(this.buildDealer(state));
    felt.appendChild(this.buildSeats(state));
    box.appendChild(felt);
    box.appendChild(this.buildControls(state));
    return box;
  }

  buildDealer(state) {
    const box = el('div', 'tbl-dealer');
    const hidden = state.dealer.cards.includes(null);
    let label = 'DEALER';
    if (state.dealer.total !== null && state.dealer.total !== undefined) label += ` — ${state.dealer.total}`;
    else if (state.dealer.cards.length && hidden) label += ` — showing ${cardValue(state.dealer.cards[0])}`;
    box.appendChild(el('div', 'tbl-dealer-label', label));
    const cards = el('div', 'tbl-cards');
    for (const code of state.dealer.cards) cards.appendChild(cardEl(code));
    if (!state.dealer.cards.length) {
      cards.appendChild(el('span', 'tbl-shoe',
        `${state.settings.decks} deck${state.settings.decks > 1 ? 's' : ''} — waiting for bets`));
    }
    box.appendChild(cards);
    return box;
  }

  buildSeats(state) {
    const wrap = el('div', 'tbl-seats');
    const lookups = this.lookups();
    for (const seat of state.seats) {
      wrap.appendChild(this.buildSeat(state, seat, lookups));
    }
    for (const sp of state.spectators) {
      const s = el('div', 'tbl-seat spectate');
      const who = el('div', 'tbl-who');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(sp.id) || '#5b6474';
      who.append(dot, el('span', 'tbl-name', lookups.nameOf(sp.id) || '?'));
      s.appendChild(who);
      s.appendChild(el('div', 'tbl-betline out', sp.out ? 'Bust — out of chips' : 'Joins next round'));
      wrap.appendChild(s);
    }
    return wrap;
  }

  buildSeat(state, seat, lookups) {
    const isMe = seat.id === this.api.me;
    const box = el('div', 'tbl-seat' +
      (isMe ? ' me' : '') +
      (state.turn === seat.id ? ' turn' : ''));
    for (const h of seat.hands) {
      const hand = el('div', 'tbl-hand');
      for (const code of h.cards) hand.appendChild(cardEl(code));
      if (h.cards.length) {
        hand.appendChild(el('span', 'tbl-total' + (h.busted ? ' bust' : ''),
          h.busted ? `${h.total} — bust` : String(h.total) + (h.soft ? ' soft' : '')));
      }
      if (h.doubled) hand.appendChild(el('span', 'tbl-flag', '2×'));
      if (h.blackjack && !h.split) hand.appendChild(el('span', 'tbl-flag', 'BJ'));
      box.appendChild(hand);
    }
    if (!seat.hands.length) {
      box.appendChild(el('div', 'tbl-hand empty'));
    }

    const who = el('div', 'tbl-who');
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(seat.id) || '#5b6474';
    who.append(dot, el('span', 'tbl-name', lookups.nameOf(seat.id) || '?'));
    who.appendChild(el('span', 'tbl-chips', `💰 ${seat.chips}`));
    box.appendChild(who);

    if (state.phase === 'bet') {
      if (seat.out) box.appendChild(el('div', 'tbl-betline out', 'Bust — out of chips'));
      else if (seat.bet === null) box.appendChild(el('div', 'tbl-betline', isMe ? 'Place your bet…' : 'Deciding…'));
      else if (seat.bet === 0) box.appendChild(el('div', 'tbl-betline out', 'Sitting out'));
      else box.appendChild(el('div', 'tbl-betline', `Bet ${seat.bet}`));
    }
    if (state.phase === 'play' && !seat.hands.length && !seat.out) {
      box.appendChild(el('div', 'tbl-betline out', 'Sat out'));
    }
    if (seat.results) {
      for (const r of seat.results) box.appendChild(resultBadge(r.outcome, r.delta, BJ_RESULT));
    }
    return box;
  }

  buildControls(state) {
    const box = el('div', 'tbl-controls');
    if (state.phase === 'bet') return this.buildBetControls(state, box);
    if (state.phase === 'play') return this.buildPlayControls(state, box);
    // dealer / roundEnd
    const finalRound = state.round >= state.totalRounds;
    box.appendChild(el('p', 'tbl-note',
      state.phase === 'dealer'
        ? 'Dealer plays…'
        : finalRound
          ? 'Final round complete — tallying the chips…'
          : 'Round over — next round starts in a moment…'));
    return box;
  }

  buildBetControls(state, box) {
    const my = this.mySeat(state);
    if (!state.seated || !my) {
      box.appendChild(el('p', 'tbl-note', 'You sit this one out — your seat is waiting from the next round.'));
      return box;
    }
    if (my.out) {
      box.appendChild(el('p', 'tbl-note', "You're out of chips. Watch the others battle the dealer."));
      return box;
    }
    const bet = my.bet ?? 0;
    const chipsRow = el('div', 'tbl-chips-row');
    for (const d of [1, 5, 25, 100]) {
      const b = el('button', `tbl-chip chip${d}`, `+${d}`);
      b.type = 'button';
      b.title = `Add ${d} to your bet`;
      b.addEventListener('click', () => this.api.send('bet', { amount: bet + d }));
      chipsRow.appendChild(b);
    }
    const clear = el('button', 'tbl-small-btn', 'Clear');
    clear.type = 'button';
    clear.addEventListener('click', () => this.api.send('bet', { amount: 0 }));
    const allIn = el('button', 'tbl-small-btn', `All in (${my.chips})`);
    allIn.type = 'button';
    allIn.addEventListener('click', () => this.api.send('bet', { amount: my.chips }));
    chipsRow.append(clear, allIn);
    box.appendChild(chipsRow);
    box.appendChild(el('div', 'tbl-mybet',
      bet === 0 ? 'No bet — click chips to bet, or sit out' : `Your bet: ${bet}`));
    box.appendChild(el('p', 'tbl-note',
      `Bets lock in when everyone is done${state.deadline ? ' or the timer runs out' : ''}.`));
    return box;
  }

  buildPlayControls(state, box) {
    const my = this.mySeat(state);
    if (!state.seated || !my) {
      box.appendChild(el('p', 'tbl-note', 'You join from the next round — watch and learn.'));
      return box;
    }
    if (my.out) {
      box.appendChild(el('p', 'tbl-note', "You're out of chips — the hand plays on without you."));
      return box;
    }
    if (state.turn !== this.api.me) {
      box.appendChild(el('p', 'tbl-note',
        `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
      return box;
    }
    const hand = my.hands[state.turnHand] ?? my.hands[0];
    box.appendChild(el('p', 'tbl-note turn-note',
      my.hands.length > 1 ? `Your turn — hand ${state.turnHand + 1}` : 'Your turn'));

    const actions = el('div', 'tbl-actions');
    const canDouble = hand.cards.length === 2 && my.chips >= hand.bet;
    const canSplit = hand.cards.length === 2 && my.hands.length === 1 && my.chips >= hand.bet &&
      cardValue(hand.cards[0]) === cardValue(hand.cards[1]);
    const act = (label, cls, action, disabled, title) => {
      const b = el('button', cls, label);
      b.type = 'button';
      b.disabled = disabled;
      if (title) b.title = title;
      b.addEventListener('click', () => this.api.send(action));
      actions.appendChild(b);
    };
    act('Hit', 'tbl-act', 'hit', false);
    act('Stand', 'tbl-act-alt', 'stand', false);
    act('Double', 'tbl-act-alt', 'double', !canDouble,
      canDouble ? `Double your ${hand.bet} bet and take one card` : 'Double needs exactly 2 cards and enough chips');
    act('Split', 'tbl-act-alt', 'split', !canSplit,
      canSplit ? 'Split the pair into two hands' : 'Split needs a pair and enough chips');
    box.appendChild(actions);
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'tbl over');
    const lookups = this.lookups();
    celebrate(state.winners, this.api.me, 'blackjack');
    const winnerNames = (state.winners || []).map((id) => lookups.nameOf(id)).filter(Boolean);
    let title;
    if (!state.winners?.length) title = '💀 Everyone busted — the house wins';
    else if (state.winners.includes(this.api.me)) title = '🏆 You win!';
    else title = `🏆 ${winnerNames.join(' & ')} win${state.winners.length > 1 ? '' : 's'}!`;
    box.appendChild(el('h2', 'tbl-title ' + (state.winners?.includes(this.api.me) ? 'win' : 'lose'), title));

    box.appendChild(standingsList({ entries: state.standings, winners: state.winners, lookups }));
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
