import { formatCodeInput, normalizeCode, isValidCode } from './invite.js';
import { PLAYER_PALETTE, isLegalPlayerColor } from './palette.js';
import { Net } from './net.js';
import { HostShadow } from './shadow.js';
import { CursorLayer, attachCursorSender } from './cursors.js';
import { ChatUi } from './chat.js';
import { LobbyUi } from './lobby.js';
import { GAME_UIS } from './games/registry.js';
import { el, pipsRow } from './games/shared.js';

const $ = (id) => document.getElementById(id);

const joinScreen = $('join-screen');
const gameScreen = $('game-screen');
const nameInput = $('name-input');
const codeInput = $('code-input');
const joinStatus = $('join-status');
const playersList = $('players-list');
const playerCount = $('player-count');
const board = $('board');
const cursorLayer = $('cursor-layer');
const lobbyView = $('lobby-view');
const gameView = $('game-view');
const endVoteBar = $('end-vote');
const quitVoteBar = $('quit-vote');
const turnIndicator = $('turn-indicator');
const turnIndicatorLabel = turnIndicator.querySelector('.ti-label');

const players = new Map(); // id -> { id, name, color }
const pings = new Map(); // id -> measured RTT in ms (from host 'pings' broadcasts)
let selfId = null;
let roomCode = '';
let lobbyState = null; // last `lobby` message: { games, votes }
let activeGame = null; // { id, api, ui } while a game session is on screen
let endedState = null; // last `ended` message: { game, votes } — results-screen vote
let quitVotesState = null; // last `quitVotes` message: { playerId: true } — in-game quit vote
let gameMeta = { turns: [], master: null }; // drives roster badges + header turn indicator
let lastTurnBurst = false; // whether the burst already fired for the current turn
let hostId = null; // current host's player id (drives the roster star)

// Every joiner mirrors the host's broadcasts; on host loss the elected
// successor promotes this shadow to a real host core (same room, same code).
const shadow = new HostShadow();

const cursors = new CursorLayer($('cursor-layer'));
attachCursorSender(board, (msg) => net.send(msg), cursors, () =>
  // Dodgeball keeps the pointer stream flowing during the game — the cursor
  // IS the input — even though the raw cursor layer stays hidden there. Its
  // coordinates are normalized against the game court, not the app board.
  !cursorLayer.classList.contains('hidden') || activeGame?.id === 'dodgeball',
  () => (activeGame?.id === 'dodgeball' ? document.querySelector('.dodge-board') : null),
);

// Last known pointer position: lets us place our own cursor instantly when the
// room joins while the pointer is already parked over the board.
let lastPointer = null;
window.addEventListener('pointermove', (e) => { lastPointer = e; }, { passive: true });

const chat = new ChatUi({
  logEl: $('chat-log'),
  formEl: $('chat-form'),
  inputEl: $('chat-input'),
  nameOf: (id) => players.get(id)?.name,
  colorOf: (id) => players.get(id)?.color,
  onSend: (text, image) => net.send({ t: 'chat', text, image }),
});

const net = new Net({ onMessage, onStatus, onHosted, shadow });


// ---------- lobby & game views ----------

const lobby = new LobbyUi({
  root: lobbyView,
  onVote: (gameId) => net.send({ t: 'voteGame', gameId }),
  colorOf: (id) => players.get(id)?.color,
  nameOf: (id) => players.get(id)?.name,
});

function showLobbyView() {
  lobbyView.classList.remove('hidden');
  gameView.classList.add('hidden');
  applyCursorVisibility();
}

function showGameView() {
  gameView.classList.remove('hidden');
  lobbyView.classList.add('hidden');
  applyCursorVisibility();
}

// ---------- cursor visibility ----------

// Player cursors are a lobby feature: always on there, hidden during games —
// except Free Draw, where seeing who is drawing where is part of the game, so
// they are always shown. While the custom cursors are hidden the native
// pointer is restored (the board normally hides it).
function applyCursorVisibility() {
  const inLobby = !lobbyView.classList.contains('hidden');
  // Only hand the pointer over to the custom cursor layer once our own cursor
  // exists (after the `welcome` message) — otherwise the board's `cursor: none`
  // leaves nothing to see while connecting or after a failed join.
  const show = (inLobby || activeGame?.id === 'freedraw') && selfId !== null;
  cursorLayer.classList.toggle('hidden', !show);
  board.classList.toggle('native-cursor', !show);
}
applyCursorVisibility(); // before the first phase message both views are hidden — don't hide the pointer

function renderLobby() {
  if (lobbyState) lobby.render(lobbyState, { me: selfId, playersCount: players.size });
}

// Results-screen vote bar: Play again vs Play a different game (majority wins,
// ties go to the menu). Pips show who voted for which option.
function renderEndVote() {
  if (!endedState) return;
  endVoteBar.textContent = '';
  endVoteBar.classList.remove('hidden');
  const votes = endedState.votes || {};
  const lookups = { colorOf: (id) => players.get(id)?.color, nameOf: (id) => players.get(id)?.name };
  const option = (choice, label, cls) => {
    const wrap = el('div', 'end-vote-option');
    const btn = el('button', 'end-btn ' + cls + (votes[selfId] === choice ? ' selected' : ''), label);
    btn.type = 'button';
    btn.addEventListener('click', () => net.send({ t: 'voteEnd', choice }));
    const voterIds = Object.entries(votes).filter(([, c]) => c === choice).map(([pid]) => pid);
    wrap.append(btn, pipsRow(voterIds, lookups));
    return wrap;
  };
  endVoteBar.append(
    option('again', '▶ Play again', 'again'),
    option('different', 'Play a different game', 'different'),
    el('div', 'end-vote-status', `${Object.keys(votes).length}/${players.size} voted`),
  );
  // Late joiners / reconnects land here without the round's results on screen.
  if (!activeGame) {
    gameView.textContent = '';
    const box = el('div', 'hangman over');
    box.appendChild(el('h2', 'hm-title', 'Round over'));
    box.appendChild(el('p', 'hm-sub', 'Vote below on what to play next.'));
    gameView.appendChild(box);
    showGameView();
  }
}

// In-game quit vote: a compact vote widget in the header (outside #game-view,
// so game re-renders never wipe it). Unanimous vote sends everyone to the lobby.
function renderQuitVote() {
  if (!quitVotesState || !activeGame) {
    quitVoteBar.classList.add('hidden');
    quitVoteBar.textContent = '';
    return;
  }
  quitVoteBar.textContent = '';
  quitVoteBar.classList.remove('hidden');
  const voted = Object.keys(quitVotesState);
  const iVoted = voted.includes(selfId);
  const btn = el('button', 'quit-btn' + (iVoted ? ' selected' : ''),
    iVoted ? '✓ Voted to quit' : 'Vote quit');
  btn.type = 'button';
  btn.title = 'When everyone votes quit, the game ends and returns to the lobby';
  btn.addEventListener('click', () => net.send({ t: 'voteQuit' }));
  const lookups = { colorOf: (id) => players.get(id)?.color, nameOf: (id) => players.get(id)?.name };
  quitVoteBar.append(
    btn,
    pipsRow(voted, lookups),
    el('div', 'quit-status', `${voted.length}/${players.size} voted`),
  );
}

function destroyGame() {
  if (activeGame?.ui?.destroy) activeGame.ui.destroy();
  activeGame = null;
  endedState = null;
  quitVotesState = null;
  renderQuitVote();
  lobbyState = null; // stale vote pips must not outlive the round
  endVoteBar.classList.add('hidden');
  endVoteBar.textContent = '';
  gameMeta = { turns: [], master: null };
  gameView.textContent = '';
  renderRoster();
  applyCursorVisibility(); // leaving Free Draw hides its always-on cursors
}

function startGameUi(gameId) {
  destroyGame();
  const Ui = GAME_UIS[gameId];
  if (!Ui) {
    gameView.appendChild(el('p', 'hm-sub', 'Unknown game — refresh the page to get the latest version.'));
    return null;
  }
  const api = {
    me: selfId,
    nameOf: (id) => players.get(id)?.name,
    colorOf: (id) => players.get(id)?.color,
    send: (action, data = {}) => net.send({ t: 'gameAction', action, ...data }),
    showLobby: () => {
      destroyGame();
      showLobbyView();
      renderLobby();
    },
  };
  activeGame = { id: gameId, api, ui: new Ui({ root: gameView, api }) };
  showGameView();
  return activeGame.ui;
}

// ---------- settings popover ----------

const settingsBtn = $('settings-btn');
const settingsPop = $('settings-pop');
const settingsName = $('settings-name');
const settingsColors = $('settings-colors');

// Hidden native color picker backing the custom color swatch.
const colorInput = document.createElement('input');
colorInput.type = 'color';
colorInput.id = 'settings-color-input';
colorInput.tabIndex = -1;
colorInput.setAttribute('aria-hidden', 'true');
colorInput.addEventListener('change', () => {
  const color = colorInput.value.toLowerCase();
  if (!isLegalPlayerColor(color)) {
    toast('That color is too dark or too light.');
    return;
  }
  const me = players.get(selfId);
  if (me && me.color !== color) net.send({ t: 'color', color });
});
// Lives inside the popover (position: fixed) so the native picker dialog
// opens next to the swatch grid instead of wherever <body> flow puts it.
settingsPop.appendChild(colorInput);

function settingsOpen() {
  return !settingsPop.classList.contains('hidden');
}

function setSettingsOpen(open) {
  settingsPop.classList.toggle('hidden', !open);
  settingsBtn.setAttribute('aria-expanded', String(open));
  if (open) renderSettings();
}

function renderSettings() {
  const me = players.get(selfId);
  settingsName.value = me ? me.name : '';
  renderColorSwatches();
}

function renderColorSwatches() {
  const me = players.get(selfId);
  const taken = new Set();
  for (const p of players.values()) {
    if (p.id !== selfId) taken.add(p.color);
  }
  settingsColors.textContent = '';
  for (const color of PLAYER_PALETTE) {
    const swatch = document.createElement('button');
    const isTaken = taken.has(color);
    swatch.type = 'button';
    swatch.className = 'swatch' + (me && me.color === color ? ' selected' : '');
    swatch.style.background = color;
    swatch.disabled = isTaken;
    swatch.title = isTaken ? 'Taken' : 'Use this color';
    swatch.setAttribute('aria-label', 'Player color ' + color);
    if (isTaken) {
      // Clear crossed-out marker so taken colors read at a glance.
      const x = document.createElement('span');
      x.className = 'x';
      x.textContent = '✕';
      x.setAttribute('aria-hidden', 'true');
      swatch.appendChild(x);
    } else {
      swatch.addEventListener('click', () => {
        if (me && me.color !== color) net.send({ t: 'color', color });
      });
    }
    settingsColors.appendChild(swatch);
  }
  // Custom color swatch: opens the native picker; the picked hex is validated
  // client-side (toast) and again by the host.
  const customActive = !!me && !PLAYER_PALETTE.includes(me.color) && isLegalPlayerColor(me.color);
  const custom = document.createElement('button');
  custom.type = 'button';
  custom.className = 'swatch custom' + (customActive ? ' selected' : '');
  custom.title = customActive ? 'Custom color' : 'Pick a custom color';
  custom.setAttribute('aria-label', 'Custom player color');
  // Same behavior as the drawing interface: the swatch always shows the
  // rainbow; once a color is picked a center circle shows that color.
  if (customActive) {
    custom.classList.add('picked');
    custom.style.setProperty('--picked-color', me.color.toLowerCase());
  }
  custom.addEventListener('click', () => {
    colorInput.value = customActive ? me.color.toLowerCase() : '#e91e63';
    colorInput.click();
  });
  settingsColors.appendChild(custom);
}

settingsBtn.addEventListener('click', () => {
  setSettingsOpen(!settingsOpen());
});

document.addEventListener('click', (e) => {
  if (!settingsOpen()) return;
  // composedPath, not contains(): the host's own color change re-renders the
  // swatches synchronously (loopback), detaching the clicked swatch before
  // this listener runs — contains() on the detached node then wrongly closes
  // the popover. The dispatch-time path still names the popover.
  const path = e.composedPath();
  if (path.includes(settingsPop) || path.includes(settingsBtn)) return;
  setSettingsOpen(false);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && settingsOpen()) setSettingsOpen(false);
});

function saveName() {
  const name = settingsName.value.trim().slice(0, 16);
  if (!name) {
    toast('Enter a name.');
    return;
  }
  net.send({ t: 'rename', name });
  setSettingsOpen(false);
}

$('settings-name-save').addEventListener('click', saveName);
settingsName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveName();
  }
});

$('leave-btn').addEventListener('click', () => {
  setSettingsOpen(false);
  net.close();
  resetSession();
  // Rejoin convenience: prefill the code field with the room just left. The
  // auto-join path (shared link) never fills the form, so without this the
  // field came up blank and the first rejoin click died on validation.
  codeInput.value = roomCode;
  putRoomInUrl(''); // left on purpose — a reload must not auto-rejoin
  showJoin('');
});

// ---------- leave warning (host only) ----------

// The room lives in the host's tab: closing or refreshing it ends the session
// and forces a host hand-off election. Ask before letting the host leave.
// (Browsers render their own generic dialog — the text here is not shown.)
window.addEventListener('beforeunload', (e) => {
  if (net.mode !== 'host' || net.stopped) return;
  e.preventDefault();
  e.returnValue = ''; // required by Chrome
  return '';
});

// ---------- unload goodbye + bfcache resync (joiners) ----------

// A joiner's tab being closed, refreshed or navigated away kills the relay
// socket mid-flight — the SDK's queued bye is not guaranteed to flush. The
// browser fires pagehide reliably (mobile included, bfcache included), and
// net.goodbye() files the bye through the unload-proof REST channel so the
// host drops the player instantly instead of after the presence grace window.
window.addEventListener('pagehide', () => {
  if (net.stopped) return;
  if (net.mode === 'join') {
    // Last one out wipes the room; otherwise say goodbye so the host drops
    // us instantly instead of after the presence grace window.
    if (net.isLastOut()) net.wipeRoom();
    else net.goodbye();
  } else if (net.mode === 'host') {
    // Migration checkpoint for whoever remains; a last-out host wipes
    // instead (nothing to migrate to).
    if (net.isLastOut()) net.wipeRoom();
    else net.checkpointHost();
  }
});

// Restored from the back/forward cache: the old relay session died with the
// freeze. Re-open immediately instead of waiting out the liveness timeout.
window.addEventListener('pageshow', (e) => {
  if (e.persisted && net.mode === 'join' && !net.stopped) net.resync();
});

// ---------- room code chip (host only) ----------

const roomChip = $('room-chip');
const roomChipCode = $('room-chip-code');

function showRoomChip(code) {
  roomChipCode.textContent = code;
  roomChip.classList.remove('hidden');
}

function hideRoomChip() {
  roomChip.classList.add('hidden');
}

roomChip.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(roomCode.replace(/-/g, ''));
    toast('Room code copied', roomChip);
  } catch {
    toast(roomCode, roomChip); // clipboard blocked — at least show the code
  }
});

// ---------- join flow ----------

// Remember the player's identity so returning to the join screen (reload,
// next session) prefills it. The color is the one the host last confirmed
// for us; on join we ask for it back (silently ignored if someone took it).
const PROFILE_KEY = 'gamesnight.profile';

function loadProfile() {
  try {
    const raw = JSON.parse(localStorage.getItem(PROFILE_KEY));
    if (!raw || typeof raw !== 'object') return null;
    return {
      name: typeof raw.name === 'string' ? raw.name : '',
      code: typeof raw.code === 'string' ? raw.code : '',
      color: typeof raw.color === 'string' ? raw.color : '',
    };
  } catch {
    return null;
  }
}

function saveProfile(patch) {
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({ ...loadProfile(), ...patch }));
  } catch {} // private mode / quota — remembering is best-effort
}

// Persistent per-browser id sent with every hello: the host reattaches a
// returning client to its previous player (same id + color), so votes and
// game scores stay attributed to the same person across reconnects.
const CLIENT_ID_KEY = 'gamesnight.clientId'; // sessionStorage: per-tab — two tabs of one browser must not share the relay address

function getClientId() {
  // sessionStorage = PER-TAB: two tabs of the same browser must never share
  // the relay address (they'd overwrite each other's presence + addressing).
  // sessionStorage still survives reloads, so reconnect-reattach works.
  let id = null;
  try {
    id = sessionStorage.getItem(CLIENT_ID_KEY);
  } catch {}
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`)
      .replace(/-/g, '');
    try {
      sessionStorage.setItem(CLIENT_ID_KEY, id);
    } catch {}
  }
  return id;
}

// ---------- room code in the URL ----------

// The room code lives in the URL (?room=XXXXXX) so a shared link carries the
// room: load it with a saved name and you join the room immediately; without
// a saved name you get the join form with the code already filled in.
// replaceState (not pushState) keeps history clean — back must leave the
// site, not replay a join.
const ROOM_PARAM = 'room';

function roomCodeFromUrl() {
  try {
    return normalizeCode(new URLSearchParams(window.location.search).get(ROOM_PARAM));
  } catch {
    return '';
  }
}

function putRoomInUrl(code) {
  try {
    const url = new URL(window.location.href);
    const raw = normalizeCode(code);
    if (raw) url.searchParams.set(ROOM_PARAM, raw);
    else url.searchParams.delete(ROOM_PARAM);
    history.replaceState(null, '', url);
  } catch {} // e.g. file:// — best effort
}

// ---------- join flow boot ----------

const rememberedProfile = loadProfile();
const urlRoom = roomCodeFromUrl();

if (rememberedProfile?.name && isValidCode(urlRoom)) {
  // Shared link + remembered name: skip the form and join right away.
  resetSession();
  saveProfile({ name: rememberedProfile.name });
  roomCode = formatCodeInput(urlRoom);
  saveProfile({ code: roomCode });
  showRoomChip(roomCode);
  showGame();
  net.join({ code: urlRoom, name: rememberedProfile.name, clientId: getClientId() });
} else {
  // No room in the URL (or no saved name): show the join form, prefilled —
  // values stay editable and joining is still an explicit click.
  if (rememberedProfile?.name) nameInput.value = rememberedProfile.name;
  if (urlRoom) codeInput.value = formatCodeInput(urlRoom);
  else if (rememberedProfile?.code) codeInput.value = formatCodeInput(rememberedProfile.code);
}

$('join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = nameInput.value.trim().slice(0, 16);
  if (!name) {
    joinError('Enter a name.');
    return;
  }

  resetSession();
  saveProfile({ name });

  if (joinMode === 'host') {
    // Hosting: no code needed — one is generated. Loading the game engine
    // (word lists) can take a moment, so keep the join screen up until the
    // room is actually open.
    joinStatus.classList.remove('error');
    joinStatus.textContent = 'Creating room…';
    try {
      await net.host({ name, clientId: getClientId() });
      showGame();
    } catch (err) {
      joinError(err?.message || 'Could not start the room.');
    }
    return;
  }

  const code = normalizeCode(codeInput.value);
  if (!isValidCode(code)) {
    joinError('Enter the 6-character room code.');
    return;
  }
  roomCode = formatCodeInput(code);
  saveProfile({ code: roomCode });
  putRoomInUrl(code);
  showRoomChip(roomCode);
  showGame();
  net.join({ code, name, clientId: getClientId() });
});

// ---------- join / host mode toggle ----------

let joinMode = 'join';

function setJoinMode(mode) {
  joinMode = mode;
  for (const [btn, active] of [
    [$('mode-join'), mode === 'join'],
    [$('mode-host'), mode === 'host'],
  ]) {
    btn.classList.toggle('selected', active);
    btn.setAttribute('aria-selected', String(active));
  }
  $('code-row').classList.toggle('hidden', mode === 'host');
  codeInput.disabled = mode === 'host';
  $('connect-btn').classList.toggle('hidden', mode === 'host');
  $('host-btn').classList.toggle('hidden', mode !== 'host');
  joinStatus.textContent = '';
  joinStatus.classList.remove('error');
}

$('mode-join').addEventListener('click', () => setJoinMode('join'));
$('mode-host').addEventListener('click', () => setJoinMode('host'));

codeInput.addEventListener('input', () => {
  codeInput.value = formatCodeInput(codeInput.value);
});

function joinError(message) {
  joinStatus.textContent = message;
  joinStatus.classList.add('error');
}

function showJoin(message) {
  gameScreen.classList.add('hidden');
  joinScreen.classList.remove('hidden');
  joinStatus.textContent = message || '';
  joinStatus.classList.toggle('error', Boolean(message));
  // Remembered name back into the form: auto-join paths (shared link) never
  // filled the input, and returning from a room should not lose the name.
  if (!nameInput.value) {
    const remembered = loadProfile()?.name;
    if (remembered) nameInput.value = remembered;
  }
}

// Host path: the room is open — display the code everywhere it matters.
function onHosted(code) {
  roomCode = formatCodeInput(code);
  saveProfile({ code: roomCode });
  putRoomInUrl(code);
  showRoomChip(roomCode);
}

function showGame() {
  joinScreen.classList.add('hidden');
  gameScreen.classList.remove('hidden');
}

function resetSession() {
  players.clear();
  pings.clear();
  selfId = null;
  hostId = null;
  lobbyState = null;
  shadow.reset();
  setSettingsOpen(false);
  destroyGame();
  showLobbyView();
  renderRoster();
  cursors.clear();
  chat.clear();
  hideRoomChip();
}

// ---------- host messages ----------

function onMessage(msg) {
  shadow.apply(msg); // joiners mirror the room for host hand-off
  switch (msg.t) {
    case 'welcome': {
      selfId = msg.you;
      hostId = msg.hostId ?? null;
      players.clear();
      for (const p of msg.players) players.set(p.id, p);
      // Reconnect: the roster ids changed, so stale turn/master badges and a
      // running game UI's self id must be refreshed. A follow-up phase message
      // (lobby/game/ended) re-renders the right screen.
      gameMeta = { turns: [], master: null };
      if (activeGame?.api) activeGame.api.me = selfId;
      const me = players.get(selfId);
      // Ask for our remembered color back (no-op when the server assigned it
      // already); the host confirms via a follow-up `update`, which is what
      // saves it. Only adopt the assigned color when there is no valid
      // remembered one — overwriting up front would erase the choice
      // whenever the reclaim fails (color taken, request dropped).
      const rememberedColor = loadProfile()?.color;
      if (me) {
        if (rememberedColor && isLegalPlayerColor(rememberedColor) && rememberedColor !== me.color) {
          net.send({ t: 'color', color: rememberedColor });
        } else {
          saveProfile({ color: me.color });
        }
      }
      renderRoster();
      cursors.clear();
      if (me) {
        cursors.setSelf(me.id, me.name, me.color);
        applyCursorVisibility();
        // Pointer already hovering the board: render our cursor there right
        // away instead of waiting for the next pointermove.
        if (lastPointer && board.matches(':hover')) {
          const rect = board.getBoundingClientRect();
          cursors.moveSelf(
            Math.min(1, Math.max(0, (lastPointer.clientX - rect.left) / rect.width)),
            Math.min(1, Math.max(0, (lastPointer.clientY - rect.top) / rect.height)),
          );
        }
      }
      for (const p of msg.players) {
        if (p.id !== selfId) cursors.ensure(p.id, p.name, p.color);
      }
      chat.reset(msg.chat);
      break;
    }
    case 'join': {
      players.set(msg.player.id, msg.player);
      renderRoster();
      if (!activeGame) renderLobby(); // playersCount changed
      if (msg.player.id !== selfId) cursors.ensure(msg.player.id, msg.player.name, msg.player.color);
      break; // host sends a separate `system` message for the chat log
    }
    case 'leave': {
      const p = players.get(msg.id);
      if (!p) break;
      players.delete(msg.id);
      // Rides along on the host-hand-off leave: the departing host's successor
      // announces itself so the roster star moves with the new host.
      if (msg.hostId) hostId = msg.hostId;
      renderRoster();
      if (!activeGame) renderLobby();
      cursors.remove(msg.id);
      break; // server sends a separate `system` message for the chat log
    }
    case 'update': {
      const p = msg.player;
      if (!p || !players.has(p.id)) break; // stale update
      players.set(p.id, p);
      if (p.id === selfId) {
        saveProfile({ name: p.name, color: p.color }); // confirmed own profile
        nameInput.value = p.name; // join form shows the current name after leave
      }
      renderRoster();
      cursors.update(p.id, p.name, p.color);
      chat.refresh(); // past messages show the player's new name/color
      if (settingsOpen()) renderColorSwatches();
      break;
    }
    case 'pings': {
      for (const [id, ms] of Object.entries(msg.pings || {})) pings.set(id, ms);
      if (msg.hostId) hostId = msg.hostId;
      renderRoster();
      break;
    }
    case 'cursors':
      cursors.applyMoves(msg.moves);
      break;
    case 'chat':
      chat.append(msg);
      break;
    case 'system':
      chat.append({ system: true, text: msg.text });
      break;
    case 'lobby': {
      // The server only sends `lobby` when no game is live, so a leftover
      // activeGame is stale (the round ended/aborted while we were offline).
      if (activeGame) destroyGame();
      lobbyState = msg;
      showLobbyView();
      renderLobby();
      break;
    }
    case 'gameStart':
      startGameUi(msg.game);
      break;
    case 'game': {
      const state = msg.state;
      if (!state) break;
      // Reconnecting into a running game: no gameStart arrives — bootstrap here.
      if (!activeGame) startGameUi(state.game || 'unknown');
      // Games report their on-turn players as one id or a list — several
      // players can owe the table an action at once (e.g. one clue touching
      // several letters).
      gameMeta = {
        turns: Array.isArray(state.turn) ? state.turn : (state.turn ? [state.turn] : []),
        master: state.master ?? null,
      };
      renderRoster();
      if (activeGame?.ui) activeGame.ui.render(state);
      break;
    }
    case 'gameEvent':
      // Game sessions can push incremental updates (e.g. Free Draw strokes)
      // instead of resending whole views. Keyed by game id so a stale event
      // never reaches the wrong UI.
      if (activeGame && activeGame.id === msg.game && activeGame.ui?.onEvent) {
        activeGame.ui.onEvent(msg.ev);
      }
      break;
    case 'quitVotes':
      quitVotesState = msg.votes || {};
      renderQuitVote();
      break;
    case 'gameOver': {
      if (msg.aborted) {
        destroyGame();
        showLobbyView();
        renderLobby();
      }
      // Natural end: keep the results on screen; the `ended` message brings up
      // the Play again / Play a different game vote bar.
      break;
    }
    case 'ended':
      endedState = msg;
      quitVotesState = null; // round over — the end-vote bar takes over
      renderQuitVote();
      renderEndVote();
      break;
    case 'warn':
      toast(msg.message);
      break;
    case 'error':
      net.close();
      resetSession();
      showJoin(msg.message || 'Disconnected.');
      break;
    default:
      break;
  }
}

// ---------- status & misc UI ----------

function onStatus(state, delay, message) {
  if (state === 'failed') {
    showJoin(message || 'Could not connect.');
    return;
  }
  const label = {
    connecting: 'Connecting…',
    connected: 'Connected',
    reconnecting: delay ? `Reconnecting in ${Math.round(delay / 1000)}s…` : 'Reconnecting…',
    closed: 'Disconnected',
  }[state] || '';
  // The room code chip is the connection indicator now: its color mirrors the
  // state and the tooltip carries the details (e.g. reconnect countdown).
  roomChip.dataset.conn = { connecting: 'warn', reconnecting: 'warn', connected: 'ok', closed: 'bad' }[state] || '';
  roomChip.title = label ? `Copy room code — ${label}` : 'Copy room code';
  chat.setEnabled(state === 'connected');
}

// Global turn indicator in the header: beacons (whole-pill sonar rings) only when
// it's YOUR turn — everyone else's turn is shown by the roster State column.
// Hooked into renderRoster — every gameMeta change flows through there.
function updateTurnIndicator() {
  const mine = gameMeta.turns.includes(selfId);
  if (!mine) {
    turnIndicator.classList.add('hidden');
    turnIndicator.classList.remove('burst');
    lastTurnBurst = false;
    return;
  }
  turnIndicator.classList.remove('hidden');
  turnIndicator.style.setProperty('--pc', players.get(selfId)?.color || 'var(--accent)');
  turnIndicatorLabel.textContent = 'Your turn';
  if (!lastTurnBurst) {
    lastTurnBurst = true;
    turnIndicator.classList.remove('burst');
    void turnIndicator.offsetWidth; // restart the one-shot pop
    turnIndicator.classList.add('burst');
  }
}

function renderRoster() {
  updateTurnIndicator();
  playersList.textContent = '';
  // Crown the top scorer(s); nobody is crowned while everyone sits at 0.
  let topWins = 0;
  for (const p of players.values()) topWins = Math.max(topWins, p.wins ?? 0);
  for (const p of players.values()) {
    const tr = document.createElement('tr');
    if (gameMeta.turns.includes(p.id)) tr.classList.add('is-turn');

    const playerCell = document.createElement('td');
    playerCell.className = 'col-player';
    const playerId = document.createElement('div');
    playerId.className = 'player-id';
    const dot = document.createElement('span');
    if (p.id === hostId) {
      // Host: star inside a circle outline, both in the player's color.
      dot.className = 'player-dot is-host';
      dot.style.color = p.color;
    } else {
      dot.className = 'player-dot';
      dot.style.background = p.color;
    }
    const name = document.createElement('span');
    name.className = 'player-name';
    name.textContent = p.name + (p.id === selfId ? ' (you)' : '');
    playerId.append(dot, name);
    playerCell.append(playerId);

    // State column: houses the Master (word-giver) and Turn badges.
    const stateCell = document.createElement('td');
    stateCell.className = 'col-state';
    const stateBadges = document.createElement('div');
    stateBadges.className = 'state-badges';
    if (gameMeta.master === p.id) stateBadges.append(badge('master', 'badge badge-master'));
    if (gameMeta.turns.includes(p.id)) stateBadges.append(badge('turn', 'badge badge-turn'));
    stateCell.append(stateBadges);

    const winsCell = document.createElement('td');
    winsCell.className = 'col-wins player-wins';
    winsCell.title = 'Wins';
    if (topWins > 0 && (p.wins ?? 0) === topWins) {
      const crown = document.createElement('span');
      crown.className = 'crown';
      crown.textContent = '👑';
      crown.title = 'Most wins';
      winsCell.append(crown);
    }
    winsCell.append(String(p.wins ?? 0));

    const pingCell = document.createElement('td');
    pingCell.className = 'col-ping player-ping';
    const rtt = pings.get(p.id);
    pingCell.textContent = Number.isFinite(rtt) ? `${rtt} ms` : '—';
    pingCell.title = 'Ping';

    tr.append(playerCell, stateCell, winsCell, pingCell);
    playersList.appendChild(tr);
  }
  playerCount.textContent = players.size ? `(${players.size})` : '';
}

function badge(text, cls) {
  const b = document.createElement('span');
  b.className = cls;
  b.textContent = text;
  return b;
}

let toastTimer = null;
// anchor (optional element): the toast appears just below it instead of the
// bottom of the screen — used for the room-code chip.
function toast(text, anchor = null) {
  const el = $('toast');
  el.textContent = text;
  const r = anchor && !anchor.classList.contains('hidden') ? anchor.getBoundingClientRect() : null;
  if (r) {
    el.classList.add('anchored');
    const half = el.offsetWidth / 2 + 12; // keep the toast inside the viewport
    const cx = Math.min(Math.max(r.left + r.width / 2, half), innerWidth - half);
    el.style.left = `${Math.round(cx)}px`;
    el.style.top = `${Math.round(r.bottom + 8)}px`;
    el.style.bottom = 'auto';
  } else {
    el.classList.remove('anchored');
    el.style.left = '50%';
    el.style.top = 'auto';
    el.style.bottom = '26px';
  }
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2500);
}
