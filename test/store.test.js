'use strict';

/**
 * Persistence checks for server/store.js.
 *
 * The sandbox cannot reach *.supabase.co, so the network is replaced with a
 * small in-memory stand-in that speaks the parts of the PostgREST protocol we
 * use (insert upsert, delete by code, select). That exercises our own code —
 * serialisation, coalescing, retry-on-failure, hydrate — rather than Supabase.
 */

const assert = require('assert');
const { Game } = require('../server/game');
const {
  createStore,
  hydrateGame,
  serializeGame,
  MemoryStore,
  SupabaseStore,
} = require('../server/store');

const checks = [];
function check(name, fn) {
  checks.push(async () => {
    await fn();
    console.log(`✓ ${name}`);
  });
}

/* --------------------------- fake PostgREST -------------------------- */

function fakeSupabase() {
  const tables = { delusion_games: new Map(), delusion_server_state: new Map() };
  const calls = [];
  let failNext = 0;
  const realNow = Date.now();

  const fetchImpl = async (url, options = {}) => {
    const method = (options.method || 'GET').toUpperCase();
    const path = url.replace('https://fake.supabase.co/rest/v1/', '');
    const [table, query] = path.split('?');
    calls.push({ method, table, query, body: options.body ? JSON.parse(options.body) : null });

    if (failNext > 0) {
      failNext -= 1;
      return { ok: false, status: 500, text: async () => 'boom' };
    }
    if (!options.headers?.apikey) {
      return { ok: false, status: 401, text: async () => 'no key' };
    }
    const params = new URLSearchParams(query || '');
    const code = (params.get('code') || '').replace(/^eq\./, '');
    const store = tables[table] || (tables[table] = new Map());

    if (method === 'GET') {
      const rows = [...store.values()].filter((row) => {
        if (table !== 'delusion_games') return true;
        // expires_at=gt.now() — our fake clock is fixed at realNow.
        return new Date(row.expires_at || realNow + 3_600_000).getTime() > realNow;
      });
      return { ok: true, status: 200, text: async () => JSON.stringify(rows) };
    }
    if (method === 'POST') {
      const rows = Array.isArray(options.body ? JSON.parse(options.body) : []) ? JSON.parse(options.body) : [];
      for (const row of rows) {
        store.set(row.code || row.id, {
          ...row,
          expires_at: new Date(realNow + 2 * 3600_000).toISOString(),
        });
      }
      return { ok: true, status: 201, text: async () => '' };
    }
    if (method === 'DELETE') {
      store.delete(code);
      return { ok: true, status: 204, text: async () => '' };
    }
    return { ok: false, status: 405, text: async () => 'nope' };
  };

  return { tables, calls, fetchImpl, failNext: (n) => { failNext = n; } };
}

function buildStore(fake, overrides = {}) {
  return new SupabaseStore({
    url: 'https://fake.supabase.co',
    key: 'service-role-key',
    log: () => {},
    fetchImpl: fake.fetchImpl,
    ...overrides,
  });
}

function seatedGame(code = 'PTCH') {
  const game = new Game(code);
  const names = ['Ada', 'Bo', 'Cy', 'Di', 'Eve'];
  const seats = names.map((name) => game.addPlayer({ name }).player);
  seats.forEach((p, i) => game.attach(p.id, `sock-${i}`));
  const started = game.start(seats[0].id);
  assert.ok(!started.error, `the table should start: ${started.error}`);
  return { game, a: seats[0], b: seats[1], seats };
}

/* ------------------------------- checks ------------------------------ */

check('a snapshot carries the whole table and nothing about sockets', () => {
  const { game, a } = seatedGame();
  const snap = serializeGame(game);
  assert.strictEqual(snap.code, 'PTCH');
  assert.strictEqual(snap.players.length, 5);
  assert.ok(snap.players.every((p) => typeof p.token === 'string' && p.token.length > 10));
  assert.ok(snap.players.some((p) => p.role), 'roles are preserved');
  assert.ok(!('socketId' in snap.players[0]), 'socket ids are not persisted');
  assert.ok(!('connected' in snap.players[0]), 'connection flags are not persisted');
  assert.strictEqual(snap.hostId, a.id);
});

check('hydrate rebuilds roles, phase and clock, with everyone disconnected', () => {
  const { game } = seatedGame();
  const before = [...game.players.values()].map((p) => `${p.name}:${p.role}`).sort();
  const revived = hydrateGame(serializeGame(game), { Game });

  assert.strictEqual(revived.code, game.code);
  assert.strictEqual(revived.phase, game.phase);
  assert.strictEqual(revived.day, game.day);
  assert.strictEqual(revived.phaseEndsAt, game.phaseEndsAt);
  const after = [...revived.players.values()].map((p) => `${p.name}:${p.role}`).sort();
  assert.deepStrictEqual(after, before, 'every seat keeps its role');
  assert.ok([...revived.players.values()].every((p) => p.connected === false));
  assert.ok([...revived.players.values()].every((p) => p.socketId === null));
});

check('a revived player can resume with the token they already hold', () => {
  const { game, a } = seatedGame();
  const revived = hydrateGame(serializeGame(game), { Game });
  const found = revived.findByToken(a.token);
  assert.ok(found, 'the stored token still resolves to the seat');
  assert.strictEqual(found.name, 'Ada');
  revived.attach(found.id, 'new-socket');
  assert.strictEqual(found.connected, true);
});

check('a secret role never appears in anyone else\'s view', () => {
  const { game, a, b } = seatedGame();
  const revived = hydrateGame(serializeGame(game), { Game });
  const wolf = [...revived.players.values()].find((p) => p.role === 'werewolf');
  const other = [...revived.players.values()].find((p) => p.id !== wolf.id && p.alive);
  const view = revived.viewFor(other.id);
  const seat = view.players.find((p) => p.id === wolf.id);
  assert.strictEqual(seat.role, null, 'a living wolf stays secret after a restore');
});

check('no credentials means no network calls at all', async () => {
  const store = createStore({});
  assert.ok(store instanceof MemoryStore);
  assert.strictEqual(store.enabled, false);
  const { game } = seatedGame();
  store.track(game);
  assert.strictEqual((await store.loadAll()).length, 0);
  await store.flush();
  assert.strictEqual(store.stats().saved, 0);
});

check('REQUIRE_PERSISTENCE=1 refuses to boot without credentials', () => {
  assert.throws(() => createStore({ REQUIRE_PERSISTENCE: '1' }), /SUPABASE_URL/);
});

check('saves are coalesced into one request per burst', async () => {
  const fake = fakeSupabase();
  const store = buildStore(fake);
  const { game } = seatedGame('BRST');

  for (let i = 0; i < 25; i += 1) store.track(game); // 25 broadcasts, one write
  await new Promise((r) => setTimeout(r, 600));
  await store.flush();

  const writes = fake.calls.filter((c) => c.method === 'POST' && c.table === 'delusion_games');
  assert.strictEqual(writes.length, 1, `one upsert, got ${writes.length}`);
  assert.strictEqual(writes[0].body.length, 1);
  assert.strictEqual(writes[0].body[0].code, 'BRST');
  assert.match(writes[0].query ?? '', /^$|select/);
});

check('a saved game comes back on boot', async () => {
  const fake = fakeSupabase();
  const store = buildStore(fake);
  const { game, a } = seatedGame('BKUP');
  store.track(game);
  await new Promise((r) => setTimeout(r, 600));
  await store.flush();

  // A brand new process, same database.
  const rebooted = buildStore(fake);
  const rows = await rebooted.loadAll();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].code, 'BKUP');

  const revived = hydrateGame(rows[0].snapshot, { Game });
  assert.strictEqual(revived.players.size, 5);
  assert.ok(revived.findByToken(a.token), 'the host can rejoin the restored table');
});

check('a dropped table is deleted, not left to expire', async () => {
  const fake = fakeSupabase();
  const store = buildStore(fake);
  const { game } = seatedGame('GONE');
  store.track(game);
  await new Promise((r) => setTimeout(r, 600));
  await store.flush();
  assert.ok(fake.tables.delusion_games.has('GONE'));

  store.forget('GONE');
  await new Promise((r) => setTimeout(r, 600));
  await store.flush();
  assert.ok(!fake.tables.delusion_games.has('GONE'), 'the row is gone');
});

check('a database outage does not crash the game server', async () => {
  const fake = fakeSupabase();
  const store = buildStore(fake);
  const { game } = seatedGame('FAIL');
  fake.failNext(2);
  store.track(game);
  await new Promise((r) => setTimeout(r, 600));
  await store.flush(); // must resolve, not throw
  assert.strictEqual(store.failures, 2);
  assert.match(store.lastError, /500/);

  // And it recovers on its own once the database is healthy again.
  store.track(game);
  await new Promise((r) => setTimeout(r, 600));
  await store.flush();
  assert.ok(fake.tables.delusion_games.has('FAIL'));
});

check('a malformed snapshot is rejected instead of half-loading', () => {
  assert.throws(() => hydrateGame({}, { Game }), /no code/);
  assert.throws(() => hydrateGame(null, { Game }), /no code/);
});

check('an expired game is not offered for restore', async () => {
  const fake = fakeSupabase();
  const store = buildStore(fake);
  const { game } = seatedGame('OLD1');
  store.track(game);
  await new Promise((r) => setTimeout(r, 600));
  await store.flush();
  // Simulate the row ageing past its lifetime.
  fake.tables.delusion_games.get('OLD1').expires_at = new Date(Date.now() - 1000).toISOString();
  assert.strictEqual((await store.loadAll()).length, 0);
});

(async () => {
  for (const run of checks) await run();
  console.log(`${checks.length} persistence checks passed.`);
})().catch((err) => {
  console.error('✗ persistence check failed:', err.message);
  console.error(err.stack);
  process.exit(1);
});
