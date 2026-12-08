/* ------------------------------------------------------------------ *
 *  Delusion — local runtime
 *
 *  Lets the real game engine run inside the page, so the static build
 *  (GitHub Pages) is a complete single-player game with no server at all.
 *
 *  It exposes a transport with the handful of Socket.IO methods the UI
 *  uses — on / off / emit / timeout / disconnect — backed by direct calls
 *  into the engine. Actions resolve asynchronously, exactly like a socket.
 * ------------------------------------------------------------------ */
(() => {
  'use strict';

  const LOCAL_CODE = 'LOCAL';

  function createRuntime() {
    const Engine = window.DelusionEngine;
    if (!Engine) throw new Error('Delusion engine not loaded');

    const handlers = new Map();
    const emitAll = (event, payload) => {
      for (const fn of handlers.get(event) || []) {
        try {
          fn(payload);
        } catch (error) {
          console.error('[delusion] handler failed', event, error);
        }
      }
    };

    // ---- game state (one local room) ----
    // Local play runs on the real clock, so the on-screen timers and the
    // engine's deadlines agree. `?speed=4` compresses a game for testing.
    const speed = Math.max(1, Number(new URLSearchParams(location.search).get('speed')) || 1);
    let offset = 0; // simulated time not yet covered by wall time
    const clock = () => Date.now() + offset;
    let lastTick = Date.now();
    let game = null;
    let controller = null;
    let mySeatId = null;

    const humanSeat = () => (game ? game.players.get(mySeatId) || [...game.players.values()].find((p) => !p.bot) : null);

    function newRoom() {
      game = new Engine.Game(LOCAL_CODE, { now: clock });
      controller = null;
      mySeatId = null;
      return game;
    }

    function ensureRoom() {
      return game || newRoom();
    }

    function botName() {
      const taken = new Set([...game.players.values()].map((p) => p.name.toLowerCase()));
      const free = Engine.BOT_NAMES.find((name) => !taken.has(name.toLowerCase()));
      if (free) return free;
      let n = 2;
      while (taken.has(`Bot ${n}`)) n += 1;
      return `Bot ${n}`;
    }

    function broadcast() {
      if (!game) return;
      if (game.bots.length) {
        if (!controller) controller = new Engine.BotController(game);
        controller.tick(clock());
      }
      for (const player of game.players.values()) {
        if (player.bot) continue;
        emitAll('state', game.viewFor(player.id));
      }
    }

    // ---- clock: phase deadlines and bot pacing ----
    setInterval(() => {
      const now = Date.now();
      // Advance simulated time by the elapsed wall time, scaled by ?speed.
      offset += (now - lastTick) * (speed - 1);
      lastTick = now;
      if (!game || game.phase === 'lobby' || game.phase === 'over') return;
      let changed = game.tick(clock());
      if (game.bots.length) {
        if (!controller) controller = new Engine.BotController(game);
        const wasBusy = controller.busy;
        const phaseBefore = game.phase;
        const chatBefore = game.chat.length;
        controller.tick(clock());
        if (game.phase !== phaseBefore) changed = true;
        if (controller.busy && !wasBusy) changed = true;
        if (controller.busy && game.phase === 'vote') changed = true;
        // A bot speaking is a visible change even when nothing else moved:
        // without this the line sits unseen until the next phase.
        if (game.chat.length !== chatBefore) changed = true;
      }
      if (changed) broadcast();
    }, 250);

    // ---- the socket-ish surface ----
    const transport = {
      connected: true,
      mode: 'local',
      id: 'local-engine',
      playerId: null,

      on(event, handler) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(handler);
        if (event === 'connect') setTimeout(() => handler(undefined), 0);
        // Everything here is local by definition, so say so at once rather
        // than waiting for a boot message that may never come.
        if (event === 'mode') setTimeout(() => handler({ local: true }), 0);
        if (event === 'stats') {
          setTimeout(() => handler({ players: 1, lobbies: 1, games: 1, local: true }), 0);
        }
        return transport;
      },

      off(event, handler) {
        handlers.get(event)?.delete(handler);
        return transport;
      },

      timeout() {
        return { emit: (event, payload, cb) => transport.emit(event, payload, cb) };
      },

      disconnect() {
        /* nothing to close locally */
      },

      /* ---------- the "server" ---------- */
      speed,

      handle(event, payload = {}) {
        if (event === 'boot' || event === 'hello') {
          if (event === 'boot') {
            emitAll('stats', { players: 1, lobbies: 1, games: 1, local: true });
            // The lobby card reads this: a solo table has no code to share.
            emitAll('mode', { local: true });
          }
          if (!game || !humanSeat()) return { ok: false, error: 'lost' };
          mySeatId = humanSeat().id;
          broadcast();
          return { ok: true, session: { code: LOCAL_CODE, playerId: mySeatId, token: humanSeat().token, name: humanSeat().name } };
        }

        if (event === 'lobby:create') {
          newRoom();
          // The human is "connected" from the moment they sit down. Without
          // this their own seat is badged Away and the lobby counts 4 of 5.
          const { player, error } = game.addPlayer({ name: payload.name });
          if (error) return { ok: false, error };
          game.attach(player.id, 'local-human');
          mySeatId = player.id;
          broadcast();
          return { ok: true, session: { code: LOCAL_CODE, playerId: player.id, token: player.token, name: player.name } };
        }

        if (event === 'lobby:resume') {
          const human = humanSeat();
          if (!game || !human) return { ok: false, error: 'lost' };
          mySeatId = human.id;
          human.connected = true;
          broadcast();
          return { ok: true, session: { code: LOCAL_CODE, playerId: human.id, token: human.token, name: human.name } };
        }

        // Joining by code is answered before the "is there a table" check: on a
        // static host there is never another table to join, and the useful
        // answer is "play solo", not "lost".
        if (event === 'lobby:join') {
          return { ok: false, error: 'Solo play has no other tables to join. Press Play solo to start a game against bots.' };
        }

        if (!game) return { ok: false, error: 'lost' };
        const me = humanSeat();
        if (!me) return { ok: false, error: 'lost' };

        switch (event) {
          case 'lobby:addBots': {
            if (game.phase !== 'lobby') return { ok: false, error: 'Bots can only join the lobby.' };
            const room = game.settings.maxPlayers - game.players.size;
            const wanted = Math.max(1, Math.min(Number(payload.count) || 1, room));
            let added = 0;
            for (let i = 0; i < wanted; i++) {
              const { player, error } = game.addPlayer({ name: botName(), bot: true });
              if (error) break;
              game.attach(player.id, `bot:${player.id}`);
              added += 1;
            }
            if (!added) return { ok: false, error: 'The lobby is full.' };
            broadcast();
            return { ok: true, added };
          }
          case 'lobby:removeBot': {
            const bot = game.bots.pop();
            if (!bot) return { ok: false, error: 'There is no bot to remove.' };
            game.players.delete(bot.id);
            game.suggestRoles();
            broadcast();
            return { ok: true };
          }
          case 'lobby:settings': {
            const result = game.updateSettings(me.id, payload.patch || payload);
            if (result.error) return { ok: false, error: result.error };
            broadcast();
            return { ok: true };
          }
          case 'lobby:start': {
            const result = game.start(me.id);
            if (result.error) return { ok: false, error: result.error };
            broadcast();
            return { ok: true };
          }
          case 'lobby:rematch': {
            const result = game.rematch(me.id);
            if (result.error) return { ok: false, error: result.error };
            controller = null;
            broadcast();
            return { ok: true };
          }
          case 'lobby:leave': {
            newRoom();
            return { ok: true };
          }
          case 'game:keepTalking': {
            const result = game.keepTalking(me.id);
            if (result.error) return { ok: false, error: result.error };
            broadcast();
            return { ok: true };
          }
          case 'game:skip': {
            const result = game.skip(me.id);
            if (result.error) return { ok: false, error: result.error };
            broadcast();
            return { ok: true };
          }
          case 'game:nightAction': {
            const result = game.nightAct(me.id, payload.targetId);
            if (result.error) return { ok: false, error: result.error };
            broadcast();
            return { ok: true };
          }
          case 'game:vote': {
            const result = game.castVote(me.id, payload.targetId);
            if (result.error) return { ok: false, error: result.error };
            broadcast();
            return { ok: true };
          }
          case 'chat:send': {
            const message = game.addChat(me.id, payload.text);
            if (message && message.error) return { ok: false, error: message.error };
            if (message) broadcast();
            return { ok: true };
          }
          case 'player:claim': {
            const message = game.claimRole(me.id, payload.role);
            if (message && message.error) return { ok: false, error: message.error };
            broadcast();
            return { ok: true };
          }
          case 'lobby:join': {
            // There is one table in a static build and it is yours. Joining by
            // code can only mean "let me play against bots", so say so plainly
            // rather than ignoring the click.
            return { ok: false, error: 'Solo play has no other tables to join. Press Play solo to start a game against bots.' };
          }
          default:
            // Never fail silently: an unknown event used to drop the click on
            // the floor with no message at all.
            return { ok: false, error: `That action (${event}) is not available in solo play.` };
        }
      },

      emit(event, payload, ack) {
        if (typeof ack !== 'function') {
          // Fire and forget (e.g. the unload handler).
          setTimeout(() => this.handle(event, payload || {}), 0);
          return transport;
        }
        setTimeout(() => {
          let result;
          try {
            result = this.handle(event, payload || {});
          } catch (error) {
            result = { ok: false, error: error.message };
          }
          if (result && result.session && result.session.playerId) transport.playerId = result.session.playerId;
          ack(null, result);
        }, 0);
        return transport;
      },
    };

    return transport;
  }

  window.createDelusionLocalSocket = () => createRuntime();
  window.DelusionLocal = { createRuntime };
})();
