'use strict';

/* Multi-user lobby checks against a real server: five humans in one
 * four-letter lobby, the browser listing it, a stranger spectating, and a
 * dropped player reclaiming their seat with their token.
 *
 * Run: node test/lobby.test.js
 */

const { spawn } = require('child_process');
const net = require('net');
const { io } = require('socket.io-client');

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
const mk = () => io(URL, { transports: ['websocket'] });
const emit = (s, e, p = {}) => new Promise((r) => s.timeout(4000).emit(e, p, (err, res) => r(err ? { err: String(err) } : res)));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0;
let server = null;
const failures = [];
const ok = (cond, msg) => {
  if (cond) {
    pass += 1;
    console.log('✓ ' + msg);
  } else {
    failures.push(msg);
    console.log('✗ ' + msg);
  }
};

(async () => {
  PORT = await reservePort();
  URL = `http://127.0.0.1:${PORT}`;
  server = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server did not start')), 10000);
    server.stdout.on('data', (chunk) => {
      if (/listening/.test(String(chunk))) {
        clearTimeout(timer);
        resolve();
      }
    });
    server.on('exit', (code) => reject(new Error(`server exited ${code}`)));
  });

  const host = mk(); await new Promise(r => host.on('connect', r));
  const created = await emit(host, 'lobby:create', { name: 'Ada' });
  const code = created.session.code;
  ok(/^[A-Z]{4}$/.test(code), `code is four letters (${code})`);

  // five humans join one lobby
  const guests = [];
  for (let i = 0; i < 4; i++) {
    const g = mk(); await new Promise(r => g.on('connect', r));
    const res = await emit(g, 'lobby:join', { code, name: 'P' + (i + 1) });
    ok(res.ok, `guest ${i + 1} joined ${code}`);
    guests.push({ sock: g, token: res.session.token });
  }

  // the browser lists it
  const list = await (await fetch(`${URL}/api/lobbies`)).json();
  const row = list.lobbies.find(l => l.code === code);
  ok(!!row, 'lobby browser lists the table');
  ok(row && row.players === 5 && row.humans === 5, `browser shows 5/5 humans (${row && row.players})`);
  ok(row && row.host === 'Ada', 'browser names the host');
  ok(row && !('roles' in row) && JSON.stringify(row).indexOf('werewolf') === -1, 'browser leaks no roles');

  // six letters is rejected, lowercase works
  const bad = mk(); await new Promise(r => bad.on('connect', r));
  const six = await emit(bad, 'lobby:join', { code: 'ABCDEF', name: 'TooLong' });
  const lower = await emit(bad, 'lobby:join', { code: code.toLowerCase(), name: 'Lower' });
  ok(lower.ok, 'lowercase code joins the same lobby');
  ok(six.ok === false || six.error, `overlong code is refused (${six.error || 'joined first 4'})`);
  bad.close();

  // start, then a stranger watches
  const started = await emit(host, 'lobby:start');
  ok(started.ok, 'host starts the game with five humans');
  await wait(400);

  const watcher = mk();
  const watches = [];
  watcher.on('state', s => watches.push(s));
  await new Promise(r => watcher.on('connect', r));
  const spec = await emit(watcher, 'lobby:spectate', { code });
  ok(spec.ok, 'spectator can watch a running game');
  await wait(500);
  const view = watches[watches.length - 1];
  ok(!!view, 'spectator receives state');
  ok(view && view.spectator === true, 'spectator flag is set');
  ok(view && view.players.every(p => !p.role || !p.alive || view.phase === 'over'), 'spectator sees no living role');
  ok(view && !view.wolves.length, 'spectator sees no wolf pack');
  ok(view && view.you && view.you.canSpeak === false, 'spectator cannot speak');

  const chat = await emit(watcher, 'chat:send', { text: 'hello' });
  ok(chat.error || !chat.ok, 'spectator cannot chat');

  // spectate a lobby is refused
  const lobbyOnly = mk(); await new Promise(r => lobbyOnly.on('connect', r));
  const c2 = await emit(lobbyOnly, 'lobby:create', { name: 'Solo Host' });
  const badSpec = await emit(watcher, 'lobby:spectate', { code: c2.session.code });
  ok(!!badSpec.error, 'cannot spectate a lobby that has not started');
  await emit(lobbyOnly, 'lobby:leave');
  lobbyOnly.close();

  // reconnect: drop a guest hard, rejoin with the token
  const lost = guests[0];
  lost.sock.close();
  await wait(600);
  const back = mk();
  let sawState = null;
  back.on('state', (s) => { if (!sawState) sawState = s; });
  await new Promise(r => back.on('connect', r));
  const resumed = await emit(back, 'lobby:resume', { code, token: lost.token });
  ok(resumed.ok && resumed.session.name === 'P1', 'disconnected player resumes their seat with the token');
  await wait(900);
  ok(!!sawState, 'resumed player receives the live board again');
  ok(sawState && sawState.players.length >= 5, `the table still has all five seats after a drop (${sawState && sawState.players.length})`);
  const seat = sawState && sawState.players.find(p => p.name === 'P1');
  ok(seat && seat.connected, 'the dropped seat is marked connected again');
  ok(seat && seat.isYou, 'the resumed player owns their old seat');

  watcher.close(); host.close(); back.close(); guests.slice(1).forEach(g => g.sock.close());
  console.log(`\n${pass} lobby checks passed.`);
  if (failures.length) {
    console.error(`${failures.length} failed:\n  ` + failures.join('\n  '));
    process.exitCode = 1;
  }
  if (server) server.kill('SIGTERM');
  if (failures.length) {
    console.error(`\n✗ ${failures.length} lobby check(s) failed.`);
    setTimeout(() => process.exit(1), 200);
  }
})().catch((err) => {
  console.error('\n✗ FAILED:', err.message);
  if (server) server.kill('SIGTERM');
  process.exit(1);
});
