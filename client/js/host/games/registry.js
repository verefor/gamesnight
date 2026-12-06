// Server-side game registry: id -> module. Add a game by creating a file that
// exports `meta` ({ id, name, desc, minPlayers, maxPlayers }) and `create(ctx)`,
// then listing it here. gameMetas() feeds the client's lobby menu.
import * as hangman from './hangman.js';
import * as boggle from './boggle.js';
import * as blackjack from './blackjack.js';
import * as poker from './poker.js';
import * as gofish from './gofish.js';
import * as uno from './uno.js';
import * as bomber from './bomber.js';
import * as mafia from './mafia.js';
import * as impostor from './impostor.js';
import * as impostorq from './impostorq.js';
import * as secrethitler from './secrethitler.js';
import * as gridrush from './gridrush.js';
import * as freedraw from './freedraw.js';
import * as articulate from './articulate.js';
import * as dobble from './dobble.js';
import * as scattergories from './scattergories.js';
import * as liarsdice from './liarsdice.js';
import * as dodgeball from './dodgeball.js';
import * as codenames from './codenames.js';
import * as letterjam from './letterjam.js';
import * as impPoster from './imp-poster.js';

const modules = [hangman, boggle, blackjack, poker, gofish, uno, liarsdice, bomber, mafia, impostor, impostorq, secrethitler, gridrush, freedraw, articulate, dobble, scattergories, dodgeball, codenames, letterjam, impPoster];

export const GAMES = new Map(modules.map((m) => [m.meta.id, m]));

export function gameMetas() {
  return modules.map((m) => ({ ...m.meta }));
}
