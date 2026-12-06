// Client-side game UI registry: game id -> UI class. Must stay in sync with
// server/src/games/registry.js, which is the source of truth for the lobby list.
import { HangmanUi } from './hangman.js';
import { BoggleUi } from './boggle.js';
import { BlackjackUi } from './blackjack.js';
import { PokerUi } from './poker.js';
import { GoFishUi } from './gofish.js';
import { UnoUi } from './uno.js';
import { LiarsDiceUi } from './liarsdice.js';
import { BomberUi } from './bomber.js';
import { MafiaUi } from './mafia.js';
import { ImpostorUi } from './impostor.js';
import { ImpostorQUi } from './impostorq.js';
import { SecretHitlerUi } from './secrethitler.js';
import { GridRushUi } from './gridrush.js';
import { FreeDrawUi } from './freedraw.js';
import { ArticulateUi } from './articulate.js';
import { DobbleUi } from './dobble.js';
import { ScattergoriesUi } from './scattergories.js';
import { DodgeballUi } from './dodgeball.js';
import { CodenamesUi } from './codenames.js';
import { LetterJamUi } from './letterjam.js';
import { ImpPosterUi } from './imp-poster.js';

export const GAME_UIS = {
  hangman: HangmanUi,
  boggle: BoggleUi,
  blackjack: BlackjackUi,
  poker: PokerUi,
  gofish: GoFishUi,
  uno: UnoUi,
  liarsdice: LiarsDiceUi,
  bomber: BomberUi,
  mafia: MafiaUi,
  impostor: ImpostorUi,
  impostorq: ImpostorQUi,
  secrethitler: SecretHitlerUi,
  gridrush: GridRushUi,
  freedraw: FreeDrawUi,
  articulate: ArticulateUi,
  dobble: DobbleUi,
  scattergories: ScattergoriesUi,
  dodgeball: DodgeballUi,
  codenames: CodenamesUi,
  letterjam: LetterJamUi,
  'imp-poster': ImpPosterUi,
};
