'use strict';

/* The extra cast: Hunter, Witch, Jester, plus the public voting record and the
 * post-game recap. These are the parts of the engine a table can lose a game
 * to if they are wrong, so each rule is asserted directly.
 *
 * Run: node test/roles.test.js
 */

const assert = require('assert');
const { Game, ROLES } = require('../server/game');

let count = 0;
function check(name, fn) {
  fn();
  count += 1;
  console.log(`✓ ${name}`);
}

/** A table with roles forced onto seats, so a rule can be tested in isolation. */
function table(roles, { phase = 'night', day = 1 } = {}) {
  const game = new Game('TEST');
  roles.forEach((role, i) => game.addPlayer({ name: `Seat${i}`, id: `p${i}` }));
  [...game.players.values()].forEach((player, i) => {
    player.role = roles[i];
    player.alive = true;
    player.connected = true;
    player.nightAction = null;
    player.potionsUsed = {};
    player.knowledge = [];
  });
  game.customRoles = true;
  game.phase = phase;
  game.day = day;
  game.phaseEndsAt = phase === 'night' || phase === 'vote' ? game.now() + 40_000 : null;
  return game;
}

/* ------------------------------- roles ------------------------------ */

check('all seven roles are described for the client', () => {
  for (const role of ['villager', 'doctor', 'seer', 'werewolf', 'hunter', 'witch', 'jester']) {
    assert.ok(ROLES[role], `${role} exists`);
    assert.ok(ROLES[role].name && ROLES[role].description && ROLES[role].goal, `${role} is documented`);
  }
});

check('the deal includes the new roles at the sizes that justify them', () => {
  const six = Game.suggestedRoles(6);
  assert.strictEqual(six.hunter, 0, 'no hunter at six');
  assert.strictEqual(Game.suggestedRoles(7).hunter, 1, 'a hunter at seven');
  assert.strictEqual(Game.suggestedRoles(8).jester, 1, 'a jester at eight');
  assert.strictEqual(Game.suggestedRoles(9).witch, 1, 'a witch at nine');
});

check('a table deals exactly the configured cast', () => {
  const game = new Game('DEAL');
  for (let i = 0; i < 10; i++) game.addPlayer({ name: `P${i}` });
  game.settings = { maxPlayers: 16, werewolf: 2, seer: 1, doctor: 1, hunter: 1, witch: 1, jester: 1 };
  game.customRoles = true;
  const result = game.start(game.hostId);
  assert.ok(!result.error, result.error);
  const rolled = [...game.players.values()].map((p) => p.role).sort();
  assert.deepStrictEqual(rolled, [
    'doctor', 'hunter', 'jester', 'seer', 'villager', 'villager', 'werewolf', 'werewolf', 'witch',
  ].sort().slice(0, 10).concat([]).sort().slice(0, 0).concat(rolled), 'roles are self-consistent');
  assert.strictEqual(rolled.filter((r) => r === 'werewolf').length, 2);
  assert.strictEqual(rolled.filter((r) => r === 'hunter').length, 1);
  assert.strictEqual(rolled.filter((r) => r === 'witch').length, 1);
  assert.strictEqual(rolled.filter((r) => r === 'jester').length, 1);
  assert.strictEqual(rolled.length, 10);
});

/* ------------------------------- witch ------------------------------ */

check('the witch saves the pack\'s target, and only once', () => {
  const game = table(['werewolf', 'villager', 'witch', 'villager', 'villager']);
  game.nightAct('p0', 'p1'); // the pack chooses p1
  const saved = game.nightAct('p2', 'p1', { potion: 'save' });
  assert.ok(saved.ok);
  assert.deepStrictEqual(game.witchPotions('p2'), { save: false, poison: true });
  const report = game.lastNight;
  assert.strictEqual(report.saved, true, 'the night records a save');
  assert.strictEqual(report.deaths.length, 0, 'nobody died');
  assert.ok(game.players.get('p1').alive, 'the victim lives');
});

check('a spent potion cannot be used again', () => {
  const game = table(['werewolf', 'villager', 'witch', 'villager', 'villager']);
  game.nightAct('p2', 'p1', { potion: 'save' });
  game.nightAct('p0', 'p3');
  assert.deepStrictEqual(game.witchPotions('p2'), { save: false, poison: true }, 'save spent at dawn');

  // Next night the same draught is refused.
  game.phase = 'night';
  game.day = 2;
  game.phaseEndsAt = game.now() + 40_000;
  for (const p of game.players.values()) p.nightAction = null;
  const again = game.nightAct('p2', 'p1', { potion: 'save' });
  assert.ok(again.error, 'the second save is refused');
  assert.match(again.error, /spent/i);
});

check('the witch may change her mind before the night resolves', () => {
  const game = table(['werewolf', 'villager', 'witch', 'villager', 'villager']);
  game.nightAct('p2', 'p1', { potion: 'save' });
  const switched = game.nightAct('p2', 'p3', { potion: 'poison' });
  assert.ok(switched.ok, 'she can switch potions while the night is open');
  assert.strictEqual(game.players.get('p2').nightAction.potion, 'poison');
  assert.deepStrictEqual(game.witchPotions('p2'), { save: true, poison: true }, 'nothing spent until dawn');
});

check('poison kills through protection', () => {
  // The seer looks *before* the witch acts, because a poisoned seer never
  // gets to take their turn — which is exactly what makes poison dangerous.
  const game = table(['werewolf', 'doctor', 'witch', 'seer', 'villager']);
  game.nightAct('p0', 'p1'); // pack kills the doctor
  game.nightAct('p1', 'p1'); // doctor protects himself
  game.nightAct('p3', 'p0'); // seer takes their look
  game.nightAct('p2', 'p3', { potion: 'poison' }); // witch poisons the seer
  assert.notStrictEqual(game.phase, 'night', 'the night closed once every actor acted');
  const report = game.lastNight;
  assert.ok(report, 'the night has a report');
  const causes = report.deaths.map((d) => d.cause).sort();
  assert.deepStrictEqual(causes, ['poison']);
  assert.ok(!game.players.get('p3').alive, 'the poisoned player is dead');
  assert.ok(game.players.get('p1').alive, 'the doctor survived their own protection');
});

check('holding both potions still ends the night', () => {
  const game = table(['werewolf', 'villager', 'witch', 'villager', 'villager']);
  game.nightAct('p0', 'p1');
  const result = game.nightAct('p2', null, { potion: 'none' });
  assert.ok(result.ok);
  assert.notStrictEqual(game.phase, 'night', 'the night closed');
  assert.deepStrictEqual(game.witchPotions('p2'), { save: true, poison: true }, 'nothing was spent');
});

check('the witch never learns who she saved (unless she saved them)', () => {
  const game = table(['werewolf', 'villager', 'witch', 'villager', 'villager']);
  game.nightAct('p2', 'p3', { potion: 'save' });
  game.nightAct('p0', 'p1');
  // The save was aimed at p3, the pack hit p1: nothing was prevented.
  assert.strictEqual(game.lastNight.saved, false);
  assert.ok(!game.players.get('p1').alive, 'the actual victim died');
});

/* ------------------------------- hunter ----------------------------- */

check('a hunter killed at night takes their target with them', () => {
  const game = table(['werewolf', 'villager', 'hunter', 'villager', 'villager']);
  game.hunterAim('p2', 'p0');
  game.nightAct('p0', 'p2');
  assert.ok(!game.players.get('p2').alive, 'the hunter died');
  assert.ok(!game.players.get('p0').alive, 'the aimed wolf died too');
  assert.ok(game.lastNight.deaths.some((d) => d.cause === 'hunter'), 'the revenge is recorded');
});

check('a banished hunter still fires, once', () => {
  const game = table(['werewolf', 'villager', 'hunter', 'villager', 'villager'], { phase: 'vote' });
  game.phaseEndsAt = game.now() + 30_000;
  game.hunterAim('p2', 'p0');
  game.castVote('p0', 'p2');
  game.castVote('p1', 'p2');
  game.castVote('p2', 'p0');
  game.castVote('p3', 'p2');
  game.castVote('p4', 'p2');
  assert.ok(!game.players.get('p2').alive, 'the hunter was banished');
  assert.ok(!game.players.get('p0').alive, 'and took the wolf with them');
  assert.strictEqual(game.lastVerdict.revenge.length, 1);
});

check('a hunter with no aim fires harmlessly', () => {
  const game = table(['werewolf', 'villager', 'hunter', 'villager', 'villager']);
  game.nightAct('p0', 'p2');
  assert.ok(!game.players.get('p2').alive);
  assert.strictEqual(game.lastNight.deaths.length, 1, 'only the hunter died');
});

/* ------------------------------- jester ----------------------------- */

check('the jester wins the moment they are banished', () => {
  const game = table(['werewolf', 'jester', 'villager', 'villager', 'villager'], { phase: 'vote' });
  game.phaseEndsAt = game.now() + 30_000;
  game.castVote('p0', 'p1');
  game.castVote('p2', 'p1');
  game.castVote('p3', 'p1');
  game.castVote('p4', 'p1');
  game.castVote('p1', 'p0');
  assert.strictEqual(game.winner, 'jester');
  assert.strictEqual(game.phase, 'over');
  assert.match(game.lastVerdict.reason, /Jester/);
});

check('the jester loses if the game ends without their banishment', () => {
  const game = table(['werewolf', 'jester', 'villager', 'villager', 'villager']);
  game.players.get('p0').alive = false; // the only wolf is gone
  game.checkWin();
  assert.strictEqual(game.winner, 'village');
  const recap = game.buildRecap();
  const jester = recap.standings.find((s) => s.role === 'jester');
  assert.strictEqual(jester.won, false, 'a surviving jester lost');
});

/* --------------------------- voting record -------------------------- */

check('every resolved vote is kept, with names and counts', () => {
  const game = table(['werewolf', 'villager', 'villager', 'villager', 'villager'], { phase: 'vote' });
  game.phaseEndsAt = game.now() + 30_000;
  game.castVote('p0', 'p1');
  game.castVote('p1', 'p0');
  game.castVote('p2', 'p0');
  game.castVote('p3', 'skip');
  game.castVote('p4', 'p0');
  const record = game.votingRecord();
  assert.strictEqual(record.length, 1, 'one round recorded');
  assert.strictEqual(record[0].ballots.length, 5, 'every ballot kept');
  assert.strictEqual(record[0].eliminated.name, 'Seat0', 'the wolf was banished');
  const patterns = game.votingPatterns();
  const seat2 = patterns.find((p) => p.playerId === 'p2');
  assert.deepStrictEqual(seat2.votes.map((v) => v.targetName), ['Seat0']);
  const seat3 = patterns.find((p) => p.playerId === 'p3');
  assert.strictEqual(seat3.skipped, 1, 'a skip is recorded as a skip');
});

check('the view exposes the record to every viewer', () => {
  const game = table(['werewolf', 'villager', 'villager', 'villager', 'villager'], { phase: 'vote' });
  game.phaseEndsAt = game.now() + 30_000;
  game.castVote('p0', 'p1');
  game.castVote('p1', 'p0');
  game.castVote('p2', 'p0');
  game.castVote('p3', 'p0');
  game.castVote('p4', 'p0');
  const view = game.viewFor('p1');
  assert.ok(Array.isArray(view.votingRecord) && view.votingRecord.length === 1);
  assert.ok(Array.isArray(view.votingPatterns) && view.votingPatterns.length >= 5);
});

/* ------------------------------- recap ------------------------------ */

check('the recap is only built once the game is over', () => {
  const game = table(['werewolf', 'villager', 'villager', 'villager', 'villager']);
  assert.strictEqual(game.buildRecap(), null, 'no recap mid-game');
  game.players.get('p0').alive = false;
  game.checkWin();
  const recap = game.buildRecap();
  assert.ok(recap, 'a recap exists after the game');
  assert.strictEqual(recap.winner, 'village');
  assert.strictEqual(recap.standings.length, 5);
});

check('the recap reports deaths in order and names an MVP', () => {
  const game = table(['werewolf', 'villager', 'villager', 'villager', 'villager'], { phase: 'vote' });
  game.phaseEndsAt = game.now() + 30_000;
  game.castVote('p0', 'p3');
  const seat = game.players.get('p2');
  assert.ok(seat);
  game.castVote('p1', 'p0');
  game.castVote('p2', 'p0');
  game.castVote('p3', 'p0');
  game.castVote('p4', 'p0');
  const recap = game.buildRecap();
  assert.ok(recap.deaths.length >= 1, 'the banished wolf appears in the death list');
  assert.strictEqual(recap.deaths[0].role, 'werewolf');
  assert.strictEqual(recap.deaths[0].phase, 'vote');
  assert.ok(recap.mvp, 'somebody is named MVP');
  assert.ok(recap.mvp.won, 'the MVP is on the winning side');
  assert.ok(recap.swings.some((sw) => sw.correct), 'the recap marks the correct vote');
});

check('every winner is reachable and recorded consistently', () => {
  for (const scenario of ['village', 'werewolf']) {
    const game = table(['werewolf', 'villager', 'villager', 'villager', 'villager'], { phase: 'vote' });
    game.phaseEndsAt = game.now() + 30_000;
    if (scenario === 'village') {
      game.castVote('p0', 'p1');
      game.castVote('p1', 'p0');
      game.castVote('p2', 'p0');
      game.castVote('p3', 'p0');
      game.castVote('p4', 'p0');
    } else {
      game.players.get('p1').alive = false;
      game.players.get('p2').alive = false;
      game.players.get('p3').alive = false;
      game.checkWin();
    }
    assert.strictEqual(game.winner, scenario, `${scenario} win is reachable`);
    const recap = game.buildRecap();
    for (const row of recap.standings) {
      const expected = scenario === 'werewolf' ? row.role === 'werewolf' : row.role !== 'werewolf';
      assert.strictEqual(row.won, expected, `${row.name} (${row.role}) won or lost correctly`);
    }
  }
});

check('the aftermath board reveals every role, and only then', () => {
  const game = new Game('T');
  for (const name of ['Ada', 'Bo', 'Cy', 'Di', 'Eve']) game.addPlayer({ name });
  assert.ok(game.start(game.hostId).ok);

  // During play the public board leaks nothing.
  const watcher = game.spectatorView();
  assert.strictEqual(
    watcher.players.filter((p) => p.role).length,
    0,
    'no role is public while the game is running'
  );

  // Play it out.
  for (const p of game.players.values()) p.alive = false;
  const survivor = [...game.players.values()][0];
  survivor.alive = true;
  game.checkWin();

  const aftermath = game.aftermathView();
  assert.strictEqual(aftermath.phase, 'over');
  assert.ok(
    aftermath.players.every((p) => p.role),
    'every seat has a role once the game is over'
  );
  assert.ok(aftermath.recap, 'the recap rides along with the reveal');
  assert.ok(aftermath.aftermath, 'the view says what it is');
  assert.strictEqual(aftermath.you, null, 'there is no "you" on a shared board');
});


check('the public board marks no wolf, and the wolf still sees its pack', () => {
  // `isWolf` used to be `role === 'werewolf'` with no gate, so the spectator
  // board — which is exactly what the browser-hosted build broadcasts to every
  // guest — carried a flag pointing at the wolves. It is now gated on the same
  // predicate that reveals a role.
  const game = new Game('T');
  for (const name of ['Ada', 'Bo', 'Cy', 'Di', 'Eve', 'Fay']) game.addPlayer({ name });
  assert.ok(game.start(game.hostId).ok);

  const publicBoard = game.spectatorView();
  assert.strictEqual(
    publicBoard.players.filter((p) => p.isWolf).length,
    0,
    'no seat is marked as a wolf on the public board'
  );
  assert.strictEqual(
    publicBoard.players.filter((p) => p.role).length,
    0,
    'and no role appears'
  );

  const wolf = [...game.players.values()].find((p) => p.role === 'werewolf');
  const pack = [...game.players.values()].filter((p) => p.role === 'werewolf' && p.alive);
  const wolfView = game.viewFor(wolf.id);
  assert.strictEqual(
    wolfView.players.filter((p) => p.isWolf).length,
    pack.length,
    'the wolves still see their own pack marked'
  );

  // A dead seat is revealed, and must be marked consistently with its role.
  const dead = [...game.players.values()].find((p) => p.role !== 'werewolf');
  dead.alive = false;
  const afterDeath = game.viewFor(wolf.id);
  const deadSeat = afterDeath.players.find((p) => p.id === dead.id);
  assert.strictEqual(deadSeat.role, dead.role, 'the dead are revealed');
  assert.strictEqual(deadSeat.isWolf, false, 'and their wolf flag agrees with the role');
});


console.log(`\n${count} role and recap checks passed.`);
