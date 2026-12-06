// Hangman client UI. Renders the per-player view sent by the server
// (client never knows the secret word unless the server says so).
// Round-based: every player sets one secret word per game; scores accumulate
// and the final standings show on the results screen.
import { el, letterGrid, wordDisplay, filterWordInput, standingsList } from './shared.js';
import { celebrate } from '../celebrate.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

export class HangmanUi {
  // api: { me, nameOf(id), colorOf(id), send(action, data), showLobby() }
  constructor({ root, api }) {
    this.root = root;
    this.api = api;
    this.state = null;
  }

  render(state) {
    this.state = state;
    this.root.textContent = '';
    this.root.appendChild(this.build(state));
  }

  destroy() {
    this.root.textContent = '';
    this.state = null;
  }

  build(state) {
    switch (state.phase) {
      case 'setup': return this.buildSetup(state);
      case 'guess': return this.buildGuess(state);
      case 'over': return this.buildOver(state);
      default: return el('div', 'hm-loading', '…');
    }
  }

  // "Round 2 of 5" header + running scoreboard.
  buildHeader(state) {
    const head = el('div', 'hm-head');
    if (state.totalRounds) {
      head.appendChild(el('span', 'hm-round', `Round ${state.round} of ${state.totalRounds}`));
    }
    const scores = state.scores || {};
    if (Object.keys(scores).length) {
      const row = el('div', 'hm-scores');
      for (const [id, pts] of Object.entries(scores)) {
        const chip = el('span', 'hm-score' + (pts > 0 ? ' scored' : ''));
        const dot = el('span', 'pip');
        dot.style.background = this.api.colorOf?.(id) || '#5b6474';
        chip.append(dot, el('span', null, `${this.api.nameOf(id) || '?'} ${pts}`));
        row.appendChild(chip);
      }
      head.appendChild(row);
    }
    return head;
  }

  // Result banner for the round that just ended (shown above the next one).
  buildLastRound(state) {
    const lr = state.lastRound;
    if (!lr) return null;
    const names = (lr.winners || []).map((id) => this.api.nameOf(id) || '?').join(' & ');
    let text;
    if (lr.win === true) text = `Round ${lr.round}: “${lr.word}” — 🎉 ${names} scored`;
    else if (lr.win === false) text = `Round ${lr.round}: “${lr.word}” hung — 💀 ${names} takes the point`;
    else text = `Round ${lr.round} was cancelled — nobody scores`;
    return el('p', 'hm-last-round', text);
  }

  buildSetup(state) {
    const box = el('div', 'hangman setup');
    box.appendChild(this.buildHeader(state));
    const banner = this.buildLastRound(state);
    if (banner) box.appendChild(banner);
    if (state.role === 'master') {
      box.appendChild(el('h2', 'hm-title', 'Pick a secret word'));
      box.appendChild(el('p', 'hm-sub', 'Only you can see it. Letters, spaces, hyphens and apostrophes.'));
      const form = el('form', 'hm-word-form');
      const input = el('input');
      input.maxLength = 24;
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = 'e.g. SILVER LINING';
      input.autofocus = true;
      input.addEventListener('input', () => {
        input.value = filterWordInput(input.value);
      });
      const btn = el('button', 'hm-primary', 'Start the round');
      form.append(input, btn);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        const word = input.value.trim();
        if (word.length >= 2) this.api.send('setWord', { word });
      });
      box.appendChild(form);
    } else {
      box.appendChild(el('h2', 'hm-title', 'Hangman'));
      const masterName = this.api.nameOf(state.master) || 'The word master';
      box.appendChild(el('p', 'hm-sub', `${masterName} is picking a secret word…`));
      box.appendChild(el('div', 'hm-waiting', '⏳'));
    }
    return box;
  }

  buildGuess(state) {
    const box = el('div', 'hangman guess');
    box.appendChild(this.buildHeader(state));
    const top = el('div', 'hm-top');
    top.appendChild(gallows(state.misses));

    const mid = el('div', 'hm-mid');
    mid.appendChild(wordDisplay(state.masked));
    const isTurn = !!state.isTurn;
    if (state.role === 'master') {
      mid.appendChild(el('p', 'hm-status', `Your word: ${state.word} — enjoy the show.`));
    } else if (isTurn) {
      mid.appendChild(el('p', 'hm-status your-turn', 'Your turn — pick a letter'));
    } else {
      mid.appendChild(el('p', 'hm-status', `Waiting for ${this.api.nameOf(state.turn) || '…'}…`));
    }
    const misses = el('div', 'hm-misses');
    misses.title = `${state.misses} of ${state.maxMisses} wrong guesses`;
    for (let i = 0; i < state.maxMisses; i++) {
      misses.appendChild(el('span', 'miss-mark' + (i < state.misses ? ' spent' : ''), '✗'));
    }
    mid.appendChild(misses);
    top.appendChild(mid);
    box.appendChild(top);

    const usedCorrect = new Set(state.masked.match(/[A-Z]/g) || []);
    const usedWrong = new Set(state.guessed.filter((l) => !usedCorrect.has(l)));
    box.appendChild(letterGrid({
      usedCorrect,
      usedWrong,
      disabled: !isTurn,
      onPick: (letter) => this.api.send('guessLetter', { letter }),
    }));

    if (state.role === 'guesser') {
      const form = el('form', 'hm-word-guess');
      const input = el('input');
      input.maxLength = 24;
      input.autocomplete = 'off';
      input.spellcheck = false;
      input.placeholder = 'Guess';
      input.addEventListener('input', () => {
        input.value = filterWordInput(input.value);
      });
      const btn = el('button', 'hm-secondary', 'Guess word');
      btn.disabled = !isTurn;
      form.append(input, btn);
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!isTurn) return;
        const word = input.value.trim();
        if (word.length >= 2) this.api.send('guessWord', { word });
        input.value = '';
      });
      box.appendChild(form);
    }
    return box;
  }

  buildOver(state) {
    const winners = state.result?.winners || [];
    const amWinner = winners.includes(this.api.me);
    celebrate(winners, this.api.me, 'hangman');
    const box = el('div', 'hangman over');
    box.appendChild(el('h2', 'hm-title ' + (amWinner ? 'win' : 'lose'),
      amWinner ? '🎉 You win!' : 'Game over'));
    box.appendChild(el('p', 'hm-sub', 'Every word has been set — final scores:'));
    box.appendChild(standingsList({
      entries: state.result?.entries,
      winners,
      lookups: { colorOf: (id) => this.api.colorOf?.(id), nameOf: (id) => this.api.nameOf(id) },
      unit: 'pts',
    }));
    if (state.word) {
      box.appendChild(el('p', 'hm-hint', `Last word: ${state.word}`));
    }
    box.appendChild(el('p', 'hm-hint', 'Vote below on what happens next.'));
    return box;
  }
}

// Gallows frame + one victim part per miss.
function gallows(misses) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'hm-gallows');
  svg.setAttribute('viewBox', '0 0 120 140');
  svg.setAttribute('width', '150');
  svg.setAttribute('height', '175');
  const add = (d, cls) => {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    p.setAttribute('class', cls);
    svg.appendChild(p);
  };
  add('M20 135 H100', 'frame'); // base
  add('M35 135 V15', 'frame'); // pole
  add('M35 15 H75', 'frame'); // beam
  add('M75 15 V30', 'frame'); // rope
  add('M75 30 a12 12 0 1 0 0.1 0', 'part'); // head
  add('M75 54 V95', 'part'); // body
  add('M75 62 L55 80', 'part'); // left arm
  add('M75 62 L95 80', 'part'); // right arm
  add('M75 95 L58 125', 'part'); // left leg
  add('M75 95 L92 125', 'part'); // right leg
  svg.querySelectorAll('.part').forEach((p, i) => {
    if (i >= misses) p.style.display = 'none';
  });
  return svg;
}
