// Scattergories client UI. Renders the per-player view sent by the server:
// the settings screen, the round sheet (one input per category under the big
// rolled letter), the round reveal with everyone's answers (duplicates struck
// through) and the final standings. The client only ever sends the whole
// sheet — the server validates letters, repeats and (optionally) the
// dictionary, so rejected submissions come back as warn toasts and the
// player's previous sheet stays.
import { el, pipsRow, selectControl, settingsScreen, standingsList, filterWordInput, TableUi } from './shared.js';
import { celebrate } from '../celebrate.js';

const ANSWER_MAX = 40;

export class ScattergoriesUi extends TableUi {
  drafts = [];     // in-progress answers, one per category
  roundKey = null; // round|letter the drafts belong to
  _focusIdx = -1;  // category input that had focus before the last render
  _draftTimer = null; // pending debounced draft autosave

  destroy() {
    if (this._draftTimer) clearTimeout(this._draftTimer);
    super.destroy();
  }

  // Any player action re-broadcasts everyone's view and re-renders the board —
  // capture which sheet input had focus BEFORE the wipe so it can be restored
  // (with its draft) on the fresh input.
  render(state) {
    const ae = document.activeElement;
    this._focusIdx = ae && ae.classList && ae.classList.contains('sc-input')
      ? Number(ae.dataset.idx ?? -1)
      : -1;
    if (state.phase === 'play') {
      // New round (or first view of one) → fresh drafts from the server sheet.
      const key = state.round + '|' + state.letter;
      if (key !== this.roundKey) {
        this.roundKey = key;
        this.drafts = Array.isArray(state.answers)
          ? state.answers.slice(0, state.categories.length)
          : state.categories.map(() => '');
      }
    } else if (state.phase !== 'roundEnd') {
      this.roundKey = null;
    }
    super.render(state);
  }

  build(state) {
    switch (state.phase) {
      case 'settings': return this.buildSettings(state);
      case 'roundEnd': return this.buildRoundEnd(state);
      case 'over': return this.buildOver(state);
      default: return this.buildPlay(state);
    }
  }

  // ---------- settings phase ----------

  buildSettings(state) {
    const s = state.settings;
    const send = (key) => (value) => this.api.send('setSettings', { settings: { [key]: value } });
    const rows = [
      { label: 'Rounds', control: selectControl(
        [1, 2, 3, 4, 5].map((v) => ({ v, label: v === 1 ? '1 round' : `${v} rounds` })), s.rounds, send('rounds')) },
      { label: 'Answer timer', control: selectControl([
        { v: 0, label: 'Off — until everyone submits' }, { v: 30, label: '30 seconds' },
        { v: 45, label: '45 seconds' }, { v: 60, label: '60 seconds' },
        { v: 90, label: '90 seconds' }, { v: 120, label: '120 seconds' },
        { v: 180, label: '180 seconds' },
      ], s.answerSeconds, send('answerSeconds')) },
      { label: 'Categories per sheet', control: selectControl(
        [4, 6, 8, 10, 12].map((v) => ({ v, label: `${v} categories` })), s.categories, send('categories')) },
      { label: 'Strict word list', control: selectControl([
        { v: 'no', label: 'Off — proper nouns allowed' }, { v: 'yes', label: 'On — dictionary words only' },
      ], s.strictWords ? 'yes' : 'no', (v) => send('strictWords')(v === 'yes')) },
    ];
    return settingsScreen({
      title: '✏️ Scattergories — table settings',
      subtitle: 'Roll a letter and fill every category with an answer starting with it. Matching answers score nothing.',
      rows,
      notes: [
        'One point per category — but if another player wrote the same answer, it scores nothing for either of you.',
        'Answers can be re-submitted until the round ends — later sheets replace earlier ones.',
        'Strict word list on: every word of an answer must be in the built-in dictionary — no proper nouns.',
      ],
      ready: {
        ids: Object.keys(state.ready || {}),
        players: state.players,
        amReady: !!state.ready[this.api.me],
        onToggle: () => this.api.send('ready'),
        lookups: this.lookups(),
      },
    });
  }

  // ---------- play phase: the sheet ----------

  buildPlay(state) {
    const box = el('div', 'scattergories play');
    const head = el('div', 'bg-head');
    head.append(el('h2', 'bg-title', '✏️ Scattergories'), this.timerNode(state));
    box.appendChild(head);

    const card = el('div', 'sc-letter-card');
    card.appendChild(el('div', 'sc-letter', state.letter));
    const info = el('div', 'sc-letter-info');
    info.appendChild(el('div', 'sc-round', `Round ${state.round} of ${state.rounds}`));
    info.appendChild(el('div', 'sc-letter-note', 'Every answer must start with this letter.'));
    card.appendChild(info);
    box.appendChild(card);

    const rows = el('div', 'sc-rows');
    (state.categories || []).forEach((cat, i) => {
      const row = el('div', 'sc-row');
      const label = el('label', null, cat);
      label.htmlFor = `sc-input-${i}`;
      const input = el('input', 'sc-input');
      input.type = 'text';
      input.id = `sc-input-${i}`;
      input.maxLength = ANSWER_MAX;
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.dataset.idx = String(i);
      input.value = this.drafts[i] || '';
      input.addEventListener('input', () => {
        input.value = filterWordInput(input.value, ANSWER_MAX);
        this.drafts[i] = input.value;
        this.scheduleDraftSync(state);
      });
      input.addEventListener('blur', () => this.flushDraftSync(state));
      input.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const next = rows.querySelector(`.sc-input[data-idx="${i + 1}"]`);
        if (next) next.focus();
        else this.submitSheet(state);
      });
      row.append(label, input);
      rows.appendChild(row);
    });
    box.appendChild(rows);

    const actions = el('div', 'tbl-actions');
    const btn = el('button', 'tbl-act', 'Submit answers');
    btn.type = 'button';
    btn.addEventListener('click', () => this.submitSheet(state));
    actions.appendChild(btn);
    box.appendChild(actions);

    const submitted = state.submitted || [];
    const total = Object.keys(state.scores || {}).length;
    const wrap = el('div', 'sc-submitted');
    wrap.appendChild(pipsRow(submitted, this.lookups()));
    wrap.appendChild(el('span', 'tbl-ready-status', `${submitted.length}/${total} sheets in`));
    box.appendChild(wrap);

    box.appendChild(this.countsRow(state));
    if (this._focusIdx >= 0) {
      queueMicrotask(() => {
        const input = box.querySelector(`.sc-input[data-idx="${this._focusIdx}"]`);
        if (!input) return;
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end); // caret back where the user left off
      });
    }
    return box;
  }

  submitSheet(state) {
    if (this._draftTimer) {
      clearTimeout(this._draftTimer);
      this._draftTimer = null;
    }
    const answers = (state.categories || []).map((_, i) => this.drafts[i] || '');
    this.api.send('submit', { answers });
  }

  // Autosave the sheet while typing (debounced): the server keeps the latest
  // draft so the buzzer takes a player's written words even if they never
  // hit submit. Blur flushes immediately.
  scheduleDraftSync(state) {
    if (this._draftTimer) clearTimeout(this._draftTimer);
    this._draftTimer = setTimeout(() => {
      this._draftTimer = null;
      this.flushDraftSync(state);
    }, 600);
  }

  flushDraftSync(state) {
    if (this._draftTimer) {
      clearTimeout(this._draftTimer);
      this._draftTimer = null;
    }
    if (!state || state.phase !== 'play') return;
    this.api.send('draft', { answers: (state.categories || []).map((_, i) => this.drafts[i] || '') });
  }

  // Running totals, most points first — same layout as Boggle's counts row.
  countsRow(state) {
    const row = el('div', 'bg-counts');
    const ids = Object.entries(state.scores || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [pid, pts] of ids) {
      const mine = pid === this.api.me;
      const item = el('span', 'bg-count' + (mine ? ' me' : ''));
      const dot = el('span', 'pip');
      dot.style.background = this.api.colorOf(pid) || '#5b6474';
      dot.title = this.api.nameOf(pid) || 'Player';
      const name = mine ? 'You' : (this.api.nameOf(pid) || '?');
      item.append(dot, el('span', null, `${name}: ${pts}`));
      row.appendChild(item);
    }
    return row;
  }

  // ---------- roundEnd: the reveal + veto vote ----------

  buildRoundEnd(state) {
    const box = el('div', 'scattergories roundend');
    const head = el('div', 'bg-head');
    head.append(el('h2', 'bg-title', `Round ${state.round} — the answers`), this.timerNode(state));
    box.appendChild(head);
    box.appendChild(el('p', 'bg-sub', 'Matching answers score nothing — and the table can veto words that don\'t fit.'));

    const lookups = this.lookups();
    const tableWrap = el('div', 'sc-table-wrap');
    tableWrap.appendChild(this.answerTable(state.categories, state.results || [], lookups, {
      votable: true,
      me: this.api.me,
      onVeto: (target, category) => this.api.send('veto', { target, category }),
    }));
    box.appendChild(tableWrap);
    box.appendChild(el('p', 'bg-hint',
      'Hit the red ✕ next to another player\'s word to veto it — vetoed words score nothing. You can\'t veto your own words.'));

    box.appendChild(el('div', 'sc-kicker', 'So far:'));
    box.appendChild(standingsList({
      entries: state.standings || [],
      winners: [],
      lookups,
      unit: 'pts',
    }));

    // No timer here: the round continues when every player votes to.
    const last = state.round >= state.rounds;
    const ids = Object.keys(state.ready || {});
    const amReady = !!state.ready[this.api.me];
    const wrap = el('div', 'tbl-ready');
    const btn = el('button', 'tbl-ready-btn ' + (amReady ? 'on' : 'off'),
      amReady ? '✓ Ready — click to back out' : (last ? 'Final results' : 'Continue'));
    btn.type = 'button';
    btn.addEventListener('click', () => this.api.send('ready'));
    wrap.appendChild(btn);
    wrap.appendChild(pipsRow(ids, lookups));
    wrap.appendChild(el('div', 'tbl-ready-status',
      `${ids.length}/${(state.standings || []).length} voted to continue`));
    box.appendChild(wrap);
    return box;
  }

  // ---------- over ----------

  buildOver(state) {
    const result = state.result || { entries: [], winners: [] };
    celebrate(result.winners, this.api.me, 'scattergories');
    const win = result.winners.includes(this.api.me);
    const box = el('div', 'scattergories over');
    const names = result.winners.map((id) => this.api.nameOf(id) || '?').join(' & ');
    box.appendChild(el('h2', 'bg-title ' + (win ? 'win' : 'lose'),
      names ? `🏆 ${names}` : 'Everyone matched — no winner!'));
    box.appendChild(el('p', 'bg-sub', win ? 'You beat the duplicates!' : 'All rounds played — answers compared.'));

    box.appendChild(standingsList({
      entries: result.entries,
      winners: result.winners,
      lookups: this.lookups(),
      unit: 'pts',
    }));

    // Every played round as a questions × players answer table.
    const lookups = this.lookups();
    for (const h of state.history || []) {
      box.appendChild(el('div', 'sc-kicker', `Round ${h.round} — letter ${h.letter}`));
      const wrap = el('div', 'sc-table-wrap');
      wrap.appendChild(this.answerTable(h.categories, h.entries || [], lookups));
      box.appendChild(wrap);
    }
    box.appendChild(el('p', 'bg-hint', 'Vote below on what happens next.'));
    return box;
  }

  // The results grid: one row per category (the question), one column per
  // player. Green = the answer scored, red = it didn't (duplicates and vetoed
  // words struck through); blanks render as a dash. With opts.votable each of
  // OTHER players' answers gets a red ✕ button — click to veto, click again
  // (it turns into ↺) to take the veto back.
  answerTable(categories, entries, lookups, opts = {}) {
    const table = el('table', 'sc-table');
    const thead = el('thead');
    const headRow = el('tr');
    headRow.appendChild(el('th', null, 'Category'));
    for (const e of entries) {
      const th = el('th');
      const dot = el('span', 'pip');
      dot.style.background = lookups.colorOf(e.id) || '#5b6474';
      dot.title = lookups.nameOf(e.id) || 'Player';
      th.append(dot, el('span', null, lookups.nameOf(e.id) || '?'));
      headRow.appendChild(th);
    }
    thead.appendChild(headRow);
    table.appendChild(thead);

    const tbody = el('tbody');
    (categories || []).forEach((cat, i) => {
      const tr = el('tr');
      tr.appendChild(el('td', 'cat', cat));
      for (const e of entries) {
        const a = (e.answers || [])[i]
          || { text: '', pts: 0, dup: false, vetoed: false, vetoes: 0, mine: false };
        if (!a.text) {
          tr.appendChild(el('td', 'blank', '—'));
          continue;
        }
        let cls = a.pts > 0 ? 'hit' : 'miss';
        if (a.dup) cls += ' dup';
        if (a.vetoed) cls += ' veto';
        if (a.mine) cls += ' mine';
        const label = a.vetoed
          ? `🚫 ${a.text}${a.vetoes > 1 ? ` ×${a.vetoes}` : ''}`
          : (a.pts > 0 ? `${a.text} +${a.pts}` : a.text);
        const td = el('td', cls);
        const cell = el('span', 'sc-cell');
        cell.appendChild(el('span', null, label));
        // No ✕ on words that are already disqualified by the duplicate rule —
        // they score nothing with or without a veto.
        if (opts.votable && e.id !== opts.me && !a.dup) {
          const x = el('button', 'sc-x', a.vetoed ? '↺' : '✕');
          x.type = 'button';
          x.title = a.vetoed
            ? `Take the veto back (${a.vetoes} so far)`
            : 'Veto — this word doesn\'t fit the category';
          x.setAttribute('aria-label', `Veto ${a.text}`);
          x.addEventListener('click', () => opts.onVeto(e.id, i));
          cell.appendChild(x);
        }
        td.appendChild(cell);
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    });
    table.appendChild(tbody);
    return table;
  }
}
