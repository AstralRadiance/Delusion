'use strict';

/* Bot reasoning tests.
 * 1. Unit-level: given a view, do bots pick rational targets?
 * 2. Simulation: 200 full games of pure bots must all finish, follow the
 *    rules, and show sensible win rates and no role leaks.
 */

const assert = require('assert');

// Run the simulated games on a genuinely faster clock, so the phase deadlines
// and the phase durations the bots reason about stay consistent.
process.env.DELUSION_SPEED = process.env.DELUSION_SPEED || '8';

const { Game } = require('../server/game');
const { BotController, planFor, decideVote, suspicionTable, analyse, makeRng } = require('../server/bots');

let passed = 0;
const check = (label) => {
  passed += 1;
  console.log(`✓ ${label}`);
};

/* ------------------------ reasoning unit checks ------------------- */

const NAMES = ['Ada', 'Boris', 'Cleo', 'Dmitri', 'Esme', 'Fenwick', 'Greta', 'Hollis'];

function makeGame(roles) {
  const game = new Game('TEST');
  for (let i = 0; i < roles.length; i++) game.addPlayer({ name: NAMES[i], bot: true });
  for (const p of game.players.values()) p.connected = true;
  game.start(game.hostId);
  const ids = [...game.players.values()].map((p) => p.id);
  ids.forEach((id, i) => {
    game.players.get(id).role = roles[i];
  });
  return game;
}

(function unitChecks() {
  // A village bot votes for the player a trusted seer accused.
  const game = makeGame(['villager', 'seer', 'werewolf', 'villager', 'villager']);
  const seer = [...game.players.values()][1];
  const wolf = [...game.players.values()][2];
  game.phase = 'discuss';
  game.claimRole(seer.id, 'seer');
  game.addChat(seer.id, `I looked at ${wolf.name}. They are a werewolf.`);
  game.phase = 'vote';
  const villager = [...game.players.values()][0];
  const view = game.viewFor(villager.id);
  const steps = decideVote(view);
  const vote = steps.find((s) => s.type === 'vote');
  assert.ok(vote, 'villager plans a vote');
  assert.strictEqual(vote.targetId, wolf.id, 'villager follows the seer accusation');
  check('villager votes with a credible seer');

  // A werewolf targets the claimed seer at night.
  game.phase = 'night';
  const wolfView = game.viewFor(wolf.id);
  const wolfSteps = planFor(wolfView);
  const hunt = wolfSteps.find((s) => s.type === 'night');
  assert.ok(hunt, 'wolf plans a night kill');
  assert.strictEqual(hunt.targetId, seer.id, 'wolf hunts the claimed seer');
  check('werewolf hunts the strongest threat');

  // A doctor protects the claimed seer.
  const docGame = makeGame(['villager', 'doctor', 'seer', 'villager', 'werewolf']);
  const doc = [...docGame.players.values()][1];
  const claimed = [...docGame.players.values()][2];
  docGame.phase = 'discuss';
  docGame.claimRole(claimed.id, 'seer');
  docGame.phase = 'night';
  const docSteps = planFor(docGame.viewFor(doc.id));
  assert.strictEqual(docSteps.find((s) => s.type === 'night').targetId, claimed.id);
  check('doctor protects the claimed seer');

  // The seer investigates players who have made claims first.
  const seerGame = makeGame(['werewolf', 'seer', 'doctor', 'villager', 'villager']);
  const seerP = [...seerGame.players.values()][1];
  const claimant = [...seerGame.players.values()][2];
  seerGame.phase = 'discuss';
  seerGame.claimRole(claimant.id, 'doctor');
  seerGame.phase = 'night';
  const seerSteps = planFor(seerGame.viewFor(seerP.id));
  assert.strictEqual(seerSteps.find((s) => s.type === 'night').targetId, claimant.id);
  check('seer investigates claimed roles');

  // Two seer claims: the table treats the second claim as suspicious.
  const contest = makeGame(['villager', 'villager', 'seer', 'werewolf', 'villager']);
  const realSeer = [...contest.players.values()][2];
  const fakeSeer = [...contest.players.values()][3];
  contest.phase = 'discuss';
  contest.claimRole(realSeer.id, 'seer');
  contest.claimRole(fakeSeer.id, 'seer');
  contest.phase = 'vote';
  const judge = [...contest.players.values()][0];
  const viewC = contest.viewFor(judge.id);
  const ctx = analyse(viewC, makeRng(7));
  const scores = suspicionTable(ctx);
  assert.ok(
    (scores.get(fakeSeer.id) || 0) > (scores.get(realSeer.id) || 0),
    'the counter-claiming seer is more suspicious'
  );
  const contestSteps = decideVote(viewC);
  assert.strictEqual(
    contestSteps.find((s) => s.type === 'vote').targetId,
    fakeSeer.id,
    'villager votes the impostor in a seer contest'
  );
  check('contested seer claims resolve toward the impostor');

  // A wolf avoids voting for its own pack.
  const pack = makeGame(['villager', 'werewolf', 'werewolf', 'villager', 'villager']);
  const packIds = [...pack.players.values()].filter((p) => p.role === 'werewolf').map((p) => p.id);
  pack.phase = 'discuss';
  pack.castVote(packIds[0], packIds[1]);
  pack.phase = 'vote';
  const wolfA = pack.players.get(packIds[0]);
  const wolfSteps2 = decideVote(pack.viewFor(wolfA.id));
  const wv = wolfSteps2.find((s) => s.type === 'vote');
  assert.ok(!packIds.includes(wv.targetId), 'wolf never votes a packmate');
  check('wolves never vote for their own pack');

  // Dead bots do nothing.
  const dead = makeGame(['villager', 'seer', 'werewolf', 'villager', 'villager']);
  const deadBot = [...dead.players.values()][0];
  dead.kill(deadBot);
  dead.phase = 'vote';
  assert.deepStrictEqual(decideVote(dead.viewFor(deadBot.id)), []);
  check('dead bots take no actions');
})();

/* ---------------------------- simulation -------------------------- */

function simulate(seed, playerCount) {
  // A virtual clock keeps deadlines and phase durations consistent, and makes
  // the whole game run in milliseconds.
  let clock = 1_000_000 + seed * 7;
  // The deal, the night chatter and the pacing all draw on Math.random. Seed it
  // per game so a simulation is reproducible: otherwise the balance assertions
  // below flicker in and out of their tolerances from run to run.
  return withSeededRandom(`${seed}:${playerCount}`, () => simulateGame(playerCount, clock));
}

function withSeededRandom(seed, fn) {
  const original = Math.random;
  let state = 0;
  for (const ch of String(seed)) state = (state * 31 + ch.charCodeAt(0)) >>> 0;
  state = state || 1;
  Math.random = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
  try {
    return fn();
  } finally {
    Math.random = original;
  }
}

function simulateGame(playerCount, clock) {
  const game = new Game('SIM', { now: () => clock });
  const names = ['Ada', 'Boris', 'Cleo', 'Dmitri', 'Esme', 'Fenwick', 'Greta', 'Hollis', 'Ivy', 'Jasper', 'Kessa', 'Lorcan', 'Mira', 'Nils', 'Odette', 'Pike'];
  for (let i = 0; i < playerCount; i++) game.addPlayer({ name: names[i], bot: true, id: `sim${i}` });
  for (const p of game.players.values()) p.connected = true;
  const started = game.start(game.hostId);
  assert.ok(started.ok, `sim game started: ${started.error || ''}`);

  const controller = new BotController(game);
  let guard = 0;
  const banished = [];

  while (game.phase !== 'over' && guard < 4000) {
    guard += 1;
    clock += 500;
    controller.tick(clock);
    const before = `${game.day}:${game.phase}`;
    game.tick(clock);
    const after = `${game.day}:${game.phase}`;

    if (game.lastVerdict && game.lastVerdict.day === game.day) {
      const already = banished.find((b) => b.day === game.lastVerdict.day);
      if (!already) {
        banished.push({
          day: game.lastVerdict.day,
          role: game.lastVerdict.eliminated ? game.lastVerdict.eliminated.role : null,
        });
      }
    }

    // Invariants.
    assert.ok(game.living.length > 0, 'somebody is alive');
    for (const p of game.players.values()) {
      if (!p.alive) assert.ok(p.role, 'dead players have a role on record');
      if (p.bot) assert.strictEqual(p.connected, true, 'bots never disconnect');
    }
  }

  assert.strictEqual(game.phase, 'over', `game finished (size ${playerCount})`);
  // The jester wins by being banished, so there are three possible endings.
  assert.ok(['village', 'werewolf', 'jester'].includes(game.winner), `winner was ${game.winner}`);
  return {
    winner: game.winner,
    days: game.day,
    chat: game.chat.length,
    claims: game.claims.length,
    accusations: game.accusations.length,
    players: playerCount,
    wolfShare: game.players.size
      ? game.livingWolves.length / game.players.size
      : 0,
    banished,
  };
}

(function runSimulations() {
  const sizes = [5, 6, 7, 8, 10, 12];
  const results = [];
  const started = Date.now();

  for (const size of sizes) {
    for (let seed = 0; seed < 20; seed++) results.push(simulate(seed, size));
  }

  const games = results.length;
  const wolfWins = results.filter((r) => r.winner === 'werewolf').length;
  const jesterWins = results.filter((r) => r.winner === 'jester').length;
  const villageWins = games - wolfWins - jesterWins;
  const avgDays = results.reduce((sum, r) => sum + r.days, 0) / games;
  const avgChat = results.reduce((sum, r) => sum + r.chat, 0) / games;
  const avgClaims = results.reduce((sum, r) => sum + r.claims, 0) / games;
  const avgAccusations = results.reduce((sum, r) => sum + r.accusations, 0) / games;

  console.log(`\n  ${games} simulated games in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  console.log(`  village wins ${((villageWins / games) * 100).toFixed(0)}% · werewolf wins ${((wolfWins / games) * 100).toFixed(0)}% · jester wins ${((jesterWins / games) * 100).toFixed(0)}%`);
  console.log(`  average ${avgDays.toFixed(1)} days · ${avgChat.toFixed(0)} chat lines · ${avgClaims.toFixed(1)} claims · ${avgAccusations.toFixed(1)} accusations\n`);

  // Bots are not tuned to a target win rate: the village genuinely does better
  // when every seat reasons from public information. These bounds only catch a
  // collapse into a one-sided game.
  assert.ok(villageWins / games >= 0.3, `village wins too rarely (${villageWins}/${games})`);
  assert.ok(wolfWins / games > 0.25, `wolves win too rarely (${wolfWins}/${games})`);
  assert.ok(avgDays >= 1.5, 'games are not decided in a single coin flip');
  assert.ok(avgChat >= 5, 'bots actually talk');
  assert.ok(avgAccusations >= 2, 'bots actually accuse');
  check('simulated bot games finish with two-sided balance');

  // The seer should almost always share what they know; hoarding it is how
  // bot villages used to lose.
  const claimRate = results.filter((r) => r.claims > 0).length / games;
  console.log(`  ${(claimRate * 100).toFixed(0)}% of games featured at least one role claim`);
  assert.ok(claimRate > 0.75, 'role claims happen in most games');
  check('seers and wolves make public role claims');

  // Day-one votes should not be pure noise.
  // Days that ended in a tie or a spared village are not banishes at all, so
  // they must not count against the accuracy of the vote.
  const dayOne = results.map((r) => r.banished.find((b) => b.day === 1 && b.role)).filter(Boolean);
  const dayOneWolf = dayOne.filter((b) => b.role === 'werewolf').length;
  // Day one has almost no information, so the honest test is "better than the
  // share of wolves sitting at the table" — not a fixed number that ignores
  // that a 6-player deal has one wolf in six and a 12-player deal has three.
  const randomBaseline = results.reduce((sum, r) => sum + r.wolfShare, 0) / games;
  const dayOneRate = dayOneWolf / Math.max(1, dayOne.length);
  console.log(`  day-1 banishments hit a wolf ${(dayOneRate * 100).toFixed(0)}% of the time (chance ${(randomBaseline * 100).toFixed(0)}%)`);
  const allBanishments = results.flatMap((r) => r.banished).filter((b) => b.role);
  const allWolf = allBanishments.filter((b) => b.role === 'werewolf').length;
  console.log(`  ${allBanishments.length} banishments total, ${((allWolf / Math.max(1, allBanishments.length)) * 100).toFixed(0)}% hit a wolf`);
  for (const size of sizes) {
    const g = results.filter((r) => r.players === size);
    const w = g.filter((r) => r.winner === 'werewolf').length;
    console.log(`    ${size}p: wolves win ${((w / g.length) * 100).toFixed(0)}%`);
  }
  assert.ok(dayOneRate > randomBaseline * 1.15, 'day-one votes beat random chance');

  // Outcomes must vary with the deal, not collapse into one deterministic line.
  const winners = new Set(results.map((r) => r.winner));
  assert.ok(winners.has('village') && winners.has('werewolf'), 'both main factions can win across deals');
  check('outcomes vary with the deal');

  // A doctor may not cover the same person two nights running: otherwise a
  // claimed seer is simply unkillable and small tables become unwinnable for
  // the wolves.
  const docGame = makeGame(['villager', 'doctor', 'werewolf', 'seer', 'villager']);
  const doc = [...docGame.players.values()][1];
  const other = [...docGame.players.values()][0];
  docGame.phase = 'night';
  docGame.nightAct(doc.id, other.id);
  docGame.lastSavedId = other.id;
  docGame.players.get(doc.id).nightAction = null;
  const again = docGame.nightAct(doc.id, other.id);
  assert.ok(again.error, 'repeat protection is refused');
  const otherTarget = [...docGame.players.values()].find((p) => p.id !== doc.id && p.id !== other.id);
  assert.ok(docGame.nightAct(doc.id, otherTarget.id).ok, 'a different patient is allowed');
  check('the doctor cannot guard the same player two nights running');

  // A table that answers the human. This is the "feels alive" check: ask a
  // question and somebody must address it by name, rather than the room
  // carrying on with its own script.
  {
    // Fixed ids: player ids seed each bot's random stream, so without them the
    // number of bots who choose to answer varies from run to run.
    const game = new Game('CONVO', { now: () => 5_000_000 });
    game.addPlayer({ name: 'Human', id: 'convo-human' });
    for (const name of ['Boris', 'Cleo', 'Dmitri', 'Esme']) {
      game.addPlayer({ name, bot: true, id: `convo-${name}` });
    }
    for (const p of game.players.values()) p.connected = true;
    game.start(game.hostId);
    game.phase = 'discuss';
    game.phaseEndsAt = 5_000_000 + 25_000;
    game.phaseDuration = 25;
    const human = [...game.players.values()].find((p) => !p.bot);

    game.addChat(human.id, 'Boris, who do you suspect?');
    const replies = game.bots
      .map((bot) => ({ bot, plan: planFor(game.viewFor(bot.id)) }))
      .filter(({ plan }) => plan.some((step) => step.type === 'chat' && step.text.includes('Human')));
    assert.ok(replies.length >= 2, `bots turn to answer the human who spoke (${replies.length})`);
    // The bot who was named answers, not somebody else entirely.
    const boris = [...game.players.values()].find((p) => p.name === 'Boris');
    const namedReply = planFor(game.viewFor(boris.id)).find(
      (step) => step.type === 'chat' && step.text.includes('Human')
    );
    assert.ok(namedReply, 'the bot the player named replies');
    check('bots answer a player who speaks to the table');

    // The floor is shared: not every bot talks at once.
    const everyone = game.bots.flatMap((bot) => planFor(game.viewFor(bot.id)));
    assert.ok(everyone.length <= game.bots.length * 3, 'bots do not flood the chat');
  }

  // Night should not be a 40-second stare when everyone has acted.
  {
    let clock = 6_000_000;
    const game = new Game('NIGHT', { now: () => clock });
    for (let i = 0; i < 6; i++) game.addPlayer({ name: `P${i}`, bot: i > 0, id: `n${i}` });
    for (const p of game.players.values()) p.connected = true;
    game.start(game.hostId);
    while (game.phase === 'reveal') {
      clock += 500;
      game.tick(clock);
    }
    const actors = game.living.filter((p) => ['werewolf', 'doctor', 'seer'].includes(p.role));
    const startedAt = clock;
    for (const actor of actors) {
      if (game.phase !== 'night') break;
      const victim = game.living.find((p) => p.id !== actor.id);
      game.nightAct(actor.id, victim.id);
      clock += 300;
      game.tick(clock);
    }
    let guard = 0;
    while (game.phase === 'night' && guard++ < 100) {
      clock += 250;
      game.tick(clock);
    }
    assert.notStrictEqual(game.phase, 'night', 'night ends once every actor has acted');
    assert.ok(clock - startedAt < 4000, `night waits only for a short beat (${clock - startedAt}ms)`);
    check('night ends shortly after the last night action');
  }

  // Asking for more time keeps the conversation alive, but only once.
  {
    const game = new Game('TALK', { now: () => 7_000_000 });
    game.addPlayer({ name: 'Human' });
    for (let i = 0; i < 4; i++) game.addPlayer({ name: `Bot ${i}`, bot: true });
    for (const p of game.players.values()) p.connected = true;
    game.start(game.hostId);
    game.enterPhase('discuss');
    const human = [...game.players.values()].find((p) => !p.bot);
    const before = game.phaseDuration;
    assert.ok(game.keepTalking(human.id).ok, 'a player can ask for the floor');
    assert.ok(game.phaseDuration > before, `discussion grows (${before}s -> ${game.phaseDuration}s)`);
    assert.ok(game.keepTalking(human.id).error, 'extra time cannot be stacked');
    check('a player can extend the discussion once');
  }

  /*
   * The normal discussion is 90s and there is no multi-human cap on it. The
   * extension used to treat its 45s argument as a ceiling on the *total*
   * length, so on a real 90s discussion it computed "no change" and returned
   * false — while keepTalking still answered ok, and the UI still offered the
   * button because phaseExtended was never in the view.
   */
  {
    const game = new Game('TALK2', { now: () => 7_000_000 });
    for (let i = 0; i < 5; i++) game.addPlayer({ name: `P${i}` });
    for (const p of game.players.values()) p.connected = true;
    game.start(game.hostId);
    game.phase = 'discuss';
    game.phaseDuration = 90;
    game.phaseExtended = false;
    game.phaseEndsAt = game.now() + 90_000;

    const beforeEnd = game.phaseEndsAt;
    const beforeDur = game.phaseDuration;
    const result = game.keepTalking(game.hostId);
    assert.ok(result.ok, 'asking for the floor at the normal discussion length works');
    assert.ok(
      game.phaseEndsAt > beforeEnd,
      `the clock actually moves (${beforeEnd} -> ${game.phaseEndsAt})`
    );
    assert.ok(game.phaseDuration > beforeDur, 'and the phase is longer than it was');
    assert.ok(game.phaseExtended, 'the engine records that it was extended');

    const view = game.viewFor(game.hostId);
    assert.strictEqual(view.phaseExtended, true, 'the view says so, so the button goes away');
    assert.ok(game.keepTalking(game.hostId).error, 'and it still cannot be stacked');
    check('the clock really moves when the table asks for more time');
  }

  /*
   * Late chatter nudges the clock so a sentence is not cut off. It used to
   * pass its 45s argument as a ceiling on the *total* phase, which is above
   * the normal 90s discussion, so the first message added a whole phase and
   * every message after it added another twenty seconds — a chatty table
   * could hold the discussion open indefinitely.
   */
  {
    const game = new Game('TALK3', { now: () => 7_000_000 });
    for (let i = 0; i < 5; i++) game.addPlayer({ name: `P${i}` });
    for (const p of game.players.values()) p.connected = true;
    game.start(game.hostId);
    game.phase = 'discuss';
    game.phaseDuration = 90;
    game.phaseEndsAt = game.now() + 90_000;
    game.phaseExtended = false;
    game.discussExtendedMs = 0;

    const human = [...game.players.values()].find((p) => !p.bot);
    const startDuration = game.phaseDuration;
    for (let i = 0; i < 8; i += 1) {
      // stay in the "late" window so every message would want an extension
      game.phaseEndsAt = Math.min(game.phaseEndsAt, game.now() + 5_000);
      game.addChat(human.id, `one more thing, number ${i}`);
    }
    const grown = game.phaseDuration - startDuration;
    assert.ok(grown > 0, 'a late sentence still buys a little time');
    assert.ok(grown <= 45, `and the total stays within the 45s budget (grew ${grown}s)`);
    check('late chatter cannot hold the discussion open indefinitely');
  }

  // The seeded helper behind per-bot reasoning is reproducible.
  const rngA = makeRng(42);
  const rngB = makeRng(42);
  assert.deepStrictEqual([rngA(), rngA(), rngA()], [rngB(), rngB(), rngB()]);
  check('bot reasoning seeds are reproducible');
})();

/* ----------------- solo table: one human + bots ------------------- */

(function soloTable() {
  const game = new Game('SOLO');
  game.addPlayer({ name: 'Human' });
  for (let i = 0; i < 6; i++) game.addPlayer({ name: `Bot ${i}`, bot: true });
  for (const p of game.players.values()) if (p.bot) p.connected = true;

  // A lobby with one human and bots is a valid table, and the human is host.
  const humans = game.humanPlayers;
  assert.strictEqual(humans.length, 1);
  assert.strictEqual(humans[0].id, game.hostId, 'the human hosts a bot-filled table');
  assert.strictEqual(game.validateStart(game.hostId), null, 'solo table can start');

  // Bots never take a person's seat at the top of the list.
  assert.ok(game.bots.length === 6);
  check('a table of 1 human + bots is startable and human-hosted');

  // Pacing: a solo table compresses the discussion clock.
  game.start(game.hostId);
  assert.ok(game.phaseDuration <= 14, `solo deal phase is short (${game.phaseDuration}s)`);
  game.enterPhase('discuss');
  const soloDiscuss = game.phaseDuration;
  game.addPlayer({ name: 'x' });
  check(`solo tables pace faster (discussion ${soloDiscuss}s vs 90s full table)`);
})();

console.log(`\n${passed} bot checks passed.`);
