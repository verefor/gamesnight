// Game-selection lobby: cards with live vote counts. Click to vote, click
// again to take the vote back. Game list comes from the host (`lobby` msg).
import { el, pipsRow } from './games/shared.js';

// Pure subtitle logic for the lobby, extracted so the node test suite can
// cover it (render() is DOM-bound). Exported for testing.
export function lobbySubtitle(votes, playersCount, games) {
  const voteCount = Object.keys(votes).length;
  if (voteCount < playersCount) {
    return `Click a game to vote for it — ${voteCount}/${playersCount} voted. The round starts when everyone has voted.`;
  }
  const tally = {};
  for (const v of Object.values(votes)) tally[v] = (tally[v] || 0) + 1;
  const winnerId = Object.entries(tally).sort((a, b) => b[1] - a[1])[0]?.[0];
  const winner = games.find((g) => g.id === winnerId);
  if (!winner) return 'All votes in — starting…';
  if (playersCount < winner.minPlayers) {
    return `Everyone voted for ${winner.name}, but it needs at least ${winner.minPlayers} players.`;
  }
  if (playersCount > winner.maxPlayers) {
    return `Everyone voted for ${winner.name}, but it only fits up to ${winner.maxPlayers} players.`;
  }
  return 'All votes in — starting…';
}

export class LobbyUi {
  // onVote(gameId) — fires on card click (toggle handled host-side).
  // colorOf/nameOf look up voter identity for the pips.
  constructor({ root, onVote, colorOf, nameOf }) {
    this.root = root;
    this.onVote = onVote;
    this.colorOf = colorOf || (() => null);
    this.nameOf = nameOf || (() => null);
  }

  render(state, { me, playersCount }) {
    this.root.textContent = '';
    const wrap = el('div', 'lobby');
    wrap.appendChild(el('h2', 'lobby-title', 'What should we play?'));

    const votes = state.votes || {};
    const games = state.games || [];
    const sub = lobbySubtitle(votes, playersCount, games);
    wrap.appendChild(el('p', 'lobby-sub', sub));

    // Group cards by category (host metas carry one); fallback bucket for
    // unknown/missing categories. Display order fixed: Cards & Dice Games, Word, Social, Action.
    const GROUPS = [
      { key: 'card', label: 'Cards & Dice Games' },
      { key: 'word', label: 'Word games' },
      { key: 'social', label: 'Social Deduction games' },
      { key: 'action', label: 'Action games' },
      { key: 'drawing', label: 'Drawing games' },
    ];
    for (const { key, label } of GROUPS) {
      const group = games.filter((g) => (g.category || 'action') === key);
      if (group.length === 0) continue;
      wrap.appendChild(el('h3', 'game-group-title', label));
      const cards = el('div', 'game-cards');
      for (const g of group) {
        const card = el('button', 'game-card' + (votes[me] === g.id ? ' selected' : ''));
        card.type = 'button';
        card.appendChild(el('div', 'game-card-title', g.name));
        card.appendChild(el('div', 'game-card-desc', g.desc));
        // Red when the current player count falls outside the game's range.
        const fits = playersCount >= g.minPlayers && playersCount <= g.maxPlayers;
        card.appendChild(el('div', 'game-card-players' + (fits ? '' : ' mismatch'), `${g.minPlayers}–${g.maxPlayers} players`));
        // One pip per player who voted for this game, in their player color.
        const voterIds = Object.entries(votes).filter(([, gid]) => gid === g.id).map(([pid]) => pid);
        card.appendChild(pipsRow(voterIds, { colorOf: this.colorOf, nameOf: this.nameOf }));
        card.addEventListener('click', () => this.onVote(g.id));
        cards.appendChild(card);
      }
      wrap.appendChild(cards);
    }
    this.root.appendChild(wrap);
  }
}
