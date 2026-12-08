// Uno: the classic shedding game. Match the top of the discard pile by color
// or symbol; Wilds let you pick the color, Skips/Reverses/+2s mess with the
// turn order. First player to shed their whole hand wins; everyone else is
// ranked by the cards they were stuck holding.
//
// On launch there is a settings page (phase 'settings') where any player can
// configure the table — the draw rule (official "draw one" vs the house
// "draw until playable"), whether the UNO call is enforced (one card left
// opens a catch window, official two-card penalty on a catch) and the turn
// timer. When everyone is ready the cards are dealt.
//
// Privacy: hands are private. A player's view contains their own cards only;
// everyone else appears as a card count. The discard top, the active color
// (after a Wild) and the deck size are public.
//
// Play flow: settings → play (turns rotate; Reverse flips the direction) →
// over. The game ends the moment a player sheds their last card.
//
// Tests can inject a fixed deck via `create(ctx)` with `ctx.deck` (the draw
// pile, dealt as-is: one card per player per pass, then the first flip) and
// `ctx.rng` (also drives AFK auto-play and random Wild color picks). The UNO
// catch window can be shortened with `ctx.unoWindowMs`.

import { clampInt, shuffle, GameTimer, ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'uno',
  name: 'Uno',
  desc: 'Match the pile by color or symbol — wilds, skips and +2s. First to shed their hand wins.',
  category: 'card',
  minPlayers: 2,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  drawRule: 'one', // 'one' = official draw-one, 'until' = draw until playable
  unoCall: true, // calling "UNO" at one card is enforced; others can catch you
  turnSeconds: 30, // per-turn timer; 0 = off
};

// Validate a partial settings patch (never trust the client); only sane
// fields come back.
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.drawRule !== undefined) out.drawRule = patch.drawRule === 'until' ? 'until' : 'one';
  if (patch.unoCall !== undefined) out.unoCall = Boolean(patch.unoCall);
  if (patch.turnSeconds !== undefined) out.turnSeconds = clampInt(patch.turnSeconds, 0, 300, prev.turnSeconds);
  return out;
}

export const COLORS = ['R', 'Y', 'G', 'B'];
const COLOR_NAMES = { R: 'Red', Y: 'Yellow', G: 'Green', B: 'Blue' };
const FACE_NAMES = { S: 'Skip', R: 'Reverse', D: 'Draw Two' };

// 108-card deck: per color one 0 and two each of 1–9/Skip/Reverse/+2, plus
// 4 Wild ('W') and 4 Wild Draw Four ('WF').
export function buildUnoDeck() {
  const cards = [];
  for (const c of COLORS) {
    cards.push(c + '0');
    for (const f of ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'S', 'R', 'D']) {
      cards.push(c + f, c + f);
    }
  }
  for (let i = 0; i < 4; i++) cards.push('W', 'WF');
  return cards;
}

// 'R7' → 'Red 7', 'RS' → 'Red Skip', 'W' → 'Wild', 'WF' → 'Wild Draw Four'
export function cardName(code) {
  if (code === 'W') return 'Wild';
  if (code === 'WF') return 'Wild Draw Four';
  return `${COLOR_NAMES[code[0]]} ${FACE_NAMES[code[1]] || code[1]}`;
}

// Can `code` land on a pile whose top is `top` with `activeColor` in force?
// Wilds always land; otherwise match the color or the face symbol.
export function isPlayable(code, activeColor, top) {
  if (code === 'W' || code === 'WF') return true;
  if (activeColor && code[0] === activeColor) return true;
  return Boolean(top) && code.slice(1) === top.slice(1);
}

// Hand display order: colors R Y G B with wilds last; numbers low→high, then
// Skip/Reverse/+2, then Wild before Wild+4.
const COLOR_ORDER = { R: 0, Y: 1, G: 2, B: 3, W: 4 };
const FACE_ORDER = { S: 10, R: 11, D: 12, F: 13 };
function handSort(a, b) {
  const ca = COLOR_ORDER[a[0]];
  const cb = COLOR_ORDER[b[0]];
  if (ca !== cb) return ca - cb;
  const fa = FACE_ORDER[a[1]] ?? Number(a[1]);
  const fb = FACE_ORDER[b[1]] ?? Number(b[1]);
  return fa - fb;
}

const HAND_SIZE = 7;
const UNO_WINDOW_MS = 8000; // how long others have to catch a missing UNO call

export function create(ctx) {
  const session = new Uno(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Uno {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | play | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.unoWindowMs = Number.isFinite(ctx.unoWindowMs) ? ctx.unoWindowMs : UNO_WINDOW_MS;
    this.pendingDeck = Array.isArray(ctx.deck) ? [...ctx.deck] : null; // tests
    this.drawPile = []; // the deck
    this.discard = []; // played cards; only the top is public
    this.order = []; // seating order (player ids at deal time)
    this.done = new Set(); // players who left mid-game
    this.hands = new Map(); // playerId -> [card codes]
    this.names = new Map(); // id -> last known name (for log lines)
    this.direction = 1; // 1 = clockwise, -1 = counter-clockwise
    this.activeColor = null; // color in force (after a Wild)
    this.turnIdx = -1; // index into order of the player deciding
    this.turn = null; // player id whose turn it is (drives roster badge)
    this.awaitColor = null; // first-flip Wild: this player picks the color
    this.drawn = null; // card the turn player just drew (may play it or pass)
    this.uno = null; // { id, until } — open catch window for a missing call
    this.log = []; // recent public events, oldest first
    this.timer = new GameTimer();
    this.unoTimer = new GameTimer();
    this.standings = null;
    this.winners = [];
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'play': return this.actionPlay(player, msg);
      case 'draw': return this.actionDraw(player);
      case 'pass': return this.actionPass(player);
      case 'chooseColor': return this.actionChooseColor(player, msg);
      case 'uno': return this.actionUno(player);
      case 'catch': return this.actionCatch(player, msg);
      default: return false;
    }
  }

  // ---------- settings phase ----------

  actionSettings(msg) {
    if (this.phase !== 'settings') return false;
    const patch = msg.settings && typeof msg.settings === 'object' ? msg.settings : msg;
    Object.assign(this.settings, clampSettings(patch, this.settings));
    return true; // manager re-sends views to everyone
  }

  actionReady(player) {
    if (this.phase !== 'settings') return false;
    this.readyGate.toggle(player.id);
    if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) this.startGame();
    return true;
  }

  // ---------- deal ----------

  startGame() {
    const roster = this.ctx.players();
    const n = roster.length;
    this.log = [];
    this.order = roster.map((p) => p.id);
    this.done = new Set();
    this.hands = new Map();
    for (const p of roster) {
      this.names.set(p.id, p.name);
      this.hands.set(p.id, []);
    }
    this.drawPile = this.pendingDeck ? [...this.pendingDeck] : shuffle(buildUnoDeck(), this.rng);
    this.discard = [];
    this.direction = 1;
    this.activeColor = null;
    this.awaitColor = null;
    this.drawn = null;
    this.uno = null;
    for (let i = 0; i < HAND_SIZE; i++) {
      for (const id of this.order) this.hands.get(id).push(this.drawCard());
    }
    this.phase = 'play';
    this.addLog(`Cards dealt — ${this.drawPile.length} left in the deck.`);

    // Flip the first discard (a first-flip Wild Draw Four sinks to the
    // bottom of the deck and the flip retries). Its effect seeds the first
    // turn.
    let first;
    for (;;) {
      first = this.drawCard();
      if (first !== 'WF') break;
      this.drawPile.push(first);
    }
    this.discard.push(first);
    let startIdx = 0;
    if (first === 'W') {
      this.awaitColor = this.order[0];
      this.addLog(`The first card is a Wild — ${this.name(this.order[0])} chooses the color.`);
    } else if (first[1] === 'S') {
      startIdx = this.seatAfter(0, 1);
      this.addLog(`The first card is a ${cardName(first)} — ${this.name(this.order[0])} is skipped.`);
    } else if (first[1] === 'R') {
      if (n === 2) {
        startIdx = this.seatAfter(0, 1);
        this.addLog(`The first card is a ${cardName(first)} — in a duel it acts as a Skip.`);
      } else {
        this.direction = -1;
        startIdx = n - 1;
        this.addLog(`The first card is a ${cardName(first)} — play goes the other way; ${this.name(this.order[n - 1])} starts.`);
      }
    } else if (first[1] === 'D') {
      // Official: the first player draws two and gets skipped.
      for (let i = 0; i < 2; i++) this.giveCard(this.order[0]);
      startIdx = this.seatAfter(0, 1);
      this.addLog(`The first card is a ${cardName(first)} — ${this.name(this.order[0])} draws 2 and is skipped.`);
    } else {
      this.addLog(`The first card is a ${cardName(first)} — ${this.name(this.order[0])} goes first.`);
    }
    this.activeColor = first === 'W' ? null : first[0];
    this.seatTurn(startIdx);
  }

  topCard() {
    return this.discard[this.discard.length - 1] ?? null;
  }

  // Take the top card of the deck; reshuffle the discard (keeping its top
  // card) when the deck runs dry. Null when there is truly nothing to draw.
  drawCard() {
    if (this.drawPile.length === 0) {
      if (this.discard.length <= 1) return null; // the top card must stay
      const top = this.discard.pop();
      this.drawPile = shuffle(this.discard, this.rng);
      this.discard = [top];
      this.addLog('The discard pile was reshuffled into the deck.');
    }
    return this.drawPile.shift();
  }

  giveCard(id) {
    const c = this.drawCard();
    if (c) this.hands.get(id)?.push(c);
    return c;
  }

  // ---------- turns ----------

  seatTurn(idx) {
    this.turnIdx = idx;
    this.turn = this.order[idx];
    this.drawn = null;
    this.armTimer();
  }

  // The seat `steps` turns ahead of fromIdx in play direction, skipping
  // players who left mid-game.
  seatAfter(fromIdx, steps = 1) {
    const n = this.order.length;
    let idx = fromIdx;
    for (let s = 0; s < steps; s++) {
      do {
        idx = (idx + this.direction + n) % n;
      } while (this.done.has(this.order[idx]));
    }
    return idx;
  }

  armTimer() {
    const id = this.turn;
    this.timer.arm(
      this.decisionMs(),
      () => this.phase === 'play' && this.turn === id,
      () => this.turnExpired(),
    );
  }

  decisionMs() {
    const t = this.settings.turnSeconds;
    return t > 0 ? t * 1000 : 0;
  }

  // ---------- actions: play / draw / pass ----------

  actionPlay(player, msg) {
    if (this.phase !== 'play' || this.turn !== player.id || this.awaitColor) return false;
    const code = typeof msg.card === 'string' ? msg.card.toUpperCase() : null;
    const hand = this.hands.get(player.id) ?? [];
    if (!code || !hand.includes(code)) return false;
    if (this.drawn && code !== this.drawn) return false; // after drawing only the drawn card
    if (!isPlayable(code, this.activeColor, this.topCard())) return false;
    let color = null;
    if (code === 'W' || code === 'WF') {
      color = typeof msg.color === 'string' ? msg.color.toUpperCase() : null;
      if (!COLORS.includes(color)) return false;
    }
    // Official: a Wild Draw Four is only legal while the hand holds no card
    // matching the color currently in force.
    if (code === 'WF' && !this.canPlayWildFour(player.id)) return false;
    this.playCard(player.id, code, color);
    return true;
  }

  canPlayWildFour(id) {
    if (!this.activeColor) return true;
    return !(this.hands.get(id) ?? []).some((c) => c[0] === this.activeColor);
  }

  // Core play — validation is the caller's job.
  playCard(id, code, color) {
    const hand = this.hands.get(id);
    hand.splice(hand.indexOf(code), 1);
    this.discard.push(code);
    this.activeColor = color ?? code[0];
    this.drawn = null;
    this.addLog(color
      ? `${this.name(id)} plays ${cardName(code)} — ${COLOR_NAMES[color]}.`
      : `${this.name(id)} plays ${cardName(code)}.`);
    if (hand.length === 0) return this.endGame();
    if (this.settings.unoCall && hand.length === 1) this.openUnoWindow(id);
    this.applyCardEffects(id, code);
    this.unoPassed(id);
  }

  // Skip / Reverse / Draw Two / Wild Draw Four effects, then seat the next
  // player. (In a two-player duel Reverse acts as a Skip.)
  applyCardEffects(playerId, code) {
    const face = code[1];
    if (face === 'S') {
      const skipped = this.seatAfter(this.turnIdx, 1);
      this.addLog(`${this.name(this.order[skipped])} is skipped.`);
      return this.seatTurn(this.seatAfter(skipped, 1));
    }
    if (face === 'R') {
      this.direction = -this.direction;
      if (this.order.length === 2) {
        this.addLog('Reverse — in a duel it acts as a Skip.');
        const skipped = this.seatAfter(this.turnIdx, 1);
        return this.seatTurn(this.seatAfter(skipped, 1));
      }
      this.addLog('Reverse — play changes direction.');
      return this.seatTurn(this.seatAfter(this.turnIdx, 1));
    }
    if (face === 'D' || face === 'F') {
      const k = face === 'D' ? 2 : 4;
      const victim = this.seatAfter(this.turnIdx, 1);
      let drawn = 0;
      for (let i = 0; i < k; i++) if (this.giveCard(this.order[victim])) drawn += 1;
      this.addLog(drawn === k
        ? `${this.name(this.order[victim])} draws ${k} and is skipped.`
        : `${this.name(this.order[victim])} draws ${drawn} of ${k} — the deck ran dry. Skipped.`);
      return this.seatTurn(this.seatAfter(victim, 1));
    }
    this.seatTurn(this.seatAfter(this.turnIdx, 1));
  }

  // Core draw — official rule draws one card; the house rule draws until a
  // playable card shows up. Either way the drawn card (if any) may be played
  // or kept, which is what `drawn` tracks.
  drawForTurn(id) {
    const hand = this.hands.get(id);
    if (this.settings.drawRule === 'until') {
      let count = 0;
      let c = this.drawCard();
      while (c && !isPlayable(c, this.activeColor, this.topCard())) {
        hand.push(c);
        count += 1;
        c = this.drawCard();
      }
      if (c) {
        hand.push(c);
        this.drawn = c;
        count += 1;
      }
      this.addLog(count > 0
        ? `${this.name(id)} draws ${count} card${count === 1 ? '' : 's'}.`
        : `${this.name(id)} draws — the deck is dry.`);
    } else {
      const c = this.drawCard();
      if (c) {
        hand.push(c);
        this.drawn = c;
        this.addLog(`${this.name(id)} draws a card.`);
      } else {
        this.addLog(`${this.name(id)} draws — the deck is dry.`);
      }
    }
    this.closeUnoWindowIfStale(id); // hand may have left the 1-card window
    this.armTimer(); // fresh window: play the drawn card or keep it
  }

  actionDraw(player) {
    if (this.phase !== 'play' || this.turn !== player.id || this.awaitColor || this.drawn) return false;
    this.drawForTurn(player.id);
    this.unoPassed(player.id);
    return true;
  }

  actionPass(player) {
    if (this.phase !== 'play' || this.turn !== player.id || this.awaitColor) return false;
    if (this.drawn) {
      this.addLog(`${this.name(player.id)} keeps the card they drew.`);
      this.seatTurn(this.seatAfter(this.turnIdx, 1));
      this.closeUnoWindowIfStale(player.id);
      this.unoPassed(player.id);
      return true;
    }
    const hand = this.hands.get(player.id) ?? [];
    if (hand.some((c) => isPlayable(c, this.activeColor, this.topCard()))) return false; // play or draw
    // Nothing playable: passing counts as the forced draw — when the deck
    // has cards the player draws one (and may still play it).
    const c = this.drawCard();
    if (c) {
      this.hands.get(player.id).push(c);
      this.drawn = c;
      this.addLog(`${this.name(player.id)} draws a card.`);
      this.armTimer();
      this.closeUnoWindowIfStale(player.id);
      this.unoPassed(player.id);
      return true;
    }
    this.addLog(`${this.name(player.id)} passes.`);
    this.seatTurn(this.seatAfter(this.turnIdx, 1));
    this.closeUnoWindowIfStale(player.id);
    this.unoPassed(player.id);
    return true;
  }

  // First-flip Wild: the seeded player picks the starting color.
  chooseColor(id, color) {
    this.awaitColor = null;
    this.activeColor = color;
    this.addLog(`${this.name(id)} sets the color to ${COLOR_NAMES[color]}.`);
    this.seatTurn(this.seatAfter(this.turnIdx, 1));
  }

  actionChooseColor(player, msg) {
    if (this.phase !== 'play' || this.awaitColor !== player.id) return false;
    const color = typeof msg.color === 'string' ? msg.color.toUpperCase() : null;
    if (!COLORS.includes(color)) return false;
    this.chooseColor(player.id, color);
    return true;
  }

  // ---------- the UNO call ----------

  // The player just dropped to one card: a short window opens in which they
  // must call UNO. Official rules: the two-card penalty only lands if someone
  // catches them BEFORE the next player takes their turn — an unanswered
  // window simply closes (on expiry or once another player acts).
  openUnoWindow(id) {
    this.uno = { id, until: Date.now() + this.unoWindowMs };
    this.unoTimer.arm(
      this.unoWindowMs,
      () => this.phase === 'play' && this.uno?.id === id,
      () => this.unoExpired(id),
    );
  }

  // The window is only meaningful while its owner holds exactly one card.
  // Drawing or passing back up to 2+ cards must close it (the owner can
  // re-open a fresh window by dropping to one card again).
  closeUnoWindowIfStale(id) {
    if (!this.uno || this.uno.id !== id) return;
    if ((this.hands.get(id) ?? []).length === 1) return;
    this.uno = null;
    this.unoTimer.clear();
  }

  unoExpired(id) {
    if (!this.uno || this.uno.id !== id) return;
    this.uno = null;
    this.unoTimer.clear();
  }

  // Another player took their turn — the catch window is over.
  unoPassed(actorId) {
    if (this.phase !== 'play' || !this.uno || this.uno.id === actorId) return;
    this.uno = null;
    this.unoTimer.clear();
  }

  actionUno(player) {
    if (this.phase !== 'play' || !this.uno || this.uno.id !== player.id) return false;
    this.uno = null;
    this.unoTimer.clear();
    this.addLog(`${this.name(player.id)} calls UNO!`);
    return true;
  }

  actionCatch(player, msg) {
    if (this.phase !== 'play' || !this.uno) return false;
    const target = msg.player;
    if (target !== this.uno.id || target === player.id) return false;
    // The catch is only valid while the target actually holds one card —
    // reject stale windows without consuming them.
    if ((this.hands.get(target) ?? []).length !== 1) return false;
    this.uno = null;
    this.unoTimer.clear();
    for (let i = 0; i < 2; i++) this.giveCard(target);
    this.addLog(`${this.name(player.id)} caught ${this.name(target)} not calling UNO — +2.`);
    return true;
  }

  // ---------- AFK auto-play ----------

  // Timer expiry plays for the AFK player: a sensible card if one exists
  // (random color on Wilds), otherwise a draw — the next expiry plays or
  // keeps that card. First-flip Wild just picks a random color.
  turnExpired() {
    if (this.roomEmpty() || this.phase !== 'play') return;
    const id = this.turn;
    if (id === null || !this.order.includes(id) || this.done.has(id)) return;
    if (this.awaitColor === id) {
      this.chooseColor(id, COLORS[Math.floor(this.rng() * COLORS.length)]);
      this.ctx.sendViews();
      return;
    }
    if (this.drawn) {
      if (isPlayable(this.drawn, this.activeColor, this.topCard())) {
        this.playCard(id, this.drawn, this.randomColor());
      } else {
        this.addLog(`${this.name(id)} keeps the card they drew.`);
        this.seatTurn(this.seatAfter(this.turnIdx, 1));
      }
      this.ctx.sendViews();
      return;
    }
    const hand = this.hands.get(id) ?? [];
    const playable = hand.filter((c) => isPlayable(c, this.activeColor, this.topCard()));
    if (playable.length > 0) {
      this.playCard(id, playable[0], this.randomColor());
    } else {
      this.drawForTurn(id);
    }
    this.ctx.sendViews();
  }

  randomColor() {
    return COLORS[Math.floor(this.rng() * COLORS.length)];
  }

  roomEmpty() {
    return this.ctx.players().length === 0;
  }

  // ---------- end ----------

  endGame() {
    if (this.phase === 'over') return;
    this.timer.clear();
    this.unoTimer.clear();
    this.uno = null;
    this.turn = null;
    this.awaitColor = null;
    // Standings: hand sizes, fewest first. Leavers count as worst; a lone
    // survivor (everyone else left) takes the win whatever they hold.
    const entries = this.order.map((pid) => ({
      id: pid,
      chips: this.done.has(pid) ? 999 : (this.hands.get(pid) || []).length,
    }));
    entries.sort((a, b) => a.chips - b.chips);
    let place = 0;
    entries.forEach((e, i) => {
      if (i === 0 || e.chips > entries[i - 1].chips) place = i + 1;
      e.place = place;
    });
    let winners = entries.filter((e) => e.chips === 0).map((e) => e.id);
    if (winners.length === 0 && this.activeCount() === 1) {
      const last = this.order.find((pid) => !this.done.has(pid));
      if (last) winners = [last];
    }
    this.standings = entries;
    this.winners = winners;
    this.phase = 'over';
    this.ctx.sendViews(); // final views first…
    this.ctx.end(); // …then the results screen takes over
  }

  activeCount() {
    return this.order.filter((pid) => !this.done.has(pid)).length;
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    // Mid-game joiners spectate; the next game seats them from the start.
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Uno cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      if (this.readyGate.allReady(this.ctx.players().map((p) => p.id))) {
        this.startGame();
        this.ctx.sendViews();
      }
      return;
    }
    // Their cards shuffle back into the deck so nothing is lost.
    const hand = this.hands.get(id);
    if (hand && hand.length) {
      this.drawPile.push(...hand);
      shuffle(this.drawPile, this.rng);
      this.hands.set(id, []);
    }
    this.done.add(id);
    if (this.uno?.id === id) {
      this.uno = null;
      this.unoTimer.clear();
    }
    if (this.awaitColor === id) {
      // The color pick dies with the player — resolve it randomly.
      const color = this.randomColor();
      this.awaitColor = null;
      this.activeColor = color;
      this.addLog(`${this.name(id)} left — the color is now ${COLOR_NAMES[color]}.`);
      this.turn = null;
      this.seatTurn(this.seatAfter(this.turnIdx, 1));
    } else if (this.turn === id) {
      this.timer.clear();
      this.turn = null;
      this.seatTurn(this.seatAfter(this.turnIdx, 1));
    }
    if (this.activeCount() <= 1 && this.phase === 'play') this.endGame();
    this.ctx.sendViews();
  }

  // ---------- views ----------

  // Per-player view. Hands are private: only the recipient's own cards are
  // sent — everyone else appears as a card count. The drawn card is only in
  // the drawing player's view. The UNO window is public (that's the point).
  // Re-arm the timers a migration froze (turn decision, uno! window).
  resume() {
    if (this.phase === 'play' && this.timer.deadline) {
      const id = this.turn;
      this.timer.rearm(() => this.phase === 'play' && this.turn === id, () => this.turnExpired());
    }
    if (this.phase === 'play' && this.unoTimer.deadline && this.uno) {
      const id = this.uno.id;
      this.unoTimer.rearm(() => this.phase === 'play' && this.uno?.id === id, () => this.unoExpired(id));
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
      turn: this.phase === 'play' ? this.turn : null,
      direction: this.phase === 'play' ? this.direction : 1,
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    if (this.phase === 'over') {
      return { ...base, standings: this.standings, winners: this.winners };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const inGame = new Set(this.order);
    const myHand = this.hands.get(id);
    return {
      ...base,
      top: this.topCard(),
      activeColor: this.activeColor,
      drawPile: this.drawPile.length,
      hand: myHand ? [...myHand].sort(handSort) : [],
      drawn: this.turn === id && this.drawn ? this.drawn : null,
      awaitColor: this.awaitColor,
      uno: this.uno ? { id: this.uno.id, until: this.uno.until } : null,
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        cards: this.hands.get(pid)?.length ?? 0,
        out: this.done.has(pid),
      })),
      log: this.log.slice(-8),
      spectators: rosterIds.filter((pid) => !inGame.has(pid)).map((pid) => ({ id: pid })),
      deadline: this.timer.deadline || undefined,
    };
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.shift();
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }
}
