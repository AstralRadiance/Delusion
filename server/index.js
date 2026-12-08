'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { Game, MAX_PLAYERS } = require('./game');
const { BotController, BOT_NAMES } = require('./bots');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true },
});

const PORT = process.env.PORT || 3000;
const games = new Map();
const controllers = new Map(); // code -> BotController

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function makeCode() {
  let code;
  do {
    code = Array.from({ length: 4 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
  } while (games.has(code));
  return code;
}

function publicStats() {
  let players = 0;
  let lobbies = 0;
  for (const game of games.values()) {
    players += game.connectedPlayers.length;
    if (game.phase === 'lobby') lobbies += 1;
  }
  return { players, lobbies, games: games.size };
}

/* ---------------------------- HTTP ------------------------------- */

app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

app.get('/api/stats', (_req, res) => {
  res.json(publicStats());
});

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.use((req, res, next) => {
  if (req.method !== 'GET') return next();
  res.sendFile(path.join(__dirname, '..', 'public', 'index.html'));
});

/* ----------------------------- bots ------------------------------- */

function botNameFor(game) {
  const taken = new Set([...game.players.values()].map((p) => p.name.toLowerCase()));
  const base = BOT_NAMES.find((name) => !taken.has(name.toLowerCase()));
  if (base) return base;
  let n = 2;
  while (taken.has(`bot ${n}`)) n += 1;
  return `Bot ${n}`;
}

function addBot(game, count = 1) {
  let added = 0;
  for (let i = 0; i < count; i++) {
    if (game.phase !== 'lobby') break;
    if (game.players.size >= game.settings.maxPlayers) break;
    const { player, error } = game.addPlayer({ name: botNameFor(game), bot: true });
    if (error) break;
    const bot = game.players.get(player.id);
    bot.connected = true;
    added += 1;
  }
  return added;
}

function removeBot(game) {
  const bot = [...game.players.values()].filter((p) => p.bot).pop();
  if (!bot || game.phase !== 'lobby') return false;
  game.players.delete(bot.id);
  game.pushLog(`${bot.name} left the lobby.`, 'leave');
  game.suggestRoles();
  return true;
}

/* --------------------------- sockets ----------------------------- */

function roomOf(game) {
  return `game:${game.code}`;
}

function controllerFor(game) {
  let controller = controllers.get(game.code);
  if (!controller) {
    controller = new BotController(game, { log: (line) => console.log(`[${game.code}] ${line}`) });
    controllers.set(game.code, controller);
  }
  return controller;
}

function broadcast(game) {
  // Bots only ever see views, exactly like a human socket would.
  if (game.bots.length) controllerFor(game).tick();
  for (const player of game.players.values()) {
    if (!player.socketId) continue;
    io.to(player.socketId).emit('state', game.viewFor(player.id));
  }
  // Spectators who joined by room without a seat still see the lobby list.
  io.to(roomOf(game)).emit('presence', {
    code: game.code,
    hostId: game.hostId,
    count: game.players.size,
    connected: game.connectedPlayers.length,
    phase: game.phase,
  });
}

function sessionFor(socket, game, player) {
  game.attach(player.id, socket.id);
  socket.data = { code: game.code, playerId: player.id, token: player.token };
  socket.join(roomOf(game));
  return { code: game.code, playerId: player.id, token: player.token, name: player.name };
}

function withGame(socket, fn) {
  const { code, playerId } = socket.data || {};
  const game = games.get(code);
  if (!game) return fn(null, null);
  return fn(game, game.players.get(playerId) || null);
}

function fail(message) {
  return { ok: false, error: message };
}

io.on('connection', (socket) => {
  socket.emit('stats', publicStats());

  const respond = (ack, payload) => {
    if (typeof ack === 'function') ack(payload);
    else if (payload && payload.error) socket.emit('error:toast', payload.error);
  };

  socket.on('lobby:create', ({ name } = {}, ack) => {
    const game = new Game(makeCode());
    games.set(game.code, game);
    const { player, error } = game.addPlayer({ name });
    if (error) {
      games.delete(game.code);
      return respond(ack, fail(error));
    }
    const session = sessionFor(socket, game, player);
    broadcast(game);
    respond(ack, { ok: true, session });
  });

  socket.on('lobby:join', ({ code, name } = {}, ack) => {
    const key = String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    const game = games.get(key);
    if (!game) return respond(ack, fail('No lobby with that code. Check it and try again.'));

    const { player, error } = game.addPlayer({ name });
    if (error) return respond(ack, fail(error));

    const session = sessionFor(socket, game, player);
    broadcast(game);
    respond(ack, { ok: true, session });
  });

  socket.on('lobby:resume', ({ code, token } = {}, ack) => {
    const key = String(code || '').toUpperCase();
    const game = games.get(key);
    if (!game) return respond(ack, fail('lost'));
    const player = game.findByToken(token);
    if (!player) return respond(ack, fail('lost'));

    // Drop an older socket for the same seat (e.g. duplicate tab).
    if (player.socketId && player.socketId !== socket.id) {
      io.to(player.socketId).emit('session:replaced');
    }
    const session = sessionFor(socket, game, player);
    broadcast(game);
    respond(ack, { ok: true, session });
  });

  socket.on('lobby:leave', (_payload, ack) => {
    withGame(socket, (game, player) => {
      if (game && player) {
        game.detach(socket.id, { remove: true });
        socket.leave(roomOf(game));
        broadcast(game);
        maybeReap(game);
      }
      socket.data = {};
      respond(ack, { ok: true });
    });
  });

  socket.on('lobby:settings', (patch = {}, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.updateSettings(player.id, patch);
      if (result.error) return respond(ack, fail(result.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('lobby:addBots', ({ count = 1 } = {}, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      if (player.id !== game.hostId) return respond(ack, fail('Only the host can add bots.'));
      if (game.phase !== 'lobby') return respond(ack, fail('Bots can only join the lobby.'));
      const wanted = Math.max(1, Math.min(Number(count) || 1, game.settings.maxPlayers - game.players.size));
      const added = addBot(game, wanted);
      if (!added) return respond(ack, fail('The lobby is full.'));
      broadcast(game);
      respond(ack, { ok: true, added });
    });
  });

  socket.on('lobby:removeBot', (_payload, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      if (player.id !== game.hostId) return respond(ack, fail('Only the host can remove bots.'));
      if (!removeBot(game)) return respond(ack, fail('There is no bot to remove.'));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('player:claim', ({ role } = {}, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const message = game.claimRole(player.id, role);
      if (message && message.error) return respond(ack, fail(message.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('lobby:start', (_payload, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.start(player.id);
      if (result.error) return respond(ack, fail(result.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('lobby:rematch', (_payload, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.rematch(player.id);
      if (result.error) return respond(ack, fail(result.error));
      controllers.delete(game.code);
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('game:keepTalking', (_payload, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.keepTalking(player.id);
      if (result.error) return respond(ack, fail(result.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('game:skip', (_payload, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.skip(player.id);
      if (result.error) return respond(ack, fail(result.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('game:nightAction', ({ targetId } = {}, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.nightAct(player.id, targetId);
      if (result.error) return respond(ack, fail(result.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('game:vote', ({ targetId } = {}, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const result = game.castVote(player.id, targetId);
      if (result.error) return respond(ack, fail(result.error));
      broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('chat:send', ({ text } = {}, ack) => {
    withGame(socket, (game, player) => {
      if (!game || !player) return respond(ack, fail('You are not in a lobby.'));
      const message = game.addChat(player.id, text);
      if (message && message.error) return respond(ack, fail(message.error));
      if (message) broadcast(game);
      respond(ack, { ok: true });
    });
  });

  socket.on('disconnect', () => {
    withGame(socket, (game) => {
      if (!game) return;
      game.detach(socket.id);
      broadcast(game);
      maybeReap(game);
    });
  });
});

/* ------------------------- housekeeping -------------------------- */

const humanConnections = (game) =>
  [...game.players.values()].filter((p) => !p.bot && p.connected).length;

function maybeReap(game) {
  if (humanConnections(game) > 0) return;
  // Emptied lobbies go away immediately; abandoned games linger briefly for reconnects.
  if (game.phase === 'lobby') {
    games.delete(game.code);
    controllers.delete(game.code);
    return;
  }
  setTimeout(() => {
    if (humanConnections(game) === 0) {
      games.delete(game.code);
      controllers.delete(game.code);
    }
  }, 1000 * 60 * 5).unref?.();
}

// One clock drives every game. Bots act on their own schedule, and we only
// push a full broadcast when something actually changed.
setInterval(() => {
  for (const game of games.values()) {
    let changed = game.tick();
    if (game.bots.length) {
      const before = game.phase;
      const controller = controllerFor(game);
      const queuedBefore = controller.busy;
      controller.tick();
      if (game.phase !== before) changed = true;
      if (!queuedBefore && controller.busy) changed = true;
      // Voting bots change the tally, so refresh the board as they go.
      if (controller.busy && game.phase === 'vote') changed = true;
    }
    // A bot can speak in a quiet discussion without any other board change.
    // Those lines still have to reach the humans, so treat unseen chat as an
    // update in its own right.
    if (!changed) {
      for (const player of game.players.values()) {
        if (player.socketId && game.hasUnseenChat(player.id)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) broadcast(game);
  }
}, 250).unref?.();

setInterval(() => {
  for (const game of games.values()) {
    if (humanConnections(game) === 0 && game.phase === 'lobby') {
      games.delete(game.code);
      controllers.delete(game.code);
      continue;
    }
    if (game.sweep()) broadcast(game);
  }
}, 15_000).unref?.();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Delusion is listening on http://0.0.0.0:${PORT}`);
  console.log(`Max players per lobby: ${MAX_PLAYERS}`);
});

module.exports = { app, server, games };
