// Mafia: social deduction. The town sleeps while the Mafia pick a victim;
// the Doctor (optional) saves one person per night and the Detective (optional)
// secretly learns whether one player is Mafia. By day everyone debates in the
// room chat and votes to lynch a suspect — most votes wins, a tie lynches
// nobody. The town wins when every Mafia is dead; the Mafia win when they
// match the number of living townies (parity).
//
// Privacy: roles live only in this session's memory. The Mafia teammates list
// is sent only to Mafia members, the Doctor's save only to the Doctor, and
// the Detective's results only to the Detective. Deaths, the vote tally and
// the day/night log are public.
import { clampInt, shuffle, GameTimer, ReadyGate } from './shared.js';
import { snapshotSession, restoreSession } from '../session-snapshot.js';

export const meta = {
  id: 'mafia',
  name: 'Mafia',
  desc: 'The town sleeps, the Mafia strike. Debate by day and vote the killers out before they outnumber you.',
  category: 'social',
  minPlayers: 4,
  maxPlayers: 12,
};

export const DEFAULT_SETTINGS = {
  mafiaCount: 0, // 0 = auto: 1 for <6 players, 2 for <10, 3 for 10+
  doctor: true, // the Doctor saves one player per night
  detective: true, // the Detective secretly investigates one player per night
  nightSeconds: 30, // time to make night choices; 0 = wait until everyone has acted
  discussSeconds: 90, // day discussion timer; 0 = vote starts when someone calls it
  revealRoles: true, // reveal a dead player's role to everyone
};

export const ROLE_LABELS = {
  mafia: 'Mafia',
  doctor: 'Doctor',
  detective: 'Detective',
  villager: 'Villager',
};

// Validate a partial settings patch (never trust the client).
export function clampSettings(patch, prev = DEFAULT_SETTINGS) {
  const out = {};
  if (!patch || typeof patch !== 'object') return out;
  if (patch.mafiaCount !== undefined) out.mafiaCount = clampInt(patch.mafiaCount, 0, 3, prev.mafiaCount);
  if (patch.doctor !== undefined) out.doctor = !!patch.doctor;
  if (patch.detective !== undefined) out.detective = !!patch.detective;
  if (patch.nightSeconds !== undefined) out.nightSeconds = clampInt(patch.nightSeconds, 0, 120, prev.nightSeconds);
  if (patch.discussSeconds !== undefined) out.discussSeconds = clampInt(patch.discussSeconds, 0, 240, prev.discussSeconds);
  if (patch.revealRoles !== undefined) out.revealRoles = !!patch.revealRoles;
  return out;
}

const VOTE_SECONDS = 45; // day vote window

export function create(ctx) {
  const session = new Mafia(ctx);
  // Migration support (see session-snapshot.js): every game gets the
  // same generic state serializer; timers are re-armed by resume().
  session.snapshot = () => snapshotSession(session);
  if (ctx.restore) restoreSession(session, ctx.restore.state);
  return session;
}

class Mafia {
  constructor(ctx) {
    this.ctx = ctx;
    this.phase = 'settings'; // settings | night | day | vote | over
    this.settings = { ...DEFAULT_SETTINGS };
    this.readyGate = new ReadyGate();
    this.rng = typeof ctx.rng === 'function' ? ctx.rng : Math.random;
    this.order = []; // seated player ids (ever-seated roster, dead included)
    this.seated = new Set();
    this.everSeated = new Set(); // ids that were seated — reconnects re-seat them
    this.roles = new Map(); // id -> 'mafia' | 'doctor' | 'detective' | 'villager'
    this.mafia = new Set(); // all Mafia member ids (teammates see each other)
    this.alive = new Set();
    this.investigations = []; // the Detective's private results, oldest first
    this.nightTarget = null; // the Mafia's chosen victim for the current night
    this.doctorSave = null; // the Doctor's chosen patient (null = pass)
    this.doctorActed = false;
    this.detectiveActed = false;
    this.votes = new Map(); // voter id -> suspect id (vote phase)
    this.roundNo = 0; // night/day cycle number
    this.result = null;
    this.log = []; // recent public events, oldest first
    this.names = new Map(); // id -> last known name (for log lines)
    this.nightTimer = new GameTimer();
    this.discussTimer = new GameTimer();
    this.voteTimer = new GameTimer();
  }

  // ---------- session lifecycle ----------

  start() {
    this.ctx.sendViews(); // initial settings views
  }

  action(player, msg) {
    switch (msg.action) {
      case 'setSettings': return this.actionSettings(msg);
      case 'ready': return this.actionReady(player);
      case 'mafiaTarget': return this.actionMafiaTarget(player, msg);
      case 'doctorSave': return this.actionDoctorSave(player, msg);
      case 'detectiveCheck': return this.actionDetectiveCheck(player, msg);
      case 'accuse': return this.actionAccuse(player);
      case 'vote': return this.actionVote(player, msg);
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

  startGame() {
    const roster = this.ctx.players();
    if (roster.length < meta.minPlayers) return; // wait for more players
    this.order = roster.map((p) => p.id);
    this.seated = new Set(this.order);
    this.everSeated = new Set(this.order);
    for (const p of roster) this.names.set(p.id, p.name);

    // Deal roles. Mafia cap: never more Mafia than townies minus one — parity
    // at the deal would end the game before it starts.
    const n = this.order.length;
    let wanted = this.settings.mafiaCount > 0
      ? this.settings.mafiaCount
      : n < 6 ? 1 : n < 10 ? 2 : 3;
    wanted = Math.max(1, Math.min(wanted, Math.floor((n - 1) / 2)));
    const shuffled = shuffle([...this.order], this.rng);
    this.mafia = new Set(shuffled.slice(0, wanted));
    const town = shuffled.slice(wanted);
    this.roles = new Map(this.order.map((id) => [id, this.mafia.has(id) ? 'mafia' : 'villager']));
    if (this.settings.doctor && town.length > 0) this.roles.set(town[0], 'doctor');
    if (this.settings.detective && town.length > 1) this.roles.set(town[1], 'detective');

    this.alive = new Set(this.order);
    this.investigations = [];
    this.votes.clear();
    this.roundNo = 1;
    this.result = null;
    this.log = [];
    this.phase = 'night';
    this.resetNight();
    this.addLog(`Night 1 falls — ${wanted === 1 ? 'a killer stalks' : `${wanted} killers stalk`} the town.`);
    this.armNightTimer();
  }

  // ---------- helpers ----------

  living() {
    return this.order.filter((id) => this.alive.has(id));
  }

  livingWithRole(role) {
    return this.living().filter((id) => this.roles.get(id) === role);
  }

  checkWin() {
    const m = this.livingWithRole('mafia').length;
    const t = this.living().length - m;
    if (m === 0) return 'town';
    if (m >= t) return 'mafia';
    return null;
  }

  addLog(text) {
    this.log.push(text);
    if (this.log.length > 40) this.log.length = 40;
  }

  name(id) {
    return this.names.get(id) || 'Someone';
  }

  // ---------- night phase ----------

  resetNight() {
    this.nightTarget = null;
    this.doctorSave = null;
    this.doctorActed = false;
    this.detectiveActed = false;
  }

  armNightTimer() {
    const secs = Number.isFinite(this.ctx.nightSeconds) // tests inject short nights
      ? this.ctx.nightSeconds
      : this.settings.nightSeconds;
    this.nightTimer.arm(
      secs > 0 ? secs * 1000 : 0,
      () => this.phase === 'night',
      () => this.resolveNight(), // dawn comes whether or not everyone acted
    );
  }

  // Night is over when the Mafia have picked a victim and every living
  // optional role has acted (dead role-holders no longer count).
  nightDone() {
    if (this.livingWithRole('mafia').length > 0 && !this.nightTarget) return false;
    if (this.settings.doctor && this.livingWithRole('doctor').length > 0 && !this.doctorActed) return false;
    if (this.settings.detective && this.livingWithRole('detective').length > 0 && !this.detectiveActed) return false;
    return true;
  }

  maybeResolveNight() {
    if (this.phase !== 'night' || !this.nightDone()) return false;
    this.nightTimer.clear();
    this.resolveNight();
    return true;
  }

  actionMafiaTarget(player, msg) {
    if (this.phase !== 'night' || !this.alive.has(player.id) || this.roles.get(player.id) !== 'mafia') return false;
    const target = msg.target;
    if (typeof target !== 'string' || !this.alive.has(target) || target === player.id) return false;
    this.nightTarget = target; // any living Mafia member sets the family's target
    this.maybeResolveNight();
    return true;
  }

  actionDoctorSave(player, msg) {
    if (this.phase !== 'night' || !this.alive.has(player.id) || this.roles.get(player.id) !== 'doctor') return false;
    const target = msg.target;
    if (target !== null && (typeof target !== 'string' || !this.alive.has(target))) return false;
    this.doctorSave = target; // null = sit the night out
    this.doctorActed = true;
    this.maybeResolveNight();
    return true;
  }

  actionDetectiveCheck(player, msg) {
    if (this.phase !== 'night' || !this.alive.has(player.id) || this.roles.get(player.id) !== 'detective') return false;
    const target = msg.target;
    if (target !== null && (typeof target !== 'string' || !this.alive.has(target) || target === player.id)) return false;
    if (target) {
      this.investigations.push({ name: this.name(target), mafia: this.mafia.has(target) });
    }
    this.detectiveActed = true;
    this.maybeResolveNight();
    return true;
  }

  resolveNight() {
    if (this.phase !== 'night') return;
    this.nightTimer.clear();

    // The Detective learns their answer even if dawn interrupts them.
    if (this.settings.detective && !this.detectiveActed) this.detectiveActed = true;

    const victim = this.nightTarget && this.alive.has(this.nightTarget) ? this.nightTarget : null;
    const saved = victim && this.settings.doctor && this.doctorSave === victim;
    if (victim && !saved) {
      this.alive.delete(victim);
      const role = this.roles.get(victim);
      this.addLog(`${this.name(victim)} did not survive the night${this.settings.revealRoles ? ` — they were the ${ROLE_LABELS[role]}` : ''}.`);
    } else if (victim && saved) {
      this.addLog('The Doctor got to the victim in time — nobody died.');
    } else {
      this.addLog('Everyone survived the night.');
    }

    this.resetNight();
    const winner = this.checkWin();
    if (winner) return this.finish(winner, victim && !saved ? 'kill' : 'fled');
    this.phase = 'day';
    this.addLog(`☀️ Day ${this.roundNo} — the town wakes. Discuss in chat, then vote.`);
    if (this.settings.discussSeconds > 0) this.armDiscussTimer();
    this.ctx.sendViews(); // dawn news
  }

  // ---------- day phase ----------

  armDiscussTimer() {
    this.discussTimer.arm(
      this.settings.discussSeconds * 1000,
      () => this.phase === 'day',
      () => this.startVote(),
    );
  }

  actionAccuse(player) {
    if (this.phase !== 'day' || !this.alive.has(player.id) || !this.seated.has(player.id)) return false;
    this.addLog(`${this.name(player.id)} called the vote.`);
    this.startVote();
    return true;
  }

  startVote() {
    if (this.phase !== 'day') return;
    this.discussTimer.clear();
    this.phase = 'vote';
    this.votes.clear();
    this.addLog('The town votes — pick a suspect.');
    const secs = Number.isFinite(this.ctx.voteSeconds) ? this.ctx.voteSeconds : VOTE_SECONDS; // tests
    this.voteTimer.arm(
      secs > 0 ? secs * 1000 : 0,
      () => this.phase === 'vote',
      () => this.resolveVote(), // votes cast so far decide it
    );
    this.ctx.sendViews();
  }

  // ---------- vote phase ----------

  actionVote(player, msg) {
    if (this.phase !== 'vote' || !this.alive.has(player.id) || !this.seated.has(player.id)) return false;
    const suspect = msg.suspect;
    if (typeof suspect !== 'string' || !this.alive.has(suspect) || suspect === player.id) return false;
    this.votes.set(player.id, suspect);
    if (this.living().length > 0 && this.living().every((id) => this.votes.has(id))) this.resolveVote();
    return true;
  }

  resolveVote() {
    if (this.phase !== 'vote') return;
    this.voteTimer.clear();
    this.addLog(`The votes: ${[...this.votes].map(([voter, t]) => `${this.name(voter)} → ${this.name(t)}`).join(', ') || 'none cast'}.`);

    const tally = new Map();
    for (const target of this.votes.values()) tally.set(target, (tally.get(target) || 0) + 1);
    let top = null;
    let topN = 0;
    let tie = false;
    for (const [id, n] of tally) {
      if (n > topN) {
        top = id;
        topN = n;
        tie = false;
      } else if (n === topN) tie = true;
    }

    if (!top || tie) {
      this.addLog('The vote split — nobody was lynched.');
      this.toNight();
      return;
    }

    this.alive.delete(top);
    const role = this.roles.get(top);
    this.addLog(`The town lynched ${this.name(top)}${this.settings.revealRoles ? ` — they were the ${ROLE_LABELS[role]}` : ''}.`);
    const winner = this.checkWin();
    if (winner) return this.finish(winner, winner === 'town' ? 'lynch' : 'kill');
    this.toNight();
  }

  toNight() {
    this.roundNo += 1;
    this.phase = 'night';
    this.resetNight();
    this.addLog(`🌙 Night ${this.roundNo} falls — the town sleeps.`);
    this.armNightTimer();
    this.ctx.sendViews();
  }

  // ---------- end ----------

  finish(winner, reason) {
    if (this.phase === 'over') return;
    this.nightTimer.clear();
    this.discussTimer.clear();
    this.voteTimer.clear();
    const winners = winner === 'mafia'
      ? this.living().filter((id) => this.mafia.has(id))
      : this.living().filter((id) => !this.mafia.has(id));
    this.result = {
      winner, // 'town' | 'mafia'
      reason, // 'kill' | 'lynch' | 'fled'
      roles: Object.fromEntries([...this.roles].map(([id, role]) => [id, ROLE_LABELS[role]])),
      mafia: [...this.mafia],
      winners,
      roundNo: this.roundNo,
    };
    this.phase = 'over';
    if (winner === 'town') {
      this.addLog(reason === 'lynch'
        ? 'The last Mafia was caught — the town wins!'
        : 'The Mafia are gone — the town wins!');
    } else {
      this.addLog(reason === 'fled'
        ? 'Too many townsfolk left — the Mafia win.'
        : 'The Mafia now match the town — the killers win.');
    }
    this.ctx.sendViews(); // final views first (reveal)…
    this.ctx.end(); // …then the results screen takes over
  }

  // ---------- joiners & leavers ----------

  playerJoined(player) {
    this.names.set(player.id, player.name);
    if (this.phase === 'settings') {
      this.readyGate.drop(player.id); // newcomers must ready up themselves
      return;
    }
    if (this.phase === 'over') return;
    // A reconnecting seated player gets their seat (and role) back; brand-new
    // joiners spectate until the next game.
    if (this.everSeated.has(player.id) && !this.seated.has(player.id)) {
      this.order.push(player.id);
      this.seated.add(player.id);
      this.addLog(`${player.name} is back.`);
    }
  }

  playerLeft(id) {
    if (this.phase === 'over') return;
    if (this.ctx.players().length === 0) {
      return this.ctx.abort('Mafia cancelled — everyone left.');
    }
    if (this.phase === 'settings') {
      this.readyGate.drop(id);
      return;
    }
    const idx = this.order.indexOf(id);
    if (idx !== -1) {
      this.order.splice(idx, 1);
      this.seated.delete(id);
    }
    this.alive.delete(id); // a leaver is out of the game either way
    for (const [voter, target] of [...this.votes]) {
      if (voter === id || target === id) this.votes.delete(voter);
    }

    // A dead Mafia member leaving cannot change the outcome; a living one can.
    const winner = this.checkWin();
    if (winner) return this.finish(winner, 'fled');
    // Mafia keeps working below minPlayers — a night kill thins the table —
    // but with fewer than three living players there is no game left.
    if (this.living().length < 3) {
      return this.ctx.abort('Mafia cancelled — too few players left.');
    }
    if (this.phase === 'night') {
      this.maybeResolveNight(); // a role-holder leaving unblocks the night
      return;
    }
    if (this.phase === 'vote' && this.living().length > 0 && this.living().every((pid) => this.votes.has(pid))) {
      return this.resolveVote();
    }
    this.ctx.sendViews(); // roster changed
  }

  // ---------- views ----------

  // Per-player view. Role secrets (teammates, saves, investigations) are
  // included only in the owner's view; the Mafia list is sent to no one until
  // the round is over. Spectators (mid-game joiners) see the public state.
  // Re-arm the phase timer a migration froze (night, discussion, vote).
  resume() {
    if (this.phase === 'night' && this.nightTimer.deadline) {
      this.nightTimer.rearm(() => this.phase === 'night', () => this.resolveNight());
    } else if (this.phase === 'day' && this.discussTimer.deadline) {
      this.discussTimer.rearm(() => this.phase === 'day', () => this.startVote());
    } else if (this.phase === 'vote' && this.voteTimer.deadline) {
      this.voteTimer.rearm(() => this.phase === 'vote', () => this.resolveVote());
    }
  }

  view(id) {
    const base = {
      game: meta.id,
      phase: this.phase,
      settings: { ...this.settings },
    };
    if (this.phase === 'settings') {
      return { ...base, ready: this.readyGate.toObject(), players: this.ctx.players().length };
    }
    const rosterIds = this.ctx.players().map((p) => p.id);
    const common = {
      ...base,
      round: this.roundNo,
      players: this.order.map((pid) => ({
        id: pid,
        name: this.names.get(pid) ?? null,
        dead: !this.alive.has(pid),
      })),
      spectators: rosterIds.filter((pid) => !this.seated.has(pid)).map((pid) => ({ id: pid })),
      log: this.log.slice(-12),
    };
    if (this.phase === 'over') {
      return { ...common, result: this.result };
    }

    const isSeated = this.seated.has(id);
    const role = !isSeated ? 'spectator' : this.alive.has(id) ? this.roles.get(id) : 'dead';
    const out = {
      ...common,
      role,
      isAlive: isSeated && this.alive.has(id),
    };
    if (isSeated && this.mafia.has(id)) out.teammates = [...this.mafia];
    if (isSeated && this.roles.get(id) === 'detective') out.investigations = [...this.investigations];

    if (this.phase === 'night') {
      out.deadline = this.nightTimer.deadline || undefined;
      // Night actions are secret — each player sees only themself on turn,
      // and only while their own night action is still owed.
      out.turn = isSeated && this.alive.has(id) && (
        (role === 'mafia' && !this.nightTarget)
        || (role === 'doctor' && !this.doctorActed)
        || (role === 'detective' && !this.detectiveActed)
      ) ? [id] : [];
      if (isSeated && this.alive.has(id)) {
        if (role === 'mafia') {
          out.nightTarget = this.nightTarget; // the family's current choice
          out.myPending = !this.nightTarget;
        } else if (role === 'doctor') {
          out.doctorSave = this.doctorSave;
          out.myPending = !this.doctorActed;
        } else if (role === 'detective') {
          out.myPending = !this.detectiveActed;
        } else {
          out.myPending = false;
        }
      }
    }
    if (this.phase === 'day') {
      out.deadline = this.discussTimer.deadline || undefined;
      out.turn = []; // open discussion — no one owes a structured action
    }
    if (this.phase === 'vote') {
      out.deadline = this.voteTimer.deadline || undefined;
      out.voted = [...this.votes.keys()];
      out.myVote = this.votes.get(id) ?? null;
      // The vote waits on every living player.
      out.turn = this.living();
    }
    return out;
  }
}
