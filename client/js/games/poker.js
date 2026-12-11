// Texas Hold 'em client UI. Renders the per-player view sent by the server —
// the server owns the deck, the pot math and every rule; the client only
// draws. Hole cards arrive already masked for everyone but the recipient.
import {
  el, cardEl, resultBadge, selectControl, numberControl, settingsScreen, standingsList, TableUi,
} from './shared.js';
import { celebrate } from '../celebrate.js';

const STREET_LABEL = { preflop: 'Pre-flop', flop: 'Flop', turn: 'Turn', river: 'River' };

export class PokerUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'over': return this.buildOver(state);
      default: return this.buildTable(state); // betting | handEnd
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Starting chips per player', control: numberControl({ value: s.startingChips, min: 10, max: 100000, step: 10, onChange: send('startingChips') }) },
      { label: 'Small blind', control: selectControl(
        [1, 2, 5, 10, 25, 50, 100].map((v) => ({ v, label: String(v) })), s.smallBlind, send('smallBlind')) },
      { label: 'Big blind', control: selectControl(
        [2, 4, 10, 20, 25, 50, 100, 200].map((v) => ({ v, label: String(v) })), s.bigBlind, send('bigBlind')) },
      { label: 'Blinds double every', control: selectControl([
        { v: 0, label: 'Never' }, { v: 5, label: '5 hands' }, { v: 10, label: '10 hands' },
        { v: 15, label: '15 hands' }, { v: 20, label: '20 hands' }, { v: 30, label: '30 hands' },
      ], s.blindUpEvery, send('blindUpEvery')) },
      { label: 'Hands', control: selectControl([
        { v: 0, label: 'Until one remains' }, { v: 10, label: '10' }, { v: 20, label: '20' },
        { v: 30, label: '30' }, { v: 50, label: '50' }, { v: 100, label: '100' },
      ], s.hands, send('hands')) },
      { label: 'Turn timer', control: selectControl([
        { v: 0, label: 'Off' }, { v: 15, label: '15 seconds' },
        { v: 30, label: '30 seconds' }, { v: 60, label: '60 seconds' },
      ], s.turnSeconds, send('turnSeconds')) },
    ];
    return settingsScreen({
      title: "♠️ Texas Hold 'em — table settings",
      subtitle: 'Anyone can tweak the table. The first hand starts once everyone is ready.',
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

  // ---------- table (betting / handEnd) ----------

  buildTable(state) {
    const box = el('div', 'tbl table poker');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', "♠️ Texas Hold 'em"));
    const finalHand = state.totalHands > 0 && state.hand >= state.totalHands;
    const hands = state.totalHands > 0
      ? `Hand ${state.hand}/${state.totalHands}${finalHand ? ' (final)' : ''}`
      : `Hand ${state.hand}`;
    head.appendChild(el('span', 'tbl-round', hands));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    const felt = el('div', 'tbl-felt');
    felt.appendChild(el('div', 'tbl-rules',
      `Blinds ${state.settings.smallBlind}/${state.settings.bigBlind}` +
      (state.settings.blindUpEvery > 0 ? ` · blinds double every ${state.settings.blindUpEvery} hands` : '') +
      (state.settings.hands > 0 ? ` · ${state.settings.hands} hands` : ' · last stack standing')));
    felt.appendChild(this.buildBoard(state));
    felt.appendChild(this.buildSeats(state));
    box.appendChild(felt);
    box.appendChild(this.buildControls(state));
    return box;
  }

  buildBoard(state) {
    const box = el('div', 'pk-board');
    const potPots = state.phase === 'handEnd' && state.pots.length > 1 ? ` · ${state.pots.length} pots` : '';
    box.appendChild(el('div', 'pk-pot', `Pot: ${state.pot}${potPots}`));
    const cards = el('div', 'tbl-cards');
    for (const code of state.community) cards.appendChild(cardEl(code));
    for (let i = state.community.length; i < 5; i++) cards.appendChild(el('div', 'tbl-card slot'));
    box.appendChild(cards);
    if (state.phase === 'betting' && state.street) {
      box.appendChild(el('div', 'pk-street', STREET_LABEL[state.street] || ''));
    }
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
      s.appendChild(el('div', 'tbl-betline out', sp.out ? 'Bust — out of chips' : 'Joins next hand'));
      wrap.appendChild(s);
    }
    return wrap;
  }

  buildSeat(state, seat, lookups) {
    const isMe = seat.id === this.api.me;
    const box = el('div', 'tbl-seat' +
      (isMe ? ' me' : '') +
      (state.turn === seat.id ? ' turn' : '') +
      (seat.folded ? ' folded' : ''));

    const hand = el('div', 'tbl-hand');
    for (const code of seat.cards) hand.appendChild(cardEl(code));
    box.appendChild(hand);

    const who = el('div', 'tbl-who');
    const dot = el('span', 'pip');
    dot.style.background = lookups.colorOf(seat.id) || '#5b6474';
    who.append(dot, el('span', 'tbl-name', lookups.nameOf(seat.id) || seat.name || '?'));
    who.appendChild(el('span', 'tbl-chips', `💰 ${seat.chips}`));
    box.appendChild(who);

    const flags = el('div', 'pk-flags');
    if (state.buttonId === seat.id) flags.appendChild(el('span', 'pk-badge dealer', 'D'));
    if (state.sbId === seat.id) flags.appendChild(el('span', 'pk-badge', 'SB'));
    if (state.bbId === seat.id) flags.appendChild(el('span', 'pk-badge', 'BB'));
    if (seat.allIn) flags.appendChild(el('span', 'tbl-flag', 'ALL-IN'));
    if (seat.folded) flags.appendChild(el('span', 'pk-badge folded', 'FOLDED'));
    if (!seat.inHand && !seat.folded && seat.chips <= 0) flags.appendChild(el('span', 'pk-badge folded', 'BUST'));
    if (flags.children.length) box.appendChild(flags);

    if (state.phase === 'betting' && seat.inHand && !seat.folded) {
      if (seat.bet > 0) box.appendChild(el('div', 'tbl-betline', `Bet ${seat.bet}`));
      else box.appendChild(el('div', 'tbl-betline out', isMe ? 'Your action…' : 'Thinking…'));
    }
    if (state.phase === 'handEnd' && seat.result) {
      const outcome = seat.result.delta > 0 ? 'win' : seat.result.delta < 0 ? 'lose' : 'push';
      box.appendChild(resultBadge(outcome, seat.result.delta, {
        win: ['win', 'WON'], lose: ['lose', 'LOST'], push: ['push', 'EVEN'],
      }));
      // showdown: show what the revealed hand was
      for (const pot of state.pots) {
        for (const w of pot.winners) {
          if (w.id === seat.id && w.label) {
            box.appendChild(el('div', 'pk-handlabel', w.label));
          }
        }
      }
    }
    return box;
  }

  // ---------- controls ----------

  buildControls(state) {
    const box = el('div', 'tbl-controls');
    if (state.phase === 'betting') return this.buildBettingControls(state, box);
    if (state.phase === 'handEnd') {
      const finalHand = state.totalHands > 0 && state.hand >= state.totalHands;
      box.appendChild(el('p', 'tbl-note',
        finalHand
          ? 'Final hand complete — tallying the chips…'
          : `Hand ${state.hand} over — next hand starts in a moment…`));
    }
    return box;
  }

  mySeat(state) {
    return state.seats.find((s) => s.id === this.api.me) ?? null;
  }

  buildBettingControls(state, box) {
    const my = this.mySeat(state);
    if (!state.seated || !my) {
      box.appendChild(el('p', 'tbl-note', 'You join from the next hand — watch and learn.'));
      return box;
    }
    if (my.folded) {
      box.appendChild(el('p', 'tbl-note', 'You folded this hand — sit tight.'));
      return box;
    }
    if (my.allIn) {
      box.appendChild(el('p', 'tbl-note', "You're all-in — the hand plays out."));
      return box;
    }
    if (!my.inHand) {
      box.appendChild(el('p', 'tbl-note', "You're out of chips — the table plays on."));
      return box;
    }
    if (state.turn !== this.api.me) {
      box.appendChild(el('p', 'tbl-note',
        `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
      return box;
    }

    const toCall = Math.min(state.currentBet - my.bet, my.chips);
    const street = STREET_LABEL[state.street] || '';
    box.appendChild(el('p', 'tbl-note turn-note', `Your turn — ${street}`));

    const actions = el('div', 'tbl-actions');
    const act = (label, cls, action, data, title) => {
      const b = el('button', cls, label);
      b.type = 'button';
      if (title) b.title = title;
      b.addEventListener('click', () => this.api.send(action, data));
      actions.appendChild(b);
    };

    // Raise target: starts at the minimum, survives re-renders within a hand.
    const minTo = state.minRaiseTo;
    const maxTo = my.bet + my.chips;
    if (this._raiseHand !== state.hand || this.raiseTo == null) {
      this._raiseHand = state.hand;
      this.raiseTo = minTo;
    }
    this.raiseTo = Math.min(maxTo, Math.max(minTo, this.raiseTo));
    const canRaise = maxTo > state.currentBet; // enough chips to get past a call
    const canCheck = state.currentBet <= my.bet;

    act('Fold', 'pk-fold', 'fold', {}, 'Give up this hand');
    if (canCheck) {
      act('Check', 'tbl-act-alt', 'check', {}, 'Pass without betting');
    } else {
      act(`Call ${toCall}`, 'tbl-act', 'call', {}, toCall >= my.chips ? 'Call all-in' : `Match the ${state.currentBet} bet`);
    }
    if (canRaise) {
      const isBet = state.currentBet === 0;
      act(isBet ? `Bet ${this.raiseTo}` : `Raise to ${this.raiseTo}`, 'tbl-act', 'raise',
        { amount: this.raiseTo },
        this.raiseTo >= maxTo ? 'All-in' : isBet ? 'Open the betting' : 'Raise the bet');
    }
    box.appendChild(actions);

    if (canRaise) {
      const raiseRow = el('div', 'tbl-chips-row');
      for (const d of [1, 5, 25, 100]) {
        const b = el('button', `tbl-chip chip${d}`, `+${d}`);
        b.type = 'button';
        b.title = `Add ${d} to your raise`;
        b.disabled = this.raiseTo + d > maxTo;
        b.addEventListener('click', () => {
          this.raiseTo = Math.min(maxTo, this.raiseTo + d);
          this.render(this.state);
        });
        raiseRow.appendChild(b);
      }
      const min = el('button', 'tbl-small-btn', 'Min');
      min.type = 'button';
      min.disabled = minTo >= maxTo;
      min.addEventListener('click', () => {
        this.raiseTo = minTo;
        this.render(this.state);
      });
      const pot = el('button', 'tbl-small-btn', 'Pot');
      pot.type = 'button';
      pot.disabled = true; // replaced below once computed
      const potRaise = Math.min(maxTo, state.pot + toCall + state.currentBet);
      pot.disabled = false;
      pot.addEventListener('click', () => {
        this.raiseTo = Math.max(minTo, potRaise);
        this.render(this.state);
      });
      const allIn = el('button', 'tbl-small-btn', `All in (${maxTo})`);
      allIn.type = 'button';
      allIn.addEventListener('click', () => {
        this.raiseTo = maxTo;
        this.render(this.state);
      });
      raiseRow.append(min, pot, allIn);
      box.appendChild(raiseRow);
      box.appendChild(el('div', 'tbl-mybet',
        this.raiseTo >= maxTo ? `All-in for ${maxTo}` : `Raise to ${this.raiseTo}`));
      box.appendChild(el('p', 'tbl-note',
        `Click chips to size your raise, then confirm${state.deadline ? ' — the timer is running' : ''}.`));
    } else if (!canCheck) {
      box.appendChild(el('p', 'tbl-note', `Calling costs ${toCall} — more than a raise would be worth, so no raise button.`));
    }
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const box = el('div', 'tbl over');
    const lookups = this.lookups();
    celebrate(state.winners, this.api.me, 'poker');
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
