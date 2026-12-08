/* ------------------------------------------------------------------ *
 *  Delusion — local engine (runs in a Web Worker)
 *
 *  The same authoritative server used for online play, wired to the
 *  browser instead of a socket. A single human can therefore play a full
 *  game against bots on a static host.
 * ------------------------------------------------------------------ */
'use strict';

/* global self, DelusionEngine */

/* Engine bundle, generated from server/game.js and server/bots.js by
 * scripts/build-static.js. Global names are what the modules export. */

function seededRandom(seedText) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedText.length; i++) {
    h ^= seedText.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = (h || 1) >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 4294967296;
  };
}

const Engine = self.DelusionEngine;

function localGameModule() {
  const store = new Map();
  const listeners = new Set();
  const controllers = new Map();
  let clock = 0;

  const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const code = 'LOCAL';
  let mySeatId = null;

  function botNameFor(game) {
    const taken = new Set([...game.players.values()].map((p) => p.name.toLowerCase()));
    const base = Engine.BOT_NAMES.find((name) => !taken.has(name.toLowerCase()));
    if (base) return base;
    let n = 2;
    while (taken.has(`Bot ${n}`)) n += 1;
    return `Bot ${n}`;
  }

  function emitAll(event, payload) {
    for (const listener of listeners) listener(event, payload);
  }

  function stateForGame(game) {
    const views = [];
    for (const player of game.players.values()) {
      if (!player.bot) views.push({ playerId: player.id, view: game.viewFor(player.id) });
    }
    return views;
  }

  function postEmit(event, payload) {
    self.postMessage({ type: 'emit', event, payload });
  }

  function broadcast(game) {
    if (game.bots.length) {
      let controller = controllers.get(game.code);
      if (!controller) {
        controller = new Engine.BotController(game);
        controllers.set(game.code, controller);
      }
      controller.tick(clock);
    }
    for (const entry of stateForGame(game)) {
      emitAll('state', entry.view);
      postEmit('state', entry.view);
    }
  }

  function handle(event, payload = {}) {
    if (event === 'hello') {
      let game = store.get(code);
      if (!game) {
        // The page reloaded before creating a lobby: start a fresh local room
        // so the UI always has a table to talk to.
        game = new Engine.Game(code, { now: () => clock });
        store.set(code, game);
      }
      const human = [...game.players.values()].find((p) => !p.bot);
      if (!human) return { ok: false, error: 'lost' };
      broadcast(game);
      return { ok: true, session: { code, playerId: human.id, token: human.token, name: human.name } };
    }

    if (event === 'debug') {
      const g = store.get(code);
      postEmit('debug', { trace: 'store size ' + store.size });
      return {
        ok: true,
        seats: g ? [...g.players.values()].map((p) => ({ id: p.id, name: p.name, bot: p.bot, connected: p.connected })) : null,
        mySeatId,
        phase: g ? g.phase : null,
      };
    }

    if (event === 'boot') {
      const stats = { players: 1, lobbies: 1, games: 1, local: true };
      emitAll('stats', stats);
      postEmit('stats', stats);
      return { ok: true };
    }
    if (event === 'tick') {
      // Advance the local clock and let time-driven phases and bots move.
      const step = Math.max(0, Number(payload.ms) || 0);
      clock += step;
      const game = store.get(code);
      if (!game) return { ok: true };
      let changed = game.tick(clock);
      const controller = controllers.get(game.code);
      if (game.bots.length && controller) {
        const before = controller.busy;
        controller.tick(clock);
        if (!before && controller.busy) changed = true;
        if (controller.busy && game.phase === 'vote') changed = true;
      }
      if (changed) broadcast(game);
      return { ok: true };
    }

    let game = store.get(code);

    // The UI may act right after a reload (resume, add bots) without an
    // explicit create. Make sure there is always a local table to act on.
    if (!game && !['lobby:resume', 'lobby:create', 'lobby:leave', 'hello', 'boot', 'tick'].includes(event)) {
      game = new Engine.Game(code, { now: () => clock });
      store.set(code, game);
    }

    if (event === 'lobby:create') {
      const seed = String(payload.seed || 'local');
      const fresh = new Engine.Game(code, { now: () => clock });
      store.set(code, fresh);
      const { player, error } = fresh.addPlayer({ name: payload.name });
      if (player) {
        fresh.attach(player.id, `human:${player.id}`);
        mySeatId = player.id;
      }
      if (error) return { ok: false, error };
      controllers.delete(code);
      broadcast(fresh);
      return { ok: true, session: { code, playerId: player.id, token: player.token, name: player.name, seed } };
    }

    if (!game) return { ok: false, error: 'lost' };

    if (event === 'lobby:resume') {
      let player = payload.token ? game.findByToken(payload.token) : null;
      if (!player) player = game.players.get(mySeatId) || [...game.players.values()].find((p) => !p.bot) || null;
      if (!player) return { ok: false, error: 'lost' };
      mySeatId = player.id;
      broadcast(game);
      return { ok: true, session: { code, playerId: player.id, token: player.token, name: player.name } };
    }

    const human = () => game.players.get(mySeatId) || [...game.players.values()].find((p) => !p.bot) || null;
    let known = payload.playerId ? game.players.get(payload.playerId) : null;
    // The page keeps whatever id it has; if that seat no longer exists (a
    // reload rebuilt the room) fall back to the human seat.
    if (known && known.bot) known = null;
    if (known && !known.connected) known.connected = true; // resuming this seat
    const me = known || human();
    if (me && !me.connected) me.connected = true;
    if (me) mySeatId = me.id;

    if (event === 'lobby:addBots') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      if (game.phase !== 'lobby') return { ok: false, error: 'Bots can only join the lobby.' };
      const wanted = Math.max(1, Math.min(Number(payload.count) || 1, game.settings.maxPlayers - game.players.size));
      let added = 0;
      for (let i = 0; i < wanted; i++) {
        const { player, error } = game.addPlayer({ name: botNameFor(game), bot: true });
        if (error) break;
        game.attach(player.id, `bot:${player.id}`); // bots are always present
        added += 1;
      }
      for (const bot of game.bots) bot.connected = true;
      if (!added) return { ok: false, error: 'The lobby is full.' };
      broadcast(game);
      return { ok: true, added };
    }

    if (event === 'lobby:removeBot') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const bot = game.bots.pop();
      if (!bot) return { ok: false, error: 'There is no bot to remove.' };
      game.players.delete(bot.id);
      game.suggestRoles();
      broadcast(game);
      return { ok: true };
    }

    if (event === 'lobby:settings') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const result = game.updateSettings(me.id, payload.patch || payload);
      if (result.error) return { ok: false, error: result.error };
      broadcast(game);
      return { ok: true };
    }

    if (event === 'lobby:start') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const result = game.start(me.id);
      if (result.error) return { ok: false, error: result.error };
      broadcast(game);
      return { ok: true };
    }

    if (event === 'lobby:rematch') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const result = game.rematch(me.id);
      if (result.error) return { ok: false, error: result.error };
      controllers.delete(code);
      broadcast(game);
      return { ok: true };
    }

    if (event === 'lobby:leave') {
      // Only an explicit "leave the table" tears the room down. The page's
      // unload handler calls this too, so local play relies on the seat
      // persisting across reloads via the stored token.
      if (payload.unload) return { ok: true };
      store.delete(code);
      controllers.delete(code);
      return { ok: true };
    }

    if (event === 'game:skip') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const result = game.skip(me.id);
      if (result.error) return { ok: false, error: result.error };
      broadcast(game);
      return { ok: true };
    }

    if (event === 'game:nightAction') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const result = game.nightAct(me.id, payload.targetId);
      if (result.error) return { ok: false, error: result.error };
      broadcast(game);
      return { ok: true };
    }

    if (event === 'game:vote') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const result = game.castVote(me.id, payload.targetId);
      if (result.error) return { ok: false, error: result.error };
      broadcast(game);
      return { ok: true };
    }

    if (event === 'chat:send') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const message = game.addChat(me.id, payload.text);
      if (message && message.error) return { ok: false, error: message.error };
      if (message) broadcast(game);
      return { ok: true };
    }

    if (event === 'player:claim') {
      if (!me) return { ok: false, error: 'You are not in a lobby.' };
      const message = game.claimRole(me.id, payload.role);
      if (message && message.error) return { ok: false, error: message.error };
      broadcast(game);
      return { ok: true };
    }

    return { ok: false, error: `Unknown event ${event}` };
  }

  return { handle, emitAll, postEmit, stateForGame, store, controllers };
}

self.addEventListener('message', (message) => {
  const data = message.data;
  if (!data) return;

  if (data.type === 'event') {
    const engine = localGameModule();
    // Deterministic RNG for this event only, seeded from the page.
    const original = Math.random;
    Math.random = seededRandom(`${data.payload?.seed || ''}:${data.event}:${data.id || ''}`);

    // Any action that needs the acting player's id: the UI sends it with the
    // payload; fall back to the single human seat.
    let result;
    try {
      result = engine.handle(data.event, { ...(data.payload || {}) });
    } catch (error) {
      result = { ok: false, error: error.message };
    } finally {
      Math.random = original;
    }

    self.postMessage({ type: 'ack', id: data.id, result });
    return;
  }

  if (data.type === 'tick') {
    const engine = localGameModule();
    engine.handle('tick', { ms: data.ms });
  }

});
