'use strict';

const path = require('path');
const http = require('http');
const express = require('express');
const { Server } = require('socket.io');
const { Game, MAX_PLAYERS } = require('./game');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true },
});

const PORT = process.env.PORT || 3000;
const games = new Map();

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

/* --------------------------- sockets ----------------------------- */

function roomOf(game) {
  return `game:${game.code}`;
}

function broadcast(game) {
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

function maybeReap(game) {
  const connected = game.connectedPlayers.length;
  if (connected > 0) return;
  // Emptied lobbies go away immediately; abandoned games linger briefly for reconnects.
  if (game.phase === 'lobby') {
    games.delete(game.code);
    return;
  }
  setTimeout(() => {
    if (game.connectedPlayers.length === 0) games.delete(game.code);
  }, 1000 * 60 * 5).unref?.();
}

// One clock drives every game; broadcast only on phase changes.
setInterval(() => {
  for (const game of games.values()) {
    if (game.tick()) broadcast(game);
  }
}, 250).unref?.();

setInterval(() => {
  for (const game of games.values()) {
    const connected = game.connectedPlayers.length;
    if (connected === 0 && game.phase === 'lobby') {
      games.delete(game.code);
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
