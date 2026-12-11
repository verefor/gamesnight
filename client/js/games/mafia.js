// Mafia client UI. Renders the per-player view sent by the server — roles,
// Mafia teammates, the Doctor's save and the Detective's results never leave
// their owners' views. Discussion happens in the room chat; the board shows
// your role card, the day/night log, the night action panel and the vote.
import { el, pipsRow, selectControl, settingsScreen, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

export class MafiaUi extends TableUi {
  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'night': return this.buildNight(state);
      case 'vote': return this.buildVote(state);
      case 'over': return this.buildOver(state);
      default: return this.buildDay(state);
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Mafia', control: selectControl([
        { v: 0, label: 'Auto — by player count' }, { v: 1, label: '1 mafia' },
        { v: 2, label: '2 mafia' }, { v: 3, label: '3 mafia' },
      ], s.mafiaCount, send('mafiaCount')) },
      { label: 'Doctor', control: selectControl([
        { v: 1, label: 'On — saves one player per night' }, { v: 0, label: 'Off' },
      ], s.doctor ? 1 : 0, (v) => send('doctor')(v === '1')) },
      { label: 'Detective', control: selectControl([
        { v: 1, label: 'On — investigates one player per night' }, { v: 0, label: 'Off' },
      ], s.detective ? 1 : 0, (v) => send('detective')(v === '1')) },
      { label: 'Night timer', control: selectControl([
        { v: 0, label: 'Off — wait until everyone acts' }, { v: 20, label: '20 seconds' },
        { v: 30, label: '30 seconds' }, { v: 45, label: '45 seconds' },
      ], s.nightSeconds, send('nightSeconds')) },
      { label: 'Discussion timer', control: selectControl([
        { v: 0, label: 'Off — someone must call the vote' }, { v: 60, label: '60 seconds' },
        { v: 90, label: '90 seconds' }, { v: 120, label: '2 minutes' },
      ], s.discussSeconds, send('discussSeconds')) },
      { label: 'Reveal roles on death', control: selectControl([
        { v: 1, label: 'Yes' }, { v: 0, label: 'No — roles stay secret' },
      ], s.revealRoles ? 1 : 0, (v) => send('revealRoles')(v === '1')) },
    ];
    return settingsScreen({
      title: '🔪 Mafia — table settings',
      subtitle: 'The town sleeps while the Mafia strike. Debate by day, vote the killers out before they outnumber you.',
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

  // ---------- shared pieces ----------

  roleCard(state) {
    const r = state.role;
    if (r === 'spectator') {
      const card = el('div', 'sf-card');
      card.appendChild(el('div', 'sf-card-role', 'Spectator'));
      card.appendChild(el('p', 'sf-card-sub', 'You joined mid-game — the next round you get a role.'));
      return card;
    }
    if (r === 'dead') {
      const card = el('div', 'sf-card spy');
      card.appendChild(el('div', 'sf-card-role', '💀 You are out'));
      card.appendChild(el('p', 'sf-card-sub', 'Watch the town finish it — dead players tell no tales.'));
      return card;
    }
    if (r === 'mafia') {
      const card = el('div', 'sf-card spy');
      card.appendChild(el('div', 'sf-card-role', 'YOU ARE MAFIA'));
      const mates = el('div', 'sf-roles');
      for (const id of state.teammates || []) {
        if (id === this.api.me) continue;
        mates.appendChild(el('span', 'sf-role', this.api.nameOf(id) || '?'));
      }
      if (mates.childNodes.length) card.appendChild(mates);
      card.appendChild(el('p', 'sf-card-sub',
        'Pick your victim each night, then lie your way through the day.'));
      return card;
    }
    const card = el('div', 'sf-card crew');
    const names = { doctor: 'YOU ARE THE DOCTOR', detective: 'YOU ARE THE DETECTIVE', villager: 'YOU ARE A VILLAGER' };
    const tips = {
      doctor: 'Each night, choose one player to protect — guess the Mafia\'s target right and nobody dies.',
      detective: 'Each night, investigate one player — you learn whether they are Mafia. Trust your gut, share it wisely.',
      villager: 'No powers — just your wits. Listen hard by day, and vote the killers out.',
    };
    card.appendChild(el('div', 'sf-card-role', names[r] || names.villager));
    if (r === 'detective' && (state.investigations || []).length) {
      for (const inv of state.investigations) {
        card.appendChild(el('p', 'sf-tip',
          `🔎 ${inv.name} is ${inv.mafia ? 'GUILTY — Mafia!' : 'innocent'}.`));
      }
    }
    card.appendChild(el('p', 'sf-card-sub', tips[r] || tips.villager));
    return card;
  }

  logList(state) {
    const box = el('div', 'mf-log');
    for (const line of state.log || []) box.appendChild(el('p', null, line));
    return box;
  }

  // Target grid over the living players (optionally including self), styled
  // like Mafia's suspect grid. Optionally pre-selects a current choice.
  targetGrid(state, { includeSelf = false, selected = null, onPick }) {
    const lookups = this.lookups();
    const grid = el('div', 'sf-suspects');
    for (const p of state.players || []) {
      if (p.dead) continue;
      if (p.id === this.api.me && !includeSelf) continue;
      const btn = el('button', 'sf-suspect' + (selected === p.id ? ' selected' : ''));
      btn.type = 'button';
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(p.id) || '#5b6474';
      btn.append(dot, el('span', 'tbl-name', lookups.nameOf(p.id) || p.name || '?'));
      btn.addEventListener('click', () => onPick(p.id));
      grid.appendChild(btn);
    }
    return grid;
  }

  waiting() {
    return el('div', 'sf-waiting', '⏳');
  }

  // ---------- night phase ----------

  buildNight(state) {
    const box = el('div', 'tbl table mafia');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', `🌙 Night ${state.round}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator' || state.role === 'dead') {
      box.appendChild(el('p', 'tbl-note', 'The town sleeps — you watch.'));
      box.appendChild(this.logList(state));
      return box;
    }

    if (state.role === 'mafia') {
      if (state.myPending) {
        box.appendChild(el('p', 'tbl-note', 'Choose tonight\'s victim — pick quietly.'));
        box.appendChild(this.targetGrid(state, { selected: state.nightTarget, onPick: (id) => this.api.send('mafiaTarget', { target: id }) }));
      } else {
        box.appendChild(el('p', 'tbl-note', 'The family has chosen. Dawn comes soon…'));
        box.appendChild(this.waiting());
      }
    } else if (state.role === 'doctor') {
      if (state.myPending) {
        box.appendChild(el('p', 'tbl-note', 'Who will you protect tonight? (You may save yourself.)'));
        box.appendChild(this.targetGrid(state, { includeSelf: true, selected: state.doctorSave, onPick: (id) => this.api.send('doctorSave', { target: id }) }));
        box.appendChild(this.skipActions(() => this.api.send('doctorSave', { target: null })));
      } else {
        box.appendChild(this.waiting());
      }
    } else if (state.role === 'detective') {
      if (state.myPending) {
        box.appendChild(el('p', 'tbl-note', 'Who will you investigate tonight?'));
        box.appendChild(this.targetGrid(state, { onPick: (id) => this.api.send('detectiveCheck', { target: id }) }));
        box.appendChild(this.skipActions(() => this.api.send('detectiveCheck', { target: null })));
      } else {
        box.appendChild(this.waiting());
      }
    } else {
      box.appendChild(el('p', 'tbl-note', 'You sleep. The night plays out…'));
      box.appendChild(this.waiting());
    }
    box.appendChild(this.logList(state));
    return box;
  }

  skipActions(onSkip) {
    const actions = el('div', 'tbl-actions');
    const skip = el('button', 'tbl-act-alt', 'Skip tonight');
    skip.type = 'button';
    skip.addEventListener('click', onSkip);
    actions.appendChild(skip);
    return actions;
  }

  // ---------- day phase ----------

  buildDay(state) {
    const box = el('div', 'tbl table mafia');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', `☀️ Day ${state.round}`));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    box.appendChild(this.roleCard(state));

    if (state.role === 'spectator' || state.role === 'dead') {
      box.appendChild(el('p', 'tbl-note', 'The town debates — you watch.'));
      box.appendChild(this.logList(state));
      return box;
    }

    const actions = el('div', 'tbl-actions');
    const accuse = el('button', 'tbl-act-alt', '🔔 Call the vote');
    accuse.type = 'button';
    accuse.addEventListener('click', () => this.api.send('accuse'));
    actions.appendChild(accuse);
    box.appendChild(actions);
    box.appendChild(el('p', 'mf-hint',
      'Discuss in the chat — who was quiet? Who accused too fast? Call the vote when the town is ready.'));
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- vote phase ----------

  buildVote(state) {
    const box = el('div', 'tbl table mafia');
    const head = el('div', 'tbl-head');
    head.appendChild(el('h2', 'tbl-title', 'Who hangs?'));
    head.appendChild(this.timerNode(state));
    box.appendChild(head);

    if (state.role === 'spectator' || state.role === 'dead') {
      box.appendChild(el('p', 'tbl-note', 'A vote is running — you watch.'));
      box.appendChild(this.logList(state));
      return box;
    }
    const lookups = this.lookups();
    const grid = el('div', 'sf-suspects');
    for (const p of state.players || []) {
      if (p.dead || p.id === this.api.me) continue;
      const btn = el('button', 'sf-suspect' + (state.myVote === p.id ? ' selected' : ''));
      btn.type = 'button';
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(p.id) || '#5b6474';
      btn.append(dot, el('span', 'tbl-name', lookups.nameOf(p.id) || p.name || '?'));
      btn.addEventListener('click', () => this.api.send('vote', { suspect: p.id }));
      grid.appendChild(btn);
    }
    box.appendChild(grid);
    box.appendChild(el('p', 'tbl-note', state.myVote
      ? 'Vote in — click another suspect to change it.'
      : 'Pick who you think is Mafia. Most votes wins; a tie lynches nobody.'));
    const wrap = el('div', 'sf-voted');
    wrap.appendChild(pipsRow(state.voted || [], lookups));
    const living = (state.players || []).filter((p) => !p.dead && p.id !== this.api.me).length;
    wrap.appendChild(el('span', 'tbl-ready-status', `${(state.voted || []).length}/${living} voted`));
    box.appendChild(wrap);
    box.appendChild(this.logList(state));
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const r = state.result || {};
    celebrate(r.winners, this.api.me, 'mafia');
    const box = el('div', 'tbl over mafia');
    const youWon = (r.winners || []).includes(this.api.me);
    const title = el('h2', 'tbl-title ' + (youWon ? 'win' : 'lose'));
    title.textContent = r.winner === 'mafia' ? '🔪 The Mafia win!' : '🎉 The town wins!';
    box.appendChild(title);

    const line = el('p', 'tbl-sub');
    const reasons = {
      kill: 'The Mafia evened the numbers.',
      lynch: 'The town voted out the last Mafia.',
      fled: 'Too many players left the game.',
    };
    line.textContent = reasons[r.reason] || '';
    box.appendChild(line);

    const lookups = this.lookups();
    const reveal = el('div', 'sf-reveal');
    reveal.appendChild(el('div', 'sf-kicker', 'Who was who:'));
    const grid = el('div', 'sf-roles');
    for (const [id, role] of Object.entries(r.roles || {})) {
      const chip = el('span', 'mf-reveal');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(id) || '#5b6474';
      chip.append(dot, el('span', 'sf-reveal-name', lookups.nameOf(id) || '?'), el('span', 'sf-role', role));
      grid.appendChild(chip);
    }
    reveal.appendChild(grid);
    box.appendChild(reveal);

    const winRow = el('div', 'sf-reveal-row');
    winRow.appendChild(el('span', 'sf-kicker', 'Winners:'));
    winRow.appendChild(pipsRow(r.winners || [], lookups));
    box.appendChild(winRow);

    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}
