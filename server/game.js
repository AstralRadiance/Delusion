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
  hunter: {
    id: 'hunter',
    name: 'Hunter',
    team: 'village',
    tagline: 'If I go, I do not go alone.',
    description:
      'You have no night action. The moment you are killed — by the pack or by the village — you take one last shot and bring someone with you.',
    night: 'You sleep, but your finger stays on the trigger.',
    goal: 'Find the wolves. Your death is a weapon — spend it well.',
  },
  witch: {
    id: 'witch',
    name: 'Witch',
    team: 'village',
    tagline: 'One save. One poison. Choose.',
    description:
      'You hold two potions for the whole game: one can save the player the wolves attack tonight, one kills any player you choose. Each is spent once and never returns.',
    night: 'The wolves have chosen. Save them, poison someone, or do nothing.',
    goal: 'Spend both potions well and live to see the village win.',
  },
  jester: {
    id: 'jester',
    name: 'Jester',
    team: 'jester',
    tagline: 'You want them to hate you.',
    description:
      'You are not on anyone’s side. You win the moment the village votes you out — so be as suspicious as you dare. If the game ends without your banishment, you lose.',
    night: 'You sleep, dreaming of a gallows with your name on it.',
    goal: 'Get yourself banished by the village.',
  },
};

// Roles that act at night, in the order their choices matter.
const NIGHT_ACTORS = ['werewolf', 'doctor', 'seer', 'witch'];
// The pack. Everyone else counts towards the village population.
const WOLF_TEAM = ['werewolf'];
const VILLAGE_TEAM = ['villager', 'doctor', 'seer', 'hunter', 'witch'];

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
    // The hunter is a pure upside for the village and rarely warps a table,
    // so it appears as soon as there is room for it.
    hunter: playerCount >= 7 ? 1 : 0,
    // The witch is powerful enough to decide a game; keep her rare.
    witch: playerCount >= 9 ? 1 : 0,
    // A jester turns every vote into a trap. Only at larger tables, where a
    // single wildcard does not dominate the discussion.
    jester: playerCount >= 8 ? 1 : 0,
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
    this.voteHistory = [];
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
      hunter: clampInt(patch.hunter ?? this.settings.hunter ?? 0, 0, 2),
      witch: clampInt(patch.witch ?? this.settings.witch ?? 0, 0, 2),
      jester: clampInt(patch.jester ?? this.settings.jester ?? 0, 0, 1),
    };

    // Keep at least one villager unless the host explicitly fills the lobby.
    const maxWolves = Math.max(1, Math.floor((Math.max(count, 5) - 1) / 2));
    next.werewolf = Math.min(next.werewolf, maxWolves);
    // Drop the most exotic specials first when the table is too small for them.
    const trimOrder = ['jester', 'witch', 'hunter', 'doctor', 'seer'];
    while (
      next.werewolf + next.doctor + next.seer + next.hunter + next.witch + next.jester >
        Math.max(count, MIN_PLAYERS)
    ) {
      const victim = trimOrder.find((role) => next[role] > 0);
      if (!victim) break;
      next[victim] -= 1;
    }

    this.settings = next;
    this.customRoles = true;
    return { ok: true };
  }

  roleSummary(count = this.players.size) {
    const { werewolf, doctor, seer, hunter = 0, witch = 0, jester = 0 } = this.settings;
    const specials = werewolf + doctor + seer + hunter + witch + jester;
    return {
      werewolf,
      doctor,
      seer,
      hunter,
      witch,
      jester,
      villager: Math.max(0, count - specials),
    };
  }

  validateStart(byId) {
    if (byId !== this.hostId) return 'Only the host can start the game.';
    if (this.phase !== 'lobby') return 'The game is already running.';
    const count = this.players.size;
    if (count < MIN_PLAYERS) return `You need at least ${MIN_PLAYERS} players to begin.`;
    const { werewolf, doctor, seer, hunter = 0, witch = 0, jester = 0 } = this.settings;
    if (werewolf < 1) return 'You need at least one werewolf.';
    if (werewolf >= count - werewolf) return 'Werewolves must be outnumbered by the village.';
    const specials = werewolf + doctor + seer + hunter + witch + jester;
    if (specials > count) return 'Too many special roles for this many players.';
    // The jester is an extra faction, not a villager, so it does not count
    // towards the village majority the wolves have to overcome.
    if (count - specials < 1) return 'Leave at least one plain villager in the game.';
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
    const deal = ['werewolf', 'doctor', 'seer', 'hunter', 'witch', 'jester'];
    for (const role of deal) {
      for (let i = 0; i < (this.settings[role] || 0); i++) roles.push(role);
    }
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
      player.potionsUsed = {};
      player.revengeFired = false;
      player.revengeTargetId = null;
      player.diedOn = null;
      player.privateLog = [];
    }

    this.winner = null;
    this.day = 1;
    this.lastNight = null;
    this.lastVerdict = null;
    this.voteHistory = [];
    this.startedAt = this.now();
    this.endedAt = null;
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
    if (phase === 'discuss') this.discussExtendedMs = 0;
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
  extendPhase(extraMs = 0, capMs = 0) {
    if (!this.phaseEndsAt) return false;
    const lengthMs = (this.phaseDuration || 0) * 1000;
    if (extraMs <= 0 || lengthMs <= 0) return false;
    /*
     * `capMs` used to be a ceiling on the *total* phase length (45000). A
     * normal discussion is 90s, so the cap was already exceeded and the
     * extension became a no-op — while `keepTalking` still returned ok. The
     * cap is therefore a ceiling on the *extra* time, or on the total only
     * when a caller asks for one.
     */
    const extra = capMs > 0 ? Math.min(capMs, extraMs) : extraMs;
    this.phaseDuration = Math.round((lengthMs + extra) / 1000);
    this.phaseEndsAt = this.now() + lengthMs + extra;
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
    if (!this.extendPhase(20000)) return { error: 'There is no time left to extend.' };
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

  nightAct(playerId, targetId, options = {}) {
    const player = this.players.get(playerId);
    if (!player) return { error: 'Unknown player.' };
    if (this.phase !== 'night') return { error: 'It is not night.' };
    if (!player.alive) return { error: 'The dead cannot act.' };
    if (!NIGHT_ACTORS.includes(player.role)) return { error: 'You sleep through the night.' };

    // The witch's potions are not target picks: they are decisions about
    // someone else's choice, and each can only be spent once per game.
    if (player.role === 'witch') return this.witchAct(player, targetId, options);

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

  /**
   * The witch holds one save and one poison for the entire game. Her save is
   * only meaningful once the pack has chosen, so it is applied when the night
   * resolves rather than on the pick itself.
   */
  witchAct(player, targetId, options = {}) {
    const potions = this.witchPotions(player.id);
    const action = options.potion || (targetId ? 'save' : 'none');

    if (action === 'poison') {
      if (!potions.poison) return { error: 'Your poison is already spent.' };
      const target = this.players.get(targetId);
      if (!target || !target.alive) return { error: 'Choose a living player.' };
      if (target.id === player.id) return { error: 'You cannot poison yourself.' };
      player.nightAction = { targetId: target.id, potion: 'poison' };
      this.pushWitchLog(`${player.name} uncorked the poison.`, player);
    } else if (action === 'save') {
      if (!potions.save) return { error: 'Your saving draught is already spent.' };
      // She does not know who the pack picked; she names the person she is
      // willing to save, and it only matters if the pack chose them.
      const target = this.players.get(targetId);
      if (!target || !target.alive) return { error: 'Choose a living player.' };
      player.nightAction = { targetId: target.id, potion: 'save' };
      this.pushWitchLog(`${player.name} prepared a saving draught.`, player);
    } else {
      // Sitting out still counts as having acted, so the night can close.
      player.nightAction = { targetId: null, potion: 'none' };
    }

    if (this.allNightActorsDone()) this.advance();
    return { ok: true, potions: this.witchPotions(player.id) };
  }

  /** What is left in the witch's kit. Public only to the witch herself. */
  witchPotions(playerId) {
    const player = this.players.get(playerId);
    const spent = (player && player.potionsUsed) || {};
    return { save: !spent.save, poison: !spent.poison };
  }

  /** A private log line: only the witch (and the recap) ever sees these. */
  pushWitchLog(text, player) {
    if (!player) return;
    player.privateLog = player.privateLog || [];
    player.privateLog.push({ day: this.day, text });
    if (player.privateLog.length > 20) player.privateLog.shift();
  }

  /**
   * The hunter aims while alive; the shot fires the moment they die. Keeping
   * the aim public to nobody and private to them preserves the surprise.
   */
  hunterAim(playerId, targetId) {
    const player = this.players.get(playerId);
    if (!player) return { error: 'Unknown player.' };
    if (player.role !== 'hunter') return { error: 'Only the Hunter takes a shot.' };
    if (!player.alive) return { error: 'Your shot is already spent.' };
    if (player.revengeFired) return { error: 'You have already fired.' };
    if (this.phase === 'lobby') return { error: 'The game has not begun.' };
    if (targetId) {
      const target = this.players.get(targetId);
      if (!target || !target.alive) return { error: 'Choose a living player.' };
      if (target.id === player.id) return { error: 'Aim at somebody else.' };
    }
    player.revengeTargetId = targetId || null;
    return { ok: true, targetId: player.revengeTargetId };
  }

  allNightActorsDone() {
    const actors = this.living.filter((p) => NIGHT_ACTORS.includes(p.role));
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

    // The witch decides after the pack, which is what makes her save worth
    // holding: she can match the pack's pick, or undo it entirely.
    const witch = this.living.find((p) => p.role === 'witch');
    const witchAction = (witch && witch.nightAction) || null;
    const witchSaves = new Set();
    if (witchAction && witchAction.potion === 'save') {
      witchSaves.add(witchAction.targetId);
      witch.potionsUsed = { ...(witch.potionsUsed || {}), save: true };
      this.pushWitchLog(`${witch.name} spent the saving draught.`, witch);
    }

    const deaths = [];
    let saved = false;
    this.lastSavedId = null;

    if (attackTargetId) {
      const victim = this.players.get(attackTargetId);
      if (victim && victim.alive) {
        const doctored = protectedIds.has(attackTargetId);
        const witched = witchSaves.has(attackTargetId);
        if (doctored || witched) {
          saved = true;
          this.lastSavedId = attackTargetId;
        } else {
          this.kill(victim);
          deaths.push({ id: victim.id, name: victim.name, role: victim.role, cause: 'werewolves' });
        }
      }
    }

    // Poison lands regardless of protection — it is not a wound.
    if (witchAction && witchAction.potion === 'poison' && witchAction.targetId) {
      const poisoned = this.players.get(witchAction.targetId);
      if (poisoned && poisoned.alive) {
        witch.potionsUsed = { ...(witch.potionsUsed || {}), poison: true };
        this.pushWitchLog(`${witch.name} poisoned ${poisoned.name}.`, witch);
        this.kill(poisoned);
        deaths.push({ id: poisoned.id, name: poisoned.name, role: poisoned.role, cause: 'poison' });
      }
    }

    this.lastNight = { day: this.day, deaths: this.hunterRevenge(deaths), saved };
    this.checkWin();
    return this.lastNight;
  }

  /**
   * The hunter takes someone with them. Returned as an extra death so dawn,
   * the recap and the win check all see it without special-casing.
   */
  hunterRevenge(deaths) {
    const extra = [];
    for (const death of deaths) {
      const player = this.players.get(death.id);
      if (!player || player.role !== 'hunter' || player.revengeFired) continue;
      player.revengeFired = true;
      const target = this.players.get(player.revengeTargetId);
      if (!target || !target.alive || target.id === player.id) continue;
      this.kill(target);
      extra.push({ id: target.id, name: target.name, role: target.role, cause: 'hunter' });
      this.pushLog(`${player.name} was the Hunter — and took ${target.name} with them.`, 'death');
    }
    return [...deaths, ...extra];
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
    player.diedOn = { day: this.day, phase: this.phase };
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

    // The jester only ever wanted this. Being voted out is their win, and the
    // game ends immediately: nothing else has happened yet.
    this.voteHistory = this.voteHistory || [];
    this.voteHistory.push({
      day: this.day,
      ballots,
      counts: Object.fromEntries(counts),
      skipped,
      eliminated: eliminated
        ? { id: eliminated.id, name: eliminated.name, role: eliminated.role }
        : null,
    });
    if (this.voteHistory.length > 40) this.voteHistory.shift();

    const jested = !!eliminated && eliminated.role === 'jester';

    if (eliminated) {
      this.kill(eliminated);
      this.pushLog(`${eliminated.name} was banished by the vote.`, 'death');
      this.pushLog(`${eliminated.name} was a ${ROLES[eliminated.role].name}.`, 'verdict');
    }

    // Banishing the hunter is still killing the hunter: their shot fires from
    // the gallows just as it would from the night's wounds.
    const revenge = eliminated
      ? this.hunterRevenge([
          { id: eliminated.id, name: eliminated.name, role: eliminated.role, cause: 'vote' },
        ]).filter((d) => d.id !== eliminated.id)
      : [];

    this.lastVerdict = {
      eliminated: eliminated
        ? { id: eliminated.id, name: eliminated.name, role: eliminated.role }
        : null,
      // Anybody the hunter took down on the way out.
      revenge,
      jester: jested,
      reason: jested
        ? `${eliminated.name} was banished — and was the Jester. They wanted exactly this.`
        : reason,
      ballots,
      counts: Object.fromEntries(counts),
      skipped,
      day: this.day,
    };

    if (jested) {
      this.winner = 'jester';
      this.phase = 'over';
      this.phaseEndsAt = null;
      this.pushLog('The Jester got what they wanted. The village danced to their tune.', 'end');
      return this.lastVerdict;
    }

    this.checkWin();
    return this.lastVerdict;
  }

  /**
   * Every ballot ever cast, in a form the table can read back. This is the
   * richest public signal in the game: who voted with whom, and who changed
   * their mind once the numbers were clear.
   */
  votingRecord() {
    return (this.voteHistory || []).slice(-40);
  }

  /**
   * How each seat voted across the game, so a pattern is visible at a glance:
   * "always voted with the wolves" is hard to see round by round.
   */
  votingPatterns() {
    const byId = new Map();
    for (const round of this.voteHistory || []) {
      for (const ballot of round.ballots || []) {
        if (!byId.has(ballot.voterId)) {
          byId.set(ballot.voterId, {
            playerId: ballot.voterId,
            name: ballot.voterName,
            votes: [],
            skipped: 0,
          });
        }
        const row = byId.get(ballot.voterId);
        if (ballot.targetId === 'skip') {
          row.skipped += 1;
        } else {
          const target = this.players.get(ballot.targetId);
          row.votes.push({
            day: round.day,
            targetId: ballot.targetId,
            targetName: target ? target.name : ballot.targetName || 'Unknown',
          });
        }
      }
    }
    return [...byId.values()];
  }

  /* ---- win conditions ---------------------------------------------- */

  checkWin() {
    if (this.winner) return this.winner;
    const wolves = this.livingWolves.length;
    // The jester counts in the living, but is on nobody's side; while they are
    // alive the village still needs to outnumber the pack.
    const others = this.living.length - wolves;
    if (wolves === 0) {
      // A living jester who never got banished simply loses alongside them.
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
    this.voteHistory = [];
    this.claims = [];
    this.accusations = [];
    this.history = [];
    this.chat = [];
    this.recap = null;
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

    /*
     * Talking takes time. When a human speaks late in a discussion, give the
     * room space to answer instead of cutting somebody off mid-sentence.
     *
     * The cap has to be measured against how far this phase has *already*
     * been stretched, not against its length: a busy table can otherwise add
     * twenty seconds per message, forever. `discussExtendedMs` is the budget;
     * once it is spent, late chatter no longer moves the clock.
     */
    if (this.phase === 'discuss' && !player.bot) {
      const remaining = this.remainingMs();
      const spent = this.discussExtendedMs || 0;
      const budget = 45_000;
      if (remaining !== null && remaining < 12_000 && spent < budget) {
        const extra = Math.min(20_000, budget - spent);
        const before = this.phaseEndsAt;
        if (this.extendPhase(extra)) this.discussExtendedMs = spent + extra;
        void before;
      }
    }
    return message;
  }

  pushLog(text, type = 'info') {
    this.log.push({ id: randomUUID().slice(0, 8), text, type, at: this.now() });
    if (this.log.length > 60) this.log.splice(0, this.log.length - 60);
  }

  /* ---- spectators ---------------------------------------------------- */

  /**
   * The board after the whistle: every role is public, and the recap rides
   * along. Used by the browser-hosted build, which broadcasts a single board
   * to everybody and so cannot reveal roles per seat.
   */
  aftermathView() {
    const view = this.buildView(null, {
      revealAll: true,
      spectator: { id: null, name: 'Table', alive: false },
    });
    view.aftermath = true;
    view.you = null;
    view.spectator = false;
    return view;
  }

  /**
   * A spectator is somebody watching a game they are not playing in. They get
   * the public board only: no roles, no night picks, no hidden chat. The dead
   * are handled separately — they are still seated, and they already earned
   * the right to see the truth.
   */
  spectatorView() {
    const me = {
      id: null,
      name: 'Spectator',
      role: null,
      alive: false,
      knowledge: [],
      nightAction: null,
      vote: null,
      canSpeak: false,
      spectating: true,
    };
    return this.buildView(null, { spectator: me });
  }

  /* ---- post-game recap ----------------------------------------------- */

  /**
   * The story of the game told back to the table: every death in order, every
   * vote, every claim, and the calls that mattered. Built from data the engine
   * already records, so it can never disagree with what happened.
   */
  buildRecap() {
    if (this.recap) return this.recap;
    if (this.phase !== 'over') return null;

    const nameOf = (id) => {
      const p = this.players.get(id);
      return p ? p.name : 'Unknown';
    };
    const roleName = (role) => (ROLES[role] ? ROLES[role].name : role);

    const deaths = [...this.players.values()]
      .filter((p) => p.diedOn)
      .sort((a, b) => (a.diedOn.day - b.diedOn.day) || 0)
      .map((p) => ({
        id: p.id,
        name: p.name,
        role: p.role,
        roleName: roleName(p.role),
        team: ROLES[p.role] ? ROLES[p.role].team : null,
        day: p.diedOn.day,
        phase: p.diedOn.phase,
        isBot: !!p.bot,
      }));

    const standings = [...this.players.values()].map((p) => ({
      id: p.id,
      name: p.name,
      role: p.role,
      roleName: roleName(p.role),
      team: ROLES[p.role] ? ROLES[p.role].team : null,
      alive: p.alive,
      isBot: !!p.bot,
      won: this.playerWon(p),
    }));

    // The moment the village got it wrong, and the moment they got it right.
    const swings = (this.voteHistory || [])
      .filter((round) => round.eliminated)
      .map((round) => ({
        day: round.day,
        name: round.eliminated.name,
        role: round.eliminated.role,
        roleName: roleName(round.eliminated.role),
        correct: round.eliminated.role === 'werewolf',
        jester: round.eliminated.role === 'jester',
      }));

    const mvp = this.pickMvp(standings);

    const durationMs = (this.endedAt || this.now()) - (this.startedAt || this.createdAt);

    this.recap = {
      winner: this.winner,
      days: this.day,
      durationMs,
      deaths,
      standings,
      swings,
      mvp,
      claims: this.claims.slice(-20),
      events: this.log.slice(-40),
      votingPatterns: this.votingPatterns(),
    };
    return this.recap;
  }

  /** Did this seat end on the winning side? */
  playerWon(player) {
    if (!this.winner) return false;
    if (player.role === 'jester') return this.winner === 'jester';
    if (this.winner === 'jester') return false;
    if (this.winner === 'werewolf') return player.role === 'werewolf';
    return VILLAGE_TEAM.includes(player.role);
  }

  /**
   * A light MVP: the winning-side player who read the table best. Wolves get
   * credit for surviving; villagers for voting out actual wolves.
   */
  pickMvp(standings) {
    if (!this.winner) return null;
    const winners = standings.filter((s) => s.won && s.role);
    if (!winners.length) return null;
    const wolfVotes = new Map();
    for (const round of this.voteHistory || []) {
      if (!round.eliminated || round.eliminated.role !== 'werewolf') continue;
      for (const b of round.ballots || []) {
        if (b.targetId === round.eliminated.id) {
          wolfVotes.set(b.voterId, (wolfVotes.get(b.voterId) || 0) + 1);
        }
      }
    }
    const scored = winners.map((s) => {
      let score = s.alive ? 2 : 0; // survival matters
      score += (wolfVotes.get(s.id) || 0) * 3; // voting out real wolves matters more
      if (s.role === 'seer') score += 1;
      return { ...s, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0] && scored[0].score > 0 ? scored[0] : winners[0];
  }

  /* ---- views --------------------------------------------------------- */

  viewFor(playerId) {
    return this.buildView(playerId, {});
  }

  buildView(playerId, options = {}) {
    const spectator = options.spectator || null;
    const me = spectator || this.players.get(playerId) || null;
    if (playerId) this.chatSeen.set(playerId, this.chat.length);
    const over = this.phase === 'over';
    const inGame = this.phase !== 'lobby' && this.phase !== 'over';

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
      // Spectators are strangers to the table: they get the public board only,
      // so a stream or a friend watching cannot leak a role into a voice call.
      const revealRole =
        options.revealAll ||
        (!spectator &&
          (over ||
            !p.alive ||
            (me && me.id === p.id) ||
            (me && me.role === 'werewolf' && p.role === 'werewolf') ||
            (me && !me.alive)));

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
        // Only ever true where the role is already visible. This field used
        // to say `role === 'werewolf'` outright, which marked the wolves'
        // seats on the spectator board — and the browser-hosted build sends
        // exactly that board to every guest.
        isWolf: revealRole && p.role === 'werewolf',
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
      // The UI offers "Keep talking" only while it is still available; without
      // this flag it offered the button all discussion, and pressing it after
      // an extension answered "the table already gave you extra time".
      phaseExtended: !!this.phaseExtended,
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
      // Public history, available to every viewer including spectators.
      votingRecord: this.votingRecord(),
      votingPatterns: this.votingPatterns(),
      recap: this.phase === 'over' ? this.buildRecap() : null,
      spectator: !!spectator,
      you: me
        ? {
            id: me.id,
            name: me.name,
            role: inGame || over ? me.role : null,
            alive: me.alive,
            knowledge: me.knowledge,
            nightAction: me.nightAction ? me.nightAction.targetId : null,
            nightPotion: me.nightAction ? me.nightAction.potion || null : null,
            actedTonight: !!me.nightAction,
            vote: me.vote,
            canSpeak:
              this.phase === 'lobby' ||
              (me.alive && !['reveal', 'night'].includes(this.phase)),
            potions: me.role === 'witch' ? this.witchPotions(me.id) : null,
            revengeTargetId: me.role === 'hunter' ? me.revengeTargetId || null : null,
            revengeFired: !!me.revengeFired,
            privateLog: me.privateLog || [],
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
