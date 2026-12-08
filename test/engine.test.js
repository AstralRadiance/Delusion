'use strict';

/* End-to-end check of the Delusion engine + socket layer.
 * Run: npm test
 */

const { spawn } = require('child_process');
const { io } = require('socket.io-client');
const assert = require('assert');

// Pick a free port at runtime instead of hard-coding one: two test runs on the
// same machine (or a leftover server) must not fight over a single port.
const net = require('net');
const reservePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
let PORT = 0;
let URL = '';
const SPEED = 20; // phases run ~20x faster within the server process

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect() {
  return new Promise((resolve, reject) => {
    const socket = io(URL, { transports: ['websocket'], forceNew: true });
    socket.views = [];
    socket.on('state', (v) => socket.views.push(v));
    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

function emit(socket, event, payload = {}) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

async function waitFor(socket, predicate, timeout = 8000) {
  const start = Date.now();
  for (;;) {
    const hit = socket.views.filter(predicate).pop();
    if (hit) return hit;
    if (Date.now() - start > timeout) throw new Error('timed out waiting for state');
    await sleep(40);
  }
}

const latest = (socket) => socket.views[socket.views.length - 1];

(async () => {
  PORT = await reservePort();
  URL = `http://127.0.0.1:${PORT}`;
  const server = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DELUSION_SPEED: String(SPEED) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => (serverLog += d));
  server.stderr.on('data', (d) => (serverLog += d));

  try {
    // wait for boot
    for (let i = 0; i < 100; i++) {
      try {
        const res = await fetch(`${URL}/api/health`);
        if (res.ok) break;
      } catch {
        /* retry */
      }
      await sleep(100);
    }

    const stats = await (await fetch(`${URL}/api/stats`)).json();
    assert.strictEqual(stats.games, 0);
    console.log('✓ server boots, stats endpoint responds');

    const host = await connect();
    const created = await emit(host, 'lobby:create', { name: 'Morgan' });
    assert.ok(created.ok, 'created lobby');
    const code = created.session.code;
    assert.match(code, /^[A-Z0-9]{4}$/);
    console.log(`✓ created lobby ${code}`);

    // duplicate names rejected
    const dup = await emit(host, 'lobby:join', { code, name: 'Morgan' });
    assert.strictEqual(dup.ok, false);
    console.log('✓ duplicate name rejected');

    // not enough players to start
    const early = await emit(host, 'lobby:start');
    assert.match(early.error, /at least 5/);
    console.log('✓ start blocked below minimum players');

    const guests = [];
    const names = ['Ada', 'Boris', 'Cleo', 'Dmitri'];
    for (const name of names) {
      const s = await connect();
      const joined = await emit(s, 'lobby:join', { code, name });
      assert.ok(joined.ok, `${name} joined: ${joined.error || ''}`);
      s.playerId = joined.session.playerId;
      guests.push(s);
    }
    const everyone = [host, ...guests];
    host.playerId = created.session.playerId;

    const lobbyView = await waitFor(host, (v) => v.players.length === 5);
    assert.strictEqual(lobbyView.players.length, 5);
    // Five-player tables are dealt 1 wolf / 1 seer / 3 villagers: a doctor at
    // this size makes the seer unkillable and tilts the game.
    assert.strictEqual(lobbyView.rolePlan.werewolf, 1);
    assert.strictEqual(lobbyView.rolePlan.doctor, 0);
    assert.strictEqual(lobbyView.rolePlan.seer, 1);
    assert.strictEqual(lobbyView.rolePlan.villager, 3);
    console.log('✓ 5 players in lobby, auto role plan = 1 wolf / 1 seer / 3 villagers');

    // The deal has to keep pace with the table, or mid-size games become a
    // foregone conclusion: two wolves from six players, three from nine.
    const { suggestedRoles } = require('../server/game');
    assert.deepStrictEqual(
      [suggestedRoles(6).werewolf, suggestedRoles(8).werewolf, suggestedRoles(9).werewolf, suggestedRoles(11).werewolf],
      [2, 2, 3, 4],
      'wolf count scales with the table'
    );
    console.log('✓ the deal scales with the table (2 ⌁ 6–8, 3 ⌁ 9–10, 4 ⌁ 11+)');

    // host-only settings
    const guestTry = await emit(guests[0], 'lobby:settings', { werewolf: 2 });
    assert.strictEqual(guestTry.ok, false);
    console.log('✓ only the host can change settings');

    // chat
    await emit(guests[0], 'chat:send', { text: 'hello village' });
    const chatView = await waitFor(host, (v) => v.chat.length > 0);
    assert.strictEqual(chatView.chat[0].text, 'hello village');
    console.log('✓ lobby chat broadcasts');

    // start
    const started = await emit(host, 'lobby:start');
    assert.ok(started.ok, started.error);
    const reveal = await waitFor(host, (v) => v.phase === 'reveal');
    assert.ok(reveal.you.role, 'host knows own role');
    console.log(`✓ game started; host is ${reveal.you.role}`);

    // roles are secret before death
    for (const s of everyone) {
      const view = await waitFor(s, (v) => v.phase === 'reveal');
      assert.ok(view.you.role, 'everyone sees own role');
      const others = view.players.filter((p) => !p.isYou);
      const leaks = others.filter((p) => p.role);
      if (view.you.role !== 'werewolf') {
        assert.strictEqual(leaks.length, 0, 'no role leaks to villagers');
      } else {
        const wolves = leaks.filter((p) => p.role === 'werewolf');
        assert.ok(wolves.every((p) => p.role === 'werewolf'));
      }
    }
    console.log('✓ role privacy holds (only wolves see wolves)');

    // game must progress on its own clock through reveal -> night
    const night = await waitFor(host, (v) => v.phase === 'night', 12000);
    assert.strictEqual(night.phase, 'night');
    console.log('✓ phase clock advances reveal → night');

    // villagers get no action
    // At five players the table is 1 wolf, 1 seer, 3 villagers (no doctor).
    const villager = everyone.find((s) => latest(s).you.role === 'villager');
    const villagerTry = await emit(villager, 'game:nightAction', {
      targetId: latest(villager).players.find((p) => !p.isYou).id,
    });
    assert.strictEqual(villagerTry.ok, false);
    console.log('✓ villagers cannot act at night');

    // wolves + seer + doctor act
    const wolf = everyone.find((s) => latest(s).you.role === 'werewolf');
    const seer = everyone.find((s) => latest(s).you.role === 'seer');
    const doctor = everyone.find((s) => latest(s).you.role === 'doctor');

    const wolfView = latest(wolf);
    const victim = wolfView.players.find((p) => !p.isYou && p.alive);
    await emit(wolf, 'game:nightAction', { targetId: victim.id });

    if (doctor) {
      const doctorView = latest(doctor);
      // Protect someone other than the wolves' victim so the kill is observable.
      const patient = doctorView.players.find((p) => p.alive && p.id !== victim.id);
      await emit(doctor, 'game:nightAction', { targetId: patient.id });
    }

    const seerView = latest(seer);
    const suspect = seerView.players.find((p) => !p.isYou && p.alive);
    await emit(seer, 'game:nightAction', { targetId: suspect.id });

    const seerAfter = await waitFor(seer, (v) => v.you.knowledge.length > 0);
    assert.strictEqual(seerAfter.you.knowledge[0].targetId, suspect.id);
    assert.strictEqual(typeof seerAfter.you.knowledge[0].isWolf, 'boolean');
    console.log('✓ night actions accepted; seer gains knowledge');

    // dawn resolves
    const dawn = await waitFor(host, (v) => v.phase === 'dawn', 12000);
    const dead = dawn.players.filter((p) => !p.alive);
    assert.strictEqual(dead.length, 1, 'exactly one death (the doctor did not save the victim)');
    assert.strictEqual(dead[0].id, victim.id, 'the wolves got their target');
    assert.ok(dead[0].role, 'dead role revealed');
    console.log(`✓ dawn resolved: ${dead[0].name} died as ${dead[0].role}`);

    // dawn -> discuss
    const discuss = await waitFor(host, (v) => v.phase === 'discuss', 12000);
    assert.ok(discuss);
    console.log('✓ dawn → discussion');

    // dead players cannot speak
    const deadSocket = everyone.find((s) => latest(s).you.id === dead[0].id);
    const deadChat = await emit(deadSocket, 'chat:send', { text: 'i am dead but talking' });
    assert.strictEqual(deadChat.ok, false);
    console.log('✓ the dead cannot speak');

    // skip to vote
    const skipped = await emit(host, 'game:skip');
    assert.ok(skipped.ok, skipped.error);
    await waitFor(host, (v) => v.phase === 'vote', 6000);
    console.log('✓ host can skip discussion into the vote');

    // living players vote for a wolf
    const voteView = await waitFor(host, (v) => v.phase === 'vote');
    const wolfId = latest(wolf).you.id;
    const living = everyone.filter((s) => latest(s).you.alive);
    assert.strictEqual(living.length, 4);
    for (const s of living) {
      const self = latest(s).you.id;
      const target = self === wolfId ? latest(s).players.find((p) => p.alive && !p.isYou).id : wolfId;
      const res = await emit(s, 'game:vote', { targetId: target });
      assert.ok(res.ok, res.error);
    }

    const verdict = await waitFor(host, (v) => v.phase === 'verdict' || v.phase === 'over', 8000);
    assert.ok(verdict.lastVerdict, 'verdict recorded');
    assert.ok(verdict.lastVerdict.ballots.length > 0);
    assert.strictEqual(verdict.lastVerdict.eliminated.role, 'werewolf');
    console.log('✓ vote banished the wolf and revealed the role');

    if (verdict.phase === 'verdict') {
      const over = await waitFor(host, (v) => v.phase === 'over', 10000);
      assert.strictEqual(over.winner, 'village');
    } else {
      assert.strictEqual(verdict.winner, 'village');
    }
    console.log('✓ village win condition fires');

    // rematch returns to lobby
    await sleep(200);
    const rematch = await emit(host, 'lobby:rematch');
    assert.ok(rematch.ok, rematch.error);
    const backToLobby = await waitFor(host, (v) => v.phase === 'lobby', 5000);
    assert.ok(backToLobby.players.every((p) => p.role === null));
    console.log('✓ rematch resets to the lobby');

    // reconnect with token keeps the seat
    const token = created.session.token;
    host.disconnect();
    await sleep(300);
    const resumed = await connect();
    const resumedRes = await emit(resumed, 'lobby:resume', { code, token });
    assert.ok(resumedRes.ok, resumedRes.error);
    const resumedView = await waitFor(resumed, (v) => v.players.some((p) => p.isYou));
    assert.ok(resumedView.you.id, 'seat restored');
    console.log('✓ reconnect by token restores the seat');

    for (const s of [...guests, resumed]) s.disconnect();
    await sleep(500);
    const finalStats = await (await fetch(`${URL}/api/stats`)).json();
    assert.strictEqual(finalStats.games, 0, 'empty lobby is reaped');
    console.log('✓ empty lobby cleanup');

    console.log('\nAll checks passed.');
  } catch (error) {
    console.error('\n✗ FAILED:', error.message);
    console.error('\n--- server log ---\n' + serverLog.slice(-3000));
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await sleep(150);
    process.exit(process.exitCode || 0);
  }
})();
