'use strict';

const { randomUUID } = require('crypto');

/* ------------------------------------------------------------------ *
 *  Delusion — core game engine
 *  A social deduction game: villagers must find the werewolves.
 * ------------------------------------------------------------------ */

// Allows automated tests / demos to run fast: DELUSION_SPEED=10
const SPEED = Math.max(1, Number(process.env.DELUSION_SPEED) || 1);
const seconds = (s) => Math.max(2, Math.round(s / SPEED));

const MIN_PLAYERS = 5;
const MAX_PLAYERS = 16;

const PHASE_LENGTHS = {
  reveal: seconds(14),
  night: seconds(40),
  dawn: seconds(14),
  discuss: seconds(90),
  vote: seconds(30),
  verdict: seconds(10),
};

// A short beat after the last night action lands, so players can see their
// choice register before dawn breaks.
const NIGHT_GRACE_MS = 1200;
// The deadline is a backstop for a table where everybody has voted; 3s lets
// the last ballot register on screen before the verdict lands.
const VOTE_GRACE_MS = 3000;

const ROLES = {
  villager: {
    id: 'villager',
    name: 'Villager',
    team: 'village',
    tagline: 'Trust no one. Not completely.',
    description:
      'You have no special power — only your wits, your voice and your vote. Root out the werewolves before they take you.',
    night: 'You sleep. Somewhere in the village, something else is awake.',
    goal: 'Find and vote out every werewolf.',
  },
  doctor: {
    id: 'doctor',
    name: 'Doctor',
    team: 'village',
    tagline: 'One life a night. Choose well.',
    description:
      'Each night you may protect one player from the werewolves. If they are attacked, they survive.',
    night: 'Choose someone to protect tonight.',
    goal: 'Keep the village alive and vote out the werewolves.',
  },
  seer: {
    id: 'seer',
    name: 'Seer',
    team: 'village',
    tagline: 'You see what others cannot.',
    description:
      'Each night you may investigate one player and learn whether they are a werewolf.',
    night: 'Choose someone to investigate tonight.',
    goal: 'Share what you learn — without exposing yourself too soon.',
  },
  werewolf: {
    id: 'werewolf',
    name: 'Werewolf',
    team: 'werewolf',
    tagline: 'Smile. They suspect nothing.',
    description:
      'Each night you and the other werewolves choose one player to kill. By day you blend in, lie, and steer the vote.',
    night: 'Choose who the pack should hunt tonight.',
    goal: 'Eliminate the villagers until the wolves outnumber them.',
  },
};

/* ---------------------------- helpers ----------------------------- */

function shuffle(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function tally(list) {
  const counts = new Map();
  for (const item of list) {
    if (item == null) continue;
    counts.set(item, (counts.get(item) || 0) + 1);
  }
  return counts;
}

/** Returns the most-voted key (random tie-break), or null. */
function topPick(counts) {
  let best = 0;
  let picks = [];
  for (const [key, value] of counts) {
    if (value > best) {
      best = value;
      picks = [key];
    } else if (value === best) {
      picks.push(key);
    }
  }
  if (!picks.length) return null;
  return picks[Math.floor(Math.random() * picks.length)];
}

function suggestedRoles(playerCount) {
  return {
    // Measured over hundreds of bot games per table size, so the default deal
    // gives both sides a real chance: one wolf at five, two from six to eight,
    // three at nine and ten, four from eleven up.
    werewolf: playerCount >= 11 ? 4 : playerCount >= 9 ? 3 : playerCount >= 6 ? 2 : 1,
    // Five players is the tightest table: one wolf, one seer, no doctor. With
    // a doctor at this size the seer is simply unkillable and the game tilts.
    doctor: playerCount >= 6 ? 1 : 0,
    seer: playerCount >= 5 ? 1 : 0,
  };
}

/* ----------------------------- Game ------------------------------- */

class Game {
  /**
   * @param {string} code lobby code
   * @param {{ now?: () => number }} [options] injected clock (tests/simulations)
   */
  constructor(code, options = {}) {
    this.code = code;
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.createdAt = this.now();
    this.players = new Map(); // id -> player
    this.hostId = null;
    this.phase = 'lobby';
    this.day = 0;
    this.winner = null;
    this.phaseEndsAt = null;
    this.settings = { maxPlayers: MAX_PLAYERS, ...suggestedRoles(0) };
    this.customRoles = false;
    this.chat = [];
    // How much chat each seat has already been shown. The server only pushes a
    // new view when the board visibly changed, so a bot's line arriving in a
    // quiet discussion has to count as a change.
    this.chatSeen = new Map();
    this.phaseExtended = false;
    this.claims = [];
    this.accusations = [];
    this.history = [];
    this.lastNight = null;
    this.lastSavedId = null;
    this.lastVerdict = null;
    this.nightSettledAt = null;
    this.voteSettledAt = null;
    this.phaseExtended = false;
    this.log = [];
    this.tick = this.tick.bind(this);
  }

  /* ---- membership ------------------------------------------------ */

  get connectedPlayers() {
    return [...this.players.values()].filter((p) => p.connected);
  }

  get humanPlayers() {
    return [...this.players.values()].filter((p) => !p.bot);
  }

  get bots() {
    return [...this.players.values()].filter((p) => p.bot);
  }

  get living() {
    return [...this.players.values()].filter((p) => p.alive);
  }

  get livingWolves() {
    return this.living.filter((p) => p.role === 'werewolf');
  }

  addPlayer({ name, token = null, bot = false, id = null }) {
    if (this.phase !== 'lobby') return { error: 'This game has already started.' };

    // Rejoin with an existing token (e.g. a page refresh).
    if (token) {
      const existing = [...this.players.values()].find((p) => p.token === token);
      if (existing) return { player: existing };
    }

    if (this.players.size >= this.settings.maxPlayers) {
      return { error: 'This lobby is full.' };
    }

    const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 16);
    if (!clean) return { error: 'Enter a name first.' };
    if (clean.length < 2) return { error: 'Names need at least 2 characters.' };
    const taken = [...this.players.values()].some(
      (p) => p.name.toLowerCase() === clean.toLowerCase()
    );
    if (taken) return { error: 'That name is already taken in this lobby.' };

    const player = {
      // Deterministic ids let a simulation reproduce an identical table.
      id: id || randomUUID().slice(0, 8),
      token: randomUUID(),
      name: clean,
      socketId: null,
      connected: false,
      alive: true,
      role: null,
      roleRevealed: false,
      knowledge: [],
      nightAction: null,
      vote: null,
      disconnectedAt: null,
      bot: !!bot,
      claim: null,
      botMemory: null,
    };

    this.players.set(player.id, player);
    if (!this.hostId) this.hostId = player.id;
    this.suggestRoles();
    this.pushLog(`${player.name} ${player.bot ? 'took a seat (bot)' : 'joined the lobby'}.`, 'join');
    return { player };
  }

  attach(playerId, socketId) {
    const player = this.players.get(playerId);
    if (!player) return null;
    player.socketId = socketId;
    player.connected = true;
    player.disconnectedAt = null;
    return player;
  }

  /**
   * A socket went away. In the lobby we keep the seat warm so a refresh does
   * not cost someone their place; an explicit leave (or the sweeper) removes it.
   */
  detach(socketId, { remove = false } = {}) {
    const player = [...this.players.values()].find((p) => p.socketId === socketId);
    if (!player) return null;
    player.connected = false;
    player.socketId = null;
    player.disconnectedAt = this.now();

    if (this.phase === 'lobby' && remove) {
      this.players.delete(player.id);
      if (this.hostId === player.id) this.reassignHost();
      this.suggestRoles();
      this.pushLog(`${player.name} left the lobby.`, 'leave');
    }
    return player;
  }

  /** Drops long-gone seats from a lobby. Returns true if anything changed. */
  sweep(now = this.now()) {
    if (this.phase !== 'lobby') return false;
    let changed = false;
    for (const player of [...this.players.values()]) {
      if (player.connected || !player.disconnectedAt) continue;
      if (now - player.disconnectedAt < 60_000) continue;
      this.players.delete(player.id);
      if (this.hostId === player.id) this.reassignHost();
      changed = true;
      this.pushLog(`${player.name} was dropped from the lobby.`, 'leave');
    }
    if (changed) this.suggestRoles();
    return changed;
  }

  reassignHost() {
    const candidates = this.connectedPlayers.length ? this.connectedPlayers : [...this.players.values()];
    this.hostId = candidates.length ? candidates[0].id : null;
  }

  findByToken(token) {
    return [...this.players.values()].find((p) => p.token === token) || null;
  }

  /* ---- lobby settings -------------------------------------------- */

  suggestRoles() {
    if (this.customRoles) return;
    this.settings = {
      maxPlayers: this.settings.maxPlayers,
      ...suggestedRoles(this.players.size),
    };
  }

  updateSettings(byId, patch = {}) {
    if (byId !== this.hostId) return { error: 'Only the host can change settings.' };
    if (this.phase !== 'lobby') return { error: 'The game has already started.' };

    const clampInt = (value, min, max) => {
      const n = Math.round(Number(value));
      if (!Number.isFinite(n)) return min;
      return Math.min(max, Math.max(min, n));
    };

    const count = this.players.size;
    const next = {
      maxPlayers: this.settings.maxPlayers,
      werewolf: clampInt(patch.werewolf ?? this.settings.werewolf, 1, 6),
      doctor: clampInt(patch.doctor ?? this.settings.doctor, 0, 3),
      seer: clampInt(patch.seer ?? this.settings.seer, 0, 3),
    };

    // Keep at least one villager unless the host explicitly fills the lobby.
    const maxWolves = Math.max(1, Math.floor((Math.max(count, 5) - 1) / 2));
    next.werewolf = Math.min(next.werewolf, maxWolves);
    while (next.werewolf + next.doctor + next.seer > Math.max(count, MIN_PLAYERS) && next.doctor + next.seer > 0) {
      if (next.doctor > 0) next.doctor -= 1;
      else next.seer -= 1;
    }

    this.settings = next;
    this.customRoles = true;
    return { ok: true };
  }

  roleSummary(count = this.players.size) {
    const wolves = this.settings.werewolf;
    const doctors = this.settings.doctor;
    const seers = this.settings.seer;
    const villagers = Math.max(0, count - wolves - doctors - seers);
    return { werewolf: wolves, doctor: doctors, seer: seers, villager: villagers };
  }

  validateStart(byId) {
    if (byId !== this.hostId) return 'Only the host can start the game.';
    if (this.phase !== 'lobby') return 'The game is already running.';
    const count = this.players.size;
    if (count < MIN_PLAYERS) return `You need at least ${MIN_PLAYERS} players to begin.`;
    const { werewolf, doctor, seer } = this.settings;
    if (werewolf < 1) return 'You need at least one werewolf.';
    if (werewolf >= count - werewolf) return 'Werewolves must be outnumbered by the village.';
    if (werewolf + doctor + seer > count) return 'Too many special roles for this many players.';
    if (count - werewolf - doctor - seer < 1) return 'Leave at least one plain villager in the game.';
    return null;
  }

  /* ---- game flow -------------------------------------------------- */

  /** The default role deal for a table of this size. */
  static suggestedRoles(playerCount) {
    return suggestedRoles(playerCount);
  }

  start(byId) {
    const problem = this.validateStart(byId);
    if (problem) return { error: problem };

    const roles = [];
    for (let i = 0; i < this.settings.werewolf; i++) roles.push('werewolf');
    for (let i = 0; i < this.settings.doctor; i++) roles.push('doctor');
    for (let i = 0; i < this.settings.seer; i++) roles.push('seer');
    while (roles.length < this.players.size) roles.push('villager');

    const dealt = shuffle(roles).slice(0, this.players.size);
    let index = 0;
    for (const player of this.players.values()) {
      if (player.bot) player.connected = true;
      player.claim = null;
      player.botMemory = null;
      player.alive = true;
      player.role = dealt[index++];
      player.roleRevealed = false;
      player.knowledge = [];
      player.nightAction = null;
      player.vote = null;
    }

    this.winner = null;
    this.day = 1;
    this.lastNight = null;
    this.lastVerdict = null;
    this.chat = [];
    this.log = [];
    this.pushLog('The village falls asleep. The game begins.', 'system');
    this.enterPhase('reveal');
    return { ok: true };
  }

  enterPhase(phase) {
    this.recordHistory();
    if (phase === 'night') this.addHistory({ type: 'night', day: this.day });
    if (phase === 'vote') this.addHistory({ type: 'day', day: this.day });
    this.phase = phase;
    const length = this.phaseLength(phase);
    this.phaseDuration = length;
    this.phaseEndsAt = length ? this.now() + length * 1000 : null;

    if (phase === 'night') {
      this.nightSettledAt = null;
      for (const p of this.players.values()) p.nightAction = null;
      this.pushLog(`Night ${this.day} falls over the village.`, 'night');
    }
    if (phase === 'vote') {
      this.voteSettledAt = null;
      for (const p of this.players.values()) p.vote = null;
    }
  }

  /**
   * Small tables (and solo tables full of bots) should not sit waiting on a
   * timer, so day phases scale with how many humans are actually talking.
   */
  phaseLength(phase) {
    const base = PHASE_LENGTHS[phase] || 0;
    if (!base) return 0;
    const humans = this.humanPlayers.length;

    // A solo table is a conversation, not a waiting room. The discussion needs
    // long enough for the bots to open, answer the human and make a case —
    // roughly four to six exchanges. It also grows once the human has spoken,
    // so being talked over is impossible.
    if (phase === 'discuss') {
      if (humans <= 1) return this.phaseExtended ? 45 : 25;
      return this.players.size <= 6 ? Math.round(base * 0.7) : base;
    }

    if (humans <= 1) return Math.round(base * (phase === 'vote' ? 0.6 : 1));
    return base;
  }

  /** Milliseconds left in the current phase (null when untimed). */
  remainingMs(now = this.now()) {
    return this.phaseEndsAt ? Math.max(0, this.phaseEndsAt - now) : null;
  }

  /** True when this seat has not yet been shown the current chat. */
  hasUnseenChat(playerId) {
    return (this.chatSeen.get(playerId) || 0) < this.chat.length;
  }

  /**
   * Called by whatever drives the clock. Returns true when the phase advanced:
   * the caller uses that to push a fresh view to every player.
   */
  tick(now = this.now()) {
    if (this.phase === 'lobby' || this.phase === 'over') return false;
    if (this.phaseEndsAt && now >= this.phaseEndsAt) {
      this.nightSettledAt = null;
      this.voteSettledAt = null;
      this.advance();
      return true;
    }
    if (this.settleNight(now)) return true;
    if (this.settleVote(now)) return true;
    return false;
  }

  /**
   * Start this phase over with a fresh clock. Used when a human speaks late in
   * a discussion: the conversation keeps going instead of the timer cutting
   * somebody off mid-sentence. Capped so the table can never be held hostage.
   */
  extendPhase(extraMs = 0, capMs = 45000) {
    if (!this.phaseEndsAt) return false;
    const lengthMs = (this.phaseDuration || 0) * 1000;
    if (extraMs <= 0 || lengthMs <= 0) return false;
    const nextMs = Math.min(capMs, lengthMs + extraMs);
    if (nextMs <= lengthMs) return false;
    this.phaseDuration = Math.round(nextMs / 1000);
    this.phaseEndsAt = this.now() + nextMs;
    this.phaseExtended = true;
    return true;
  }

  /**
   * "Keep talking." Any seated player may ask for more discussion time — that
   * is the point of it — while cutting a phase short stays a host privilege.
   */
  keepTalking(byId) {
    if (this.phase !== 'discuss') return { error: 'There is nothing to extend.' };
    const player = this.players.get(byId);
    if (!player || !player.alive) return { error: 'The dead cannot ask for the floor.' };
    if (this.phaseExtended) return { error: 'The table already gave you extra time.' };
    this.extendPhase(20000);
    this.pushLog(`${player.name} asked for more time.`, 'info');
    return { ok: true };
  }

  skip(byId) {
    if (byId !== this.hostId) return { error: 'Only the host can skip.' };
    if (!['dawn', 'discuss'].includes(this.phase)) return { error: 'You cannot skip this phase.' };
    this.advance();
    return { ok: true };
  }

  advance() {
    switch (this.phase) {
      case 'reveal':
        this.enterPhase('night');
        break;
      case 'night': {
        const report = this.resolveNight();
        this.pushDawnLog(report);
        this.enterPhase(this.winner ? 'over' : 'dawn');
        break;
      }
      case 'dawn':
        this.enterPhase('discuss');
        break;
      case 'discuss':
        this.enterPhase('vote');
        break;
      case 'vote': {
        this.resolveVote();
        this.enterPhase(this.winner ? 'over' : 'verdict');
        break;
      }
      case 'verdict':
        this.day += 1;
        this.enterPhase('night');
        break;
      default:
        break;
    }
  }

  /* ---- night ------------------------------------------------------ */

  nightAct(playerId, targetId) {
    const player = this.players.get(playerId);
    if (!player) return { error: 'Unknown player.' };
    if (this.phase !== 'night') return { error: 'It is not night.' };
    if (!player.alive) return { error: 'The dead cannot act.' };
    if (!['werewolf', 'doctor', 'seer'].includes(player.role)) return { error: 'You sleep through the night.' };

    const target = this.players.get(targetId);
    if (!target || !target.alive) return { error: 'Choose a living player.' };

    if (player.role === 'doctor' && this.lastSavedId === targetId) {
      // Standard table rule: no two nights of cover on the same person, or a
      // protected seer becomes unkillable and a one-wolf game unwinnable.
      return { error: 'You protected them last night — pick someone else.' };
    }

    if (player.role === 'seer') {
      if (player.nightAction) return { error: 'You have already looked into the night.' };
      player.nightAction = { targetId };
      player.knowledge.push({
        targetId,
        name: target.name,
        isWolf: target.role === 'werewolf',
        day: this.day,
      });
    } else {
      player.nightAction = { targetId };
    }

    if (this.allNightActorsDone()) this.advance();
    return { ok: true };
  }

  allNightActorsDone() {
    const actors = this.living.filter((p) =>
      ['werewolf', 'doctor', 'seer'].includes(p.role)
    );
    if (!actors.length) return true;
    return actors.every((p) => p.nightAction);
  }

  /**
   * Wait for night actors only as long as they need, then move on. Sitting out
   * a 40-second night because nobody else had an action is the most common
   * complaint about the pacing.
   */
  /** The same courtesy for the vote: once every living ballot is in, tally it. */
  settleVote(now) {
    if (this.phase !== 'vote' || !this.phaseEndsAt) return false;
    const everyVote = this.living.every((p) => p.vote);
    if (!everyVote) return false;
    if (!this.voteSettledAt) {
      this.voteSettledAt = now + VOTE_GRACE_MS;
      return false;
    }
    if (now < this.voteSettledAt) return false;
    this.voteSettledAt = null;
    this.advance();
    return true;
  }

  settleNight(now) {
    if (this.phase !== 'night' || !this.phaseEndsAt) return false;
    if (!this.allNightActorsDone()) return false;
    if (!this.nightSettledAt) {
      this.nightSettledAt = now + NIGHT_GRACE_MS;
      return false;
    }
    if (now < this.nightSettledAt) return false;
    this.nightSettledAt = null;
    this.advance();
    return true;
  }

  resolveNight() {
    const wolves = this.livingWolves;
    const wolfChoices = wolves.map((p) => p.nightAction && p.nightAction.targetId);
    const attackTargetId = topPick(tally(wolfChoices));

    const protectedIds = new Set(
      this.living
        .filter((p) => p.role === 'doctor' && p.nightAction)
        .map((p) => p.nightAction.targetId)
    );

    const deaths = [];
    let saved = false;
    this.lastSavedId = null;

    if (attackTargetId) {
      const victim = this.players.get(attackTargetId);
      if (victim && victim.alive) {
        if (protectedIds.has(attackTargetId)) {
          saved = true;
          this.lastSavedId = attackTargetId;
        } else {
          this.kill(victim);
          deaths.push({ id: victim.id, name: victim.name, role: victim.role, cause: 'werewolves' });
        }
      }
    }

    this.lastNight = { day: this.day, deaths, saved };
    this.checkWin();
    return this.lastNight;
  }

  pushDawnLog(report) {
    if (!report) return;
    if (!report.deaths.length) {
      this.pushLog('Dawn breaks. The village is intact — nobody died last night.', 'dawn');
      return;
    }
    for (const death of report.deaths) {
      this.pushLog(
        `${death.name} was found dead at dawn. They were a ${ROLES[death.role].name}.`,
        'dawn'
      );
    }
  }

  /** Marks a player dead. Callers write the log line, so the story reads well. */
  kill(player) {
    player.alive = false;
    player.vote = null;
    player.nightAction = null;
    player.roleRevealed = true;
  }

  /* ---- day / vote -------------------------------------------------- */

  castVote(playerId, targetId) {
    const player = this.players.get(playerId);
    if (!player) return { error: 'Unknown player.' };
    if (this.phase !== 'vote') return { error: 'It is not time to vote.' };
    if (!player.alive) return { error: 'The dead cannot vote.' };

    if (targetId === 'skip') {
      player.vote = 'skip';
    } else {
      const target = this.players.get(targetId);
      if (!target || !target.alive) return { error: 'Choose a living player.' };
      if (target.id === player.id) return { error: 'You cannot vote for yourself.' };
      player.vote = target.id;
    }

    if (this.living.every((p) => p.vote)) this.advance();
    return { ok: true };
  }

  resolveVote() {
    const counts = new Map();
    let skipped = 0;
    const ballots = [];

    for (const player of this.living) {
      if (player.vote === 'skip') {
        skipped += 1;
        ballots.push({ voterId: player.id, voterName: player.name, targetId: 'skip' });
      } else if (player.vote) {
        counts.set(player.vote, (counts.get(player.vote) || 0) + 1);
        ballots.push({ voterId: player.id, voterName: player.name, targetId: player.vote });
      }
    }

    let eliminated = null;
    let reason = null;
    let topCount = 0;
    let topIds = [];
    for (const [id, count] of counts) {
      if (count > topCount) {
        topCount = count;
        topIds = [id];
      } else if (count === topCount) {
        topIds.push(id);
      }
    }

    if (!counts.size) {
      reason = 'Nobody cast a vote. The village stands divided.';
    } else if (topIds.length > 1) {
      reason = 'The vote was tied. Nobody was banished.';
    } else if (skipped >= topCount) {
      reason = 'The village chose to spare everyone today.';
    } else {
      eliminated = this.players.get(topIds[0]);
      reason = `${eliminated.name} was banished by the village.`;
    }

    if (eliminated) {
      this.kill(eliminated);
      this.pushLog(`${eliminated.name} was banished by the vote.`, 'death');
      this.pushLog(`${eliminated.name} was a ${ROLES[eliminated.role].name}.`, 'verdict');
    }

    this.lastVerdict = {
      eliminated: eliminated
        ? { id: eliminated.id, name: eliminated.name, role: eliminated.role }
        : null,
      reason,
      ballots,
      counts: Object.fromEntries(counts),
      skipped,
      day: this.day,
    };

    this.checkWin();
    return this.lastVerdict;
  }

  /* ---- win conditions ---------------------------------------------- */

  checkWin() {
    if (this.winner) return this.winner;
    const wolves = this.livingWolves.length;
    const others = this.living.length - wolves;
    if (wolves === 0) {
      this.winner = 'village';
    } else if (wolves >= others) {
      this.winner = 'werewolf';
    } else {
      return null;
    }
    this.phase = 'over';
    this.phaseEndsAt = null;
    this.pushLog(
      this.winner === 'werewolf'
        ? 'The werewolves have taken the village.'
        : 'The village has survived. Every werewolf is dead.',
      'end'
    );
    return this.winner;
  }

  rematch(byId) {
    if (byId !== this.hostId) return { error: 'Only the host can start a new round.' };
    for (const player of this.players.values()) {
      player.alive = true;
      player.role = null;
      player.roleRevealed = false;
      player.knowledge = [];
      player.nightAction = null;
      player.vote = null;
    }
    this.phase = 'lobby';
    this.winner = null;
    this.day = 0;
    this.phaseEndsAt = null;
    this.lastNight = null;
    this.lastSavedId = null;
    this.lastVerdict = null;
    this.claims = [];
    this.accusations = [];
    this.history = [];
    this.chat = [];
    this.customRoles = false;
    this.suggestRoles();
    this.pushLog('Everyone returns to the lobby for another round.', 'system');
    return { ok: true };
  }

  /* ---- public history (what everyone can reason about) ---------------- */

  /** Freezes the outcome of a finished night/day so bots can reason later. */
  recordHistory() {
    const last = this.history[this.history.length - 1];
    if (this.phase === 'night' && last && last.type === 'night' && !last.deaths) {
      last.deaths = this.lastNight ? this.lastNight.deaths.map((d) => d.id) : [];
      last.saved = !!(this.lastNight && this.lastNight.saved);
    }
    if (this.phase === 'vote' && last && last.type === 'day' && !last.banished) {
      last.banished = this.lastVerdict && this.lastVerdict.eliminated ? this.lastVerdict.eliminated.id : null;
      last.tie = !!(this.lastVerdict && !this.lastVerdict.eliminated);
    }
  }

  addHistory(entry) {
    this.history.push({ day: this.day, ...entry });
    if (this.history.length > 40) this.history.shift();
  }

  /** A player publicly claims a role. Bots treat claims as evidence to weigh. */
  claimRole(playerId, role) {
    if (!ROLES[role]) return { error: 'Unknown role.' };
    const player = this.players.get(playerId);
    if (!player) return { error: 'Unknown player.' };
    if (!player.alive) return { error: 'The dead do not make claims.' };
    if (this.phase === 'lobby') return { error: 'The game has not begun.' };
    if (player.claim === role) return { error: 'You have already declared that.' };

    player.claim = role;
    this.claims.push({ playerId, name: player.name, role, day: this.day });
    if (this.claims.length > 40) this.claims.shift();

    const message = {
      id: randomUUID().slice(0, 8),
      playerId,
      name: player.name,
      text: `I am the ${ROLES[role].name}.`,
      kind: 'claim',
      role,
      at: this.now(),
    };
    this.chat.push(message);
    if (this.chat.length > 80) this.chat.splice(0, this.chat.length - 80);
    return message;
  }

  /**
   * A public accusation: "I think this player is a wolf". Unlike free chat this
   * is structured, so every player (and every bot) can weigh it as evidence.
   */
  accuse(playerId, targetId) {
    const player = this.players.get(playerId);
    const target = this.players.get(targetId);
    if (!player || !target) return { error: 'Unknown player.' };
    if (!player.alive) return { error: 'The dead cannot accuse.' };
    if (!target.alive) return { error: 'That player is already gone.' };
    if (player.id === target.id) return { error: 'You cannot accuse yourself.' };
    if (!['dawn', 'discuss', 'vote'].includes(this.phase)) {
      return { error: 'Accusations only land in daylight.' };
    }

    this.accusations.push({ playerId, name: player.name, targetId, day: this.day, at: this.now() });
    if (this.accusations.length > 60) this.accusations.shift();
    this.pushLog(`${player.name} accused ${target.name}.`, 'info');
    const message = {
      id: randomUUID().slice(0, 8),
      playerId,
      name: player.name,
      text: `I think ${target.name} is a werewolf.`,
      kind: 'accuse',
      targetId,
      at: this.now(),
    };
    this.chat.push(message);
    if (this.chat.length > 80) this.chat.splice(0, this.chat.length - 80);
    return message;
  }

  /** A public "this player is clean" statement, normally from the seer. */
  clearPlayer(playerId, targetId) {
    const player = this.players.get(playerId);
    const target = this.players.get(targetId);
    if (!player || !target) return { error: 'Unknown player.' };
    if (!player.alive) return { error: 'The dead cannot speak for the living.' };
    if (!['dawn', 'discuss', 'vote'].includes(this.phase)) {
      return { error: 'Save that for daylight.' };
    }
    if (player.claim !== 'seer') return { error: 'Only a claimed seer can clear someone publicly.' };
    const message = {
      id: randomUUID().slice(0, 8),
      playerId,
      name: player.name,
      text: `${target.name} is not a werewolf.`,
      kind: 'clear',
      targetId,
      at: this.now(),
    };
    this.chat.push(message);
    if (this.chat.length > 80) this.chat.splice(0, this.chat.length - 80);
    return message;
  }

  /* ---- chat --------------------------------------------------------- */

  addChat(playerId, text) {
    const player = this.players.get(playerId);
    if (!player) return { error: 'Unknown player.' };
    if (this.phase !== 'lobby' && !player.alive) {
      return { error: 'The dead cannot speak to the living.' };
    }
    if (['reveal', 'night'].includes(this.phase)) {
      return { error: 'The village is asleep. Chat is muted until dawn.' };
    }
    const clean = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    // Empty chat is a no-op (and must never reach an acknowledger as success).
    if (!clean) return { error: 'Say something first.' };
    const message = {
      id: randomUUID().slice(0, 8),
      playerId: player.id,
      name: player.name,
      text: clean,
      kind: 'chat',
      at: this.now(),
    };
    this.chat.push(message);
    if (this.chat.length > 80) this.chat.splice(0, this.chat.length - 80);

    // Talking takes time. When a human speaks late in a discussion, give the
    // room space to answer instead of cutting the conversation off — capped,
    // so nobody can hold the table hostage.
    if (this.phase === 'discuss' && !player.bot) {
      const remaining = this.remainingMs();
      if (remaining !== null && remaining < 12000) this.extendPhase(20000);
    }
    return message;
  }

  pushLog(text, type = 'info') {
    this.log.push({ id: randomUUID().slice(0, 8), text, type, at: this.now() });
    if (this.log.length > 60) this.log.splice(0, this.log.length - 60);
  }

  /* ---- views --------------------------------------------------------- */

  viewFor(playerId) {
    const me = this.players.get(playerId) || null;
    if (me) this.chatSeen.set(playerId, this.chat.length);
    const over = this.phase === 'over';
    const inGame = this.phase !== 'lobby' && this.phase !== 'over';
    const spectator = !!me && inGame && !me.alive;

    const wolfTeammates =
      me && me.role === 'werewolf'
        ? this.living.filter((p) => p.role === 'werewolf')
        : [];

    const votes = new Map();
    if (this.phase === 'vote' || this.phase === 'verdict' || over) {
      for (const p of this.players.values()) {
        if (p.vote && p.vote !== 'skip') votes.set(p.vote, (votes.get(p.vote) || 0) + 1);
      }
    }

    const players = [...this.players.values()].map((p) => {
      const revealRole =
        over ||
        !p.alive ||
        (me && me.id === p.id) ||
        (me && me.role === 'werewolf' && p.role === 'werewolf') ||
        (me && !me.alive);

      return {
        id: p.id,
        name: p.name,
        alive: p.alive,
        connected: p.connected,
        isHost: p.id === this.hostId,
        isBot: !!p.bot,
        isHuman: !p.bot,
        claim: p.claim,
        isYou: !!me && me.id === p.id,
        role: revealRole ? p.role : null,
        isWolf: p.role === 'werewolf',
        votes: votes.get(p.id) || 0,
        hasVoted: !!p.vote,
        hasActed: !!p.nightAction,
      };
    });

    return {
      code: this.code,
      phase: this.phase,
      day: this.day,
      phaseEndsAt: this.phaseEndsAt,
      phaseDuration: this.phaseDuration || 0,
      // Clock reference for every remote viewer. `serverNow` is the moment the
      // view was built; `phaseStartedAt` lets a client that never sees a second
      // message still animate the countdown from a single snapshot.
      phaseStartedAt: this.phaseEndsAt && this.phaseDuration
        ? this.phaseEndsAt - this.phaseDuration * 1000
        : null,
      serverNow: this.now(),
      winner: this.winner,
      hostId: this.hostId,
      settings: this.settings,
      rolePlan: this.roleSummary(),
      players,
      chat: this.chat.slice(-60),
      claims: this.claims.slice(-30),
      accusations: this.accusations.slice(-40),
      history: this.history.slice(-24),
      bots: this.players.size
        ? [...this.players.values()].filter((p) => p.bot).map((p) => p.id)
        : [],
      log: this.log.slice(-25),
      roleGuide: ROLES,
      lastNight: this.lastNight,
      lastVerdict: this.lastVerdict,
      you: me
        ? {
            id: me.id,
            name: me.name,
            role: inGame || over ? me.role : null,
            alive: me.alive,
            knowledge: me.knowledge,
            nightAction: me.nightAction ? me.nightAction.targetId : null,
            vote: me.vote,
            canSpeak:
              this.phase === 'lobby' ||
              (me.alive && !['reveal', 'night'].includes(this.phase)),
          }
        : null,
      wolves: me && me.role === 'werewolf'
        ? wolfTeammates.map((p) => ({
            id: p.id,
            name: p.name,
            alive: p.alive,
            connected: p.connected,
            targetId: p.nightAction ? p.nightAction.targetId : null,
          }))
        : [],
      voteStats: {
        livingCount: this.living.length,
        votedCount: this.living.filter((p) => p.vote).length,
      },
    };
  }
}

module.exports = {
  Game,
  ROLES,
  MIN_PLAYERS,
  MAX_PLAYERS,
  PHASE_LENGTHS,
  suggestedRoles,
};
