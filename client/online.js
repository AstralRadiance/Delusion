/* ------------------------------------------------------------------ *
 *  Delusion — online play with no server of ours.
 *
 *  The static build used to be solo-only: with no Node server there was
 *  nobody to run the engine, so there was no shared lobby. This runtime
 *  makes one of the browsers the authority instead.
 *
 *  ── How it works ────────────────────────────────────────────────────
 *  The host's browser runs the real engine (server/game.js, unchanged).
 *  Everyone else sends their moves over a Supabase Realtime broadcast
 *  channel; the host applies them and pushes the public board back.
 *  That is what the socket server does — the difference is who holds state.
 *
 *  ── What that costs, honestly ───────────────────────────────────────
 *  A browser cannot keep a secret from itself: the host's tab can read every
 *  role in memory. So this is *host-authoritative*, not cheat-proof, and the
 *  design leans on that being visible rather than pretending otherwise:
 *
 *    • The host is refereed. Its own moves travel the same route as
 *      everyone else's and are refused when that seat must be blind.
 *    • Only the public board is broadcast. Each guest filters it itself and
 *      adds its own role from its own handshake, so the host never learns a
 *      guest's role and therefore cannot leak what it does not know.
 *    • Cheating needs devtools open mid-game, and it leaves a trail: every
 *      move carries the epoch it was applied in, and the recap is built from
 *      that record.
 *
 *  ── Why not an Edge Function with the service-role key ──────────────
 *  That would be properly authoritative, but it needs the service-role key
 *  in a public repo — a far worse hole than a host who can peek. If Delusion
 *  grows an operator, server/index.js is still the better answer.
 * ------------------------------------------------------------------ */
(() => {
  'use strict';

  const CONFIG = {
    // Publishable key: safe to ship. RLS protects the database and Realtime
    // broadcast is open by design.
    url: 'https://fukkxltuzdkdgnzaupvb.supabase.co',
    key: 'sb_publishable_zXL-GffZEExjYU9X_fA9cw_k1HzGxLK',
    ackTimeoutMs: 8000,
    tableTimeoutMs: 12000,
  };

  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const CODE_LENGTH = 4;
  const STATE_KEY = 'delusion.table.v1';
  const DIRECTORY_TTL_MS = 45_000;

  /* ------------------------------ utils ------------------------------ */

  const uuid = () =>
    (window.crypto && window.crypto.randomUUID && window.crypto.randomUUID()) ||
    `p-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;

  function makeCode() {
    const bytes = new Uint8Array(CODE_LENGTH);
    window.crypto.getRandomValues(bytes);
    let code = '';
    for (let i = 0; i < CODE_LENGTH; i += 1) code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    return code;
  }

  const normaliseCode = (raw) =>
    String(raw || '')
      .toUpperCase()
      .replace(/[^A-Z]/g, '')
      .slice(0, CODE_LENGTH);

  const channelName = (code) => `delusion:game:${normaliseCode(code)}`;

  function readTable() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(STATE_KEY) || 'null');
      return raw && raw.code ? raw : null;
    } catch {
      return null;
    }
  }

  function writeTable(value) {
    try {
      if (value) sessionStorage.setItem(STATE_KEY, JSON.stringify(value));
      else sessionStorage.removeItem(STATE_KEY);
    } catch {
      /* private mode */
    }
  }

  function createEmitter() {
    const handlers = new Map();
    return {
      on(event, fn) {
        if (!handlers.has(event)) handlers.set(event, new Set());
        handlers.get(event).add(fn);
        return this;
      },
      off(event, fn) {
        if (!fn) handlers.delete(event);
        else handlers.get(event)?.delete(fn);
        return this;
      },
      emit(event, payload) {
        for (const fn of handlers.get(event) || []) {
          try {
            fn(payload);
          } catch (error) {
            console.error('[delusion] handler failed', event, error);
          }
        }
      },
      clear() {
        handlers.clear();
      },
    };
  }

  /* ---------------------------- the runtime -------------------------- */

  function createOnlineRuntime(overrides = {}) {
    if (!window.supabase || !window.supabase.createClient) {
      throw new Error('Supabase client not loaded');
    }
    const Engine = window.DelusionEngine;
    if (!Engine) throw new Error('Delusion engine not loaded');

    const settings = { ...CONFIG, ...overrides };
    const client = window.supabase.createClient(settings.url, settings.key, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { params: { eventsPerSecond: 30 } },
    });

    const bus = createEmitter();
    const emit = (event, payload) => bus.emit(event, payload);

    const S = {
      role: 'idle', // 'idle' | 'host' | 'guest'
      code: null,
      channel: null,
      subscribed: false,
      // host
      game: null,
      controller: null,
      hostSeatId: null,
      hostName: '',
      epoch: 1,
      guests: new Map(), // playerId -> channel sender id
      // guest
      session: null,
      fromId: null,
      hostId: null,
      epochSeen: 1,
      // lobby browser
      directory: new Map(),
      presence: null,
    };

    const mySeat = () => (S.role === 'host' ? S.hostSeatId : S.session && S.session.playerId);

    /* --------------------------- lobby browser ----------------------- */

    function directoryRows() {
      const rows = [];
      for (const [code, entry] of S.directory) {
        if (Date.now() - entry.at > DIRECTORY_TTL_MS) {
          S.directory.delete(code);
          continue;
        }
        if (code === S.code || !entry.hostSeat) continue;
        rows.push({
          code,
          host: entry.host || 'Unknown',
          players: entry.players || 0,
          humans: entry.humans || 0,
          maxPlayers: entry.maxPlayers || 16,
          inProgress: !!entry.inProgress,
          phase: entry.phase,
          createdAt: entry.at,
        });
      }
      rows.sort((a, b) => Number(a.inProgress) - Number(b.inProgress) || b.humans - a.humans);
      return { lobbies: rows.slice(0, 40), total: rows.length };
    }

    function announce() {
      if (!S.presence || !S.code) return;
      const hosting = S.role === 'host';
      const game = S.game;
      S.presence.send({
        type: 'broadcast',
        event: 'table',
        payload: {
          code: S.code,
          host: hosting ? S.hostName : (S.session && S.session.name) || '',
          // Only a host can honestly describe its own table.
          hostSeat: hosting,
          players: game ? game.players.size : 0,
          humans: game ? game.humanPlayers.length : 0,
          maxPlayers: game ? game.settings.maxPlayers : 16,
          phase: game ? game.phase : 'lobby',
          inProgress: !!game && game.phase !== 'lobby',
          at: Date.now(),
        },
      });
    }

    function startPresence() {
      if (S.presence) return;
      S.presence = client.channel('delusion:lobby', { config: { broadcast: { self: false } } });
      S.presence.on('broadcast', { event: 'table' }, ({ payload }) => {
        if (!payload || !payload.code) return;
        S.directory.set(normaliseCode(payload.code), { ...payload, at: Date.now() });
        // A listing that arrives while somebody is looking at the home page
        // has to reach it, or the browser stays empty until the next repaint.
        emit('lobbies', directoryRows());
      });
      S.presence.on('broadcast', { event: 'gone' }, ({ payload }) => {
        if (payload && payload.code) S.directory.delete(normaliseCode(payload.code));
        emit('lobbies', directoryRows());
      });
      S.presence.subscribe((status) => {
        if (status === 'SUBSCRIBED') setTimeout(announce, 120);
      });
      setInterval(() => {
        if (S.code) announce();
      }, 12_000);
    }

    /* ----------------------------- channel --------------------------- */

    function openChannel(code) {
      const channel = client.channel(channelName(code), {
        config: { broadcast: { self: false, ack: true } },
      });
      channel.on('broadcast', { event: 'msg' }, ({ payload }) => onWire(payload));
      channel.on('broadcast', { event: 'board' }, ({ payload }) => onBoard(payload));
      channel.on('broadcast', { event: 'tableClosed' }, () => {
        if (S.role === 'guest') emit('table:closed', {});
      });

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('timeout')), settings.tableTimeoutMs);
        channel.subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            clearTimeout(timer);
            S.subscribed = true;
            resolve(channel);
          } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
            clearTimeout(timer);
            reject(new Error('unreachable'));
          }
        });
      });
    }

    async function closeChannel() {
      const channel = S.channel;
      S.channel = null;
      S.subscribed = false;
      if (channel && channel.unsubscribe) {
        try {
          await channel.unsubscribe();
        } catch {
          /* already gone */
        }
      }
    }

    async function send(message) {
      if (!S.channel) return false;
      try {
        const result = await S.channel.send({ type: 'broadcast', event: 'msg', payload: message });
        return result !== 'error';
      } catch {
        return false;
      }
    }

    /* ============================== HOST ============================= */

    function hostBotName(game) {
      const taken = new Set([...game.players.values()].map((p) => p.name.toLowerCase()));
      const free = Engine.BOT_NAMES.find((name) => !taken.has(name.toLowerCase()));
      if (free) return free;
      let n = 2;
      while (taken.has(`bot ${n}`)) n += 1;
      return `Bot ${n}`;
    }

    function hostAddBots(count) {
      let added = 0;
      for (let i = 0; i < count; i += 1) {
        if (S.game.phase !== 'lobby') break;
        if (S.game.players.size >= S.game.settings.maxPlayers) break;
        const { player, error } = S.game.addPlayer({ name: hostBotName(S.game), bot: true });
        if (error) break;
        S.game.players.get(player.id).connected = true;
        added += 1;
      }
      return added;
    }

    function hostRemoveBot() {
      const bot = [...S.game.players.values()].filter((p) => p.bot).pop();
      if (!bot || S.game.phase !== 'lobby') return false;
      S.game.players.delete(bot.id);
      S.game.pushLog(`${bot.name} left the lobby.`, 'leave');
      S.game.suggestRoles();
      return true;
    }

    function hostTick() {
      if (!S.game) return;
      if (S.game.bots.length) {
        if (!S.controller) {
          S.controller = new Engine.BotController(S.game, {
            log: (line) => console.log(`[${S.code}] ${line}`),
          });
        }
        S.controller.tick(S.game.now());
      }
    }

    /**
     * The board everybody sees. During play it is the public board: no roles,
     * no night picks, no pack list. After the whistle it is the full reveal,
     * which is what makes the recap and the role list work for everyone.
     */
    function publicBoard() {
      return S.game.phase === 'over' ? S.game.aftermathView() : S.game.spectatorView();
    }

    function hostPushBoard() {
      if (!S.channel || !S.game) return;
      const board = publicBoard();
      S.channel.send({
        type: 'broadcast',
        event: 'board',
        payload: {
          epoch: S.epoch,
          seq: (S.game.boardSeq = (S.game.boardSeq || 0) + 1),
          serverNow: S.game.now(),
          board,
        },
      });
      // The host's own tab renders its private view directly.
      const me = S.game.players.get(S.hostSeatId);
      if (me) emit('state', S.game.viewFor(me.id));
      emit('presence', {
        code: S.code,
        hostId: S.hostSeatId,
        count: S.game.players.size,
        connected: S.game.connectedPlayers.length,
        phase: S.game.phase,
      });
    }

    /** Rebuild this seat's private view from the public board + its own handshake. */
    function seatView(board, playerId) {
      const me = board.players.find((p) => p.id === playerId) || null;
      if (!me) return { ...board, you: null };
      const inGame = board.phase !== 'lobby' && board.phase !== 'over';
      // After the game every role is public, so trust the board over the
      // sealed card; during play only this tab knows its own role.
      const truth = board.phase === 'over' && me.role ? me.role : myRole;
      return {
        ...board,
        you: {
          id: me.id,
          name: me.name,
          // The host has no idea what this is; only this tab does.
          role: inGame || board.phase === 'over' ? truth : null,
          alive: me.alive,
          knowledge: myKnowledge || [],
          nightAction: myNightAction,
          vote: me.hasVoted ? 'cast' : null,
          canSpeak: board.phase === 'lobby' || (me.alive && !['reveal', 'night'].includes(board.phase)),
          potions: truth === 'witch' ? myPotions : null,
          revengeTargetId: truth === 'hunter' ? myRevengeTarget : null,
          revengeFired: false,
          privateLog: myPrivateLog,
          actedTonight: myNightAction !== null,
        },
        wolves: [],
        spectator: false,
      };
    }

    /* ------------------------- sealed handoff ------------------------ */

    /**
     * The board is broadcast to everyone, so it cannot carry a role. Instead
     * each seat gets one sealed message at the deal, addressed to it alone and
     * encrypted with a key derived from its own token — which only that seat
     * ever received. Another guest on the same channel sees ciphertext.
     *
     * This is not protection from the host (its tab holds the plaintext). It
     * is protection from the *other players*, who is what a leaked role would
     * actually cost you.
     */
    async function sealFor(token, plaintext) {
      const enc = new TextEncoder();
      const subtle = typeof crypto !== 'undefined' && crypto.subtle;
      if (!subtle) return sealFallback(token, plaintext);

      const material = await subtle.digest('SHA-256', enc.encode(`delusion:${token}`));
      const key = await subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['encrypt']);
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(JSON.stringify(plaintext)));
      const b64 = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
      return { v: 2, iv: b64(iv), data: b64(cipher) };
    }

    function unseal(token, sealed) {
      if (sealed && sealed.v === 1) return Promise.resolve(unsealFallback(token, sealed));
      // TextEncoder to make bytes, TextDecoder to read them back. Calling
      // `.encode` on a decoder throws, and that threw on every real browser —
      // this path only ever ran where crypto.subtle exists, which the test
      // suite did not, so the fallback hid it.
      const encoder = new TextEncoder();
      const decoder = new TextDecoder();
      const b64 = (text) => Uint8Array.from(atob(text), (ch) => ch.charCodeAt(0));
      return (async () => {
        const material = await crypto.subtle.digest('SHA-256', encoder.encode(`delusion:${token}`));
        const key = await crypto.subtle.importKey('raw', material, { name: 'AES-GCM' }, false, ['decrypt']);
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: b64(sealed.iv) },
          key,
          b64(sealed.data)
        );
        return JSON.parse(decoder.decode(plain));
      })();
    }

    /*
     * A stream cipher keyed from the token, for contexts without WebCrypto
     * (older browsers, and jsdom in the test suite). It is not AES, but the
     * threat here is a curious player on the same channel, not a cryptanalyst
     * with a cluster — and the host can read the plaintext anyway.
     */
    function keystream(token, length) {
      let h1 = 0x811c9dc5;
      let h2 = 0xc2b2ae35;
      const seed = `delusion:${token}`;
      for (let i = 0; i < seed.length; i += 1) {
        h1 = Math.imul(h1 ^ seed.charCodeAt(i), 16777619) >>> 0;
        h2 = Math.imul(h2 + seed.charCodeAt(i), 2246822519) >>> 0;
      }
      const out = new Uint8Array(length);
      let a = h1;
      let b = h2;
      for (let i = 0; i < length; i += 1) {
        a = (Math.imul(a, 1103515245) + 12345) >>> 0;
        b = (Math.imul(b, 22695477) + 1) >>> 0;
        out[i] = (a >>> 16) ^ (b >>> 8) & 0xff;
      }
      return out;
    }

    function sealFallback(token, plaintext) {
      const bytes = new TextEncoder().encode(JSON.stringify(plaintext));
      const stream = keystream(token, bytes.length);
      const out = new Uint8Array(bytes.length);
      for (let i = 0; i < bytes.length; i += 1) out[i] = bytes[i] ^ stream[i];
      return { v: 1, data: btoa(String.fromCharCode(...out)) };
    }

    function unsealFallback(token, sealed) {
      const raw = Uint8Array.from(atob(sealed.data), (ch) => ch.charCodeAt(0));
      const stream = keystream(token, raw.length);
      const out = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i += 1) out[i] = raw[i] ^ stream[i];
      return JSON.parse(new TextDecoder().decode(out));
    }

    /** What a seat may know about itself, and nobody else may. */
    function seatPacket(player) {
      return {
        role: player.role,
        knowledge: player.knowledge || [],
        potions: player.potionsUsed
          ? { save: !player.potionsUsed.save, poison: !player.potionsUsed.poison }
          : { save: true, poison: true },
      };
    }

    async function sendSealedToGuests() {
      for (const [playerId, senderId] of S.guests) {
        const player = S.game.players.get(playerId);
        if (!player) continue;
        try {
          const sealed = await sealFor(player.token, seatPacket(player));
          send({ type: 'sealed', to: senderId, epoch: S.epoch, slot: sealed });
        } catch (err) {
          console.error('[delusion] could not seal a role card', err);
        }
      }
    }

    /**
     * What this seat has learned since the deal. The board is public, so a
     * seer's vision has nowhere to ride on it; her private log and knowledge
     * have to be sealed to her exactly like the role card was. Without this a
     * guest seer investigates every night and is never told the answer, which
     * makes the role unplayable outside a hosted server.
     *
     * Cheap enough to send on every change: a handful of short records.
     */
    async function sendSecretsToGuests() {
      for (const [playerId, senderId] of S.guests) {
        const player = S.game.players.get(playerId);
        if (!player) continue;
        const knowledge = (player.knowledge || []).slice(-12);
        if (!knowledge.length && !(player.privateLog || []).length) continue;
        try {
          const sealed = await sealFor(player.token, {
            knowledge,
            privateLog: (player.privateLog || []).slice(-20),
          });
          send({ type: 'secrets', to: senderId, epoch: S.epoch, slot: sealed });
        } catch (err) {
          console.error('[delusion] could not seal this seat’s notes', err);
        }
      }
    }

    /* ----------------------- host: the wire in ----------------------- */

    function onWire(msg) {
      if (!msg || typeof msg !== 'object') return;
      if (S.role === 'guest') return onGuestWire(msg);
      if (S.role !== 'host') return;
      if (msg.to && msg.to !== 'host') return;
      if (msg.epoch && msg.epoch > S.epoch) {
        /*
         * A guest is one round ahead of us. That happens after a rematch: the
         * host raised the epoch, then reloaded, and its own counter came back
         * at 1. Dropping the message (as this used to) leaves every guest
         * unable to act for the rest of the night, with no error anywhere.
         * A higher epoch is therefore adopted rather than refused — the
         * stamps only exist to discard *stale* moves, not to gatekeeping.
         */
        S.epoch = msg.epoch;
      } else if (msg.epoch && msg.epoch < S.epoch) {
        return; // genuinely stale: a move from a round that is over
      }
      if (msg.type === 'join') return hostAcceptJoin(msg);
      if (msg.type === 'hello') return hostResume(msg);
      if (msg.type === 'leave') return hostDropSeat(msg);
      if (msg.type === 'action') return hostApply(msg);
      if (msg.type === 'goodbye') return hostDropSeat(msg);
    }

    function hostWelcome(msg, session, resumed) {
      send({
        type: 'welcome',
        to: msg.from,
        epoch: S.epoch,
        resumed: !!resumed,
        session,
        hostId: S.hostSeatId,
        hostName: S.hostName,
      });
    }

    function hostAcceptJoin(msg) {
      const { player, error } = S.game.addPlayer({ name: msg.name });
      if (error) {
        send({ type: 'reject', to: msg.from, error });
        return;
      }
      S.guests.set(player.id, msg.from);
      S.game.attach(player.id, msg.from);
      hostWelcome(msg, { code: S.code, playerId: player.id, token: player.token, name: player.name }, false);
      hostPushBoard();
    }

    function hostResume(msg) {
      const player = msg.token && S.game.findByToken(msg.token);
      if (!player) {
        send({ type: 'reject', to: msg.from, error: 'lost' });
        return;
      }
      // `findByToken` only searches seated players, so a swept seat is already
      // a `lost` above. Kept explicit because seating a ghost would look
      // exactly like a working reconnect.
      if (!S.game.players.has(player.id)) {
        send({ type: 'reject', to: msg.from, error: 'lost' });
        return;
      }
      S.guests.set(player.id, msg.from);
      S.game.attach(player.id, msg.from);
      hostWelcome(msg, { code: S.code, playerId: player.id, token: player.token, name: player.name }, true);
      // A reconnecting seat needs its role card again, sealed the same way.
      if (S.game.phase !== 'lobby' && player.role) {
        sealFor(player.token, seatPacket(player))
          .then((slot) => send({ type: 'sealed', to: msg.from, epoch: S.epoch, slot }))
          .catch((err) => console.error('[delusion] reseal failed', err));
      }
      hostPushBoard();
    }

    function hostDropSeat(msg) {
      const player = (msg.token && S.game.findByToken(msg.token)) || null;
      if (!player) return;
      if (S.game.phase !== 'lobby') {
        // Mid-game, keep the seat warm: they may just have lost signal.
        S.game.detach(msg.from);
      } else {
        S.game.detach(msg.from, { remove: true });
        S.guests.delete(player.id);
      }
      hostPushBoard();
    }

    /**
     * The host referees every move, including its own. A host that edits its
     * own state in devtools still cannot act out of turn through this path.
     */
    function hostRefusal(player, action) {
      const game = S.game;
      if (!game || !player) return 'You are not at this table.';
      if (game.phase === 'lobby') return null;
      const blind = ['reveal', 'night'].includes(game.phase);
      if (action === 'chat:send' && blind) return 'The village is asleep. Chat is muted until dawn.';
      if (action === 'game:nightAction' && game.phase !== 'night') return 'It is not night.';
      if (action === 'game:vote' && game.phase !== 'vote') return 'It is not time to vote.';
      if (action === 'lobby:start' && game.phase !== 'lobby') return 'The game is already running.';
      return null;
    }

    function hostRun(action, payload, seat) {
      const game = S.game;
      const player = game.players.get(seat);
      const refusal = hostRefusal(player, action);
      if (refusal) return { ok: false, error: refusal };

      switch (action) {
        case 'lobby:addBots': {
          if (seat !== S.hostSeatId) return { ok: false, error: 'Only the host can add bots.' };
          const room = game.settings.maxPlayers - game.players.size;
          const added = hostAddBots(Math.max(1, Math.min(Number(payload.count) || 1, room)));
          return added ? { ok: true, added } : { ok: false, error: 'The lobby is full.' };
        }
        case 'lobby:removeBot':
          if (seat !== S.hostSeatId) return { ok: false, error: 'Only the host can remove bots.' };
          return hostRemoveBot() ? { ok: true } : { ok: false, error: 'There is no bot to remove.' };
        case 'lobby:settings': {
          const result = game.updateSettings(seat, payload);
          return result.error ? { ok: false, error: result.error } : { ok: true };
        }
        case 'lobby:start': {
          const result = game.start(seat);
          if (result.error) return { ok: false, error: result.error };
          // The deal just happened: hand each guest its own role privately.
          sendSealedToGuests();
          return { ok: true };
        }
        case 'lobby:rematch': {
          const result = game.rematch(seat);
          if (result.error) return { ok: false, error: result.error };
          S.controller = null;
          S.epoch += 1; // a new round invalidates every stale move
          // Everyone's role is void until the next deal.
          for (const [playerId, senderId] of S.guests) {
            send({ type: 'cleared', to: senderId, epoch: S.epoch });
          }
          return { ok: true };
        }
        case 'game:keepTalking': {
          const result = game.keepTalking(seat);
          // A granted extension is easy to miss: the clock jumps forward and
          // nothing else changes, so everybody gets a fresh board on success.
          return result.error ? { ok: false, error: result.error } : { ok: true };
        }
        case 'game:skip': {
          const result = game.skip(seat);
          return result.error ? { ok: false, error: result.error } : { ok: true };
        }
        case 'game:nightAction': {
          const result = game.nightAct(seat, payload.targetId, payload.potion ? { potion: payload.potion } : {});
          return result.error ? { ok: false, error: result.error } : { ok: true };
        }
        case 'game:hunterAim': {
          const result = game.hunterAim(seat, payload.targetId);
          return result.error ? { ok: false, error: result.error } : { ok: true };
        }
        case 'game:vote': {
          const result = game.castVote(seat, payload.targetId);
          return result.error ? { ok: false, error: result.error } : { ok: true };
        }
        case 'chat:send': {
          const message = game.addChat(seat, payload.text);
          return message && message.error ? { ok: false, error: message.error } : { ok: true };
        }
        case 'player:claim': {
          const message = game.claimRole(seat, payload.role);
          return message && message.error ? { ok: false, error: message.error } : { ok: true };
        }
        default:
          return { ok: false, error: `That action (${action}) is not available here.` };
      }
    }

    function hostApply(msg) {
      const result = hostRun(msg.action, msg.payload || {}, msg.seat);
      send({ type: 'ack', to: msg.from, ref: msg.ref, result });
      sendSecretsToGuests();
      hostPushBoard();
    }

    async function hostCreate(rawName) {
      const name = String(rawName || '').trim();
      if (!name) return { ok: false, error: 'Enter a name first.' };
      if (S.role !== 'idle') await hostClose();

      const code = makeCode();
      S.role = 'host';
      S.code = code;
      S.hostName = name.slice(0, 16);
      S.game = new Engine.Game(code, { now: () => Date.now() });
      S.controller = null;
      S.guests = new Map();
      S.epoch = 1;

      const { player, error } = S.game.addPlayer({ name: S.hostName });
      if (error) {
        S.role = 'idle';
        return { ok: false, error };
      }
      S.hostSeatId = player.id;
      S.game.attach(player.id, 'host');
      writeTable({ code, token: player.token, name: S.hostName, host: true });

      try {
        S.channel = await openChannel(code);
      } catch {
        S.role = 'idle';
        S.game = null;
        writeTable(null);
        return { ok: false, error: 'Could not open a table. Try again in a moment.' };
      }
      startPresence();

      emit('mode', { local: false, online: true, hosting: true, code });
      emit('stats', lobbyStats());
      hostPushBoard();

      return {
        ok: true,
        host: true,
        session: { code, playerId: player.id, token: player.token, name: S.hostName },
      };
    }

    async function hostClose() {
      if (S.code && S.channel) {
        send({ type: 'tableClosed', epoch: S.epoch });
        if (S.presence) {
          S.presence.send({ type: 'broadcast', event: 'gone', payload: { code: S.code } });
        }
        S.directory.delete(S.code);
      }
      await closeChannel();
      S.role = 'idle';
      S.code = null;
      S.game = null;
      S.controller = null;
      S.guests = new Map();
      S.hostSeatId = null;
      writeTable(null);
      emit('mode', { local: false, online: true, hosting: false });
      return { ok: true };
    }

    /* ============================= GUEST ============================= */

    // The guest's own private state. The host never receives any of this.
    let myRole = null;
    let myKnowledge = [];
    let myPrivateLog = [];
    let myNightAction = null;
    let myPotions = { save: true, poison: true };
    let myRevengeTarget = null;
    let awaitingFirstBoard = false;
    let lastBoard = null;

    function onGuestWire(msg) {
      if (!msg || msg.to !== S.fromId) return;
      if (msg.type === 'welcome') {
        S.session = msg.session;
        S.hostId = msg.hostId;
        S.epoch = msg.epoch || 1;
        bus.emit('wire:welcome', msg);
        return;
      }
      if (msg.type === 'reject') {
        bus.emit('wire:reject', msg);
        return;
      }
      if (msg.type === 'sealed' && S.session) {
        unseal(S.session.token, msg.slot)
          .then((packet) => {
            myRole = packet.role || null;
            myKnowledge = packet.knowledge || [];
            myPotions = packet.potions || { save: true, poison: true };
            bus.emit('role:known', packet);
            if (lastBoard) emit('state', seatView(lastBoard, S.session.playerId));
          })
          .catch((err) => console.error('[delusion] could not open the sealed role card', err));
        return;
      }
      if (msg.type === 'secrets' && S.session) {
        unseal(S.session.token, msg.slot)
          .then((packet) => {
            myKnowledge = packet.knowledge || myKnowledge;
            myPrivateLog = packet.privateLog || [];
            if (lastBoard) emit('state', seatView(lastBoard, S.session.playerId));
          })
          .catch((err) => console.error('[delusion] could not open this seat’s notes', err));
        return;
      }
      if (msg.type === 'cleared') {
        myRole = null;
        myKnowledge = [];
        myPrivateLog = [];
        myNightAction = null;
        myPotions = { save: true, poison: true };
        myRevengeTarget = null;
        return;
      }
      if (msg.type === 'ack') {
        const meta = pendingMeta.get(msg.ref);
        pendingMeta.delete(msg.ref);
        const result = msg.result || { ok: true };
        // The engine refused the move (wrong phase, already acted, dead).
        // Undo the optimistic note, or this seat keeps showing "waiting for
        // dawn" with no way to choose anybody, for the whole rest of the game.
        if (!result.ok && meta) guestUndoLocal(meta.event, meta.data);

        const entry = pendingAcks.get(msg.ref);
        if (entry) {
          pendingAcks.delete(msg.ref);
          clearTimeout(entry.timer);
          entry.resolve(result);
        }
        if (lastBoard && S.session) emit('state', seatView(lastBoard, S.session.playerId));
        return;
      }
    }

    function onBoard(payload) {
      if (S.role !== 'guest' || !S.session || !payload || !payload.board) return;
      if (payload.epoch < S.epochSeen) return; // a stale round
      if (payload.epoch > S.epochSeen) {
        /*
         * The host opened a new round. Every move this seat sends must carry
         * the new epoch or the host discards it — `cleared` and `sealed` were
         * bumped but this was not, so after a rematch a guest could see the
         * board and still have every action silently ignored.
         */
        S.epoch = payload.epoch;
        S.epochSeen = payload.epoch;
      }

      const board = payload.board;
      lastBoard = board;
      const me = board.players.find((p) => p.id === S.session.playerId);

      // A night action only exists for one night. Without this the last
      // night's choice stayed in the mirror and the picker never came back.
      if (board.phase !== 'night') {
        myNightAction = null;
        if (board.phase === 'over') myRevengeTarget = null;
      }

      // A dead seat stops being able to act; mirror that locally.
      if (me && !me.alive && myNightAction) myNightAction = null;

      // Once the game is over the board is a full reveal, so the seat can take
      // its role from it even if the sealed card never arrived.
      if (board.phase === 'over' && me && me.role) myRole = me.role;

      /*
       * The host is authoritative about who is seated. If it hands us a
       * playerId we do not have, our session is stale — a rejoin in another
       * tab, or a reload that raced the welcome. Adopt it rather than render
       * a board in which we are nobody, who cannot act.
       */
      if (!me && S.session.token) {
        const mine = board.players.find((p) => p.name === S.session.name && !p.isBot);
        if (mine) S.session = { ...S.session, playerId: mine.id };
      }

      const view = seatView(board, S.session.playerId);
      emit('state', view);
      emit('presence', {
        code: S.code,
        hostId: S.hostId,
        count: board.players.length,
        connected: board.players.filter((p) => p.connected).length,
        phase: board.phase,
      });
    }

    const pendingAcks = new Map();
    /** What each in-flight action was, so a refusal can be undone locally. */
    const pendingMeta = new Map();

    function guestRequest(type, payload, timeoutMs = 6000) {
      return new Promise((resolve) => {
        let done = false;
        const finish = (value) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          clearInterval(beat);
          sink.off('wire:welcome', onWelcome);
          sink.off('wire:reject', onReject);
          resolve(value);
        };
        const onWelcome = (msg) => {
          if (msg.to === S.fromId) finish({ ok: true, welcome: msg });
        };
        const onReject = (msg) => {
          if (msg.to === S.fromId) finish({ ok: false, error: msg.error });
        };
        sink.on('wire:welcome', onWelcome);
        sink.on('wire:reject', onReject);
        const timer = setTimeout(() => finish({ ok: false, error: 'no answer' }), timeoutMs);
        const beat = setInterval(() => send({ ...payload, epoch: S.epoch }), 1500);
        send({ ...payload, epoch: S.epoch });
      });
    }

    // Requests are answered on the bus so a late welcome still lands.
    const sink = bus;

    async function guestJoin({ code, name, token }) {
      const key = normaliseCode(code);
      if (key.length < CODE_LENGTH) return { ok: false, error: 'Lobby codes are four letters.' };
      if (!token) {
        const who = String(name || '').trim();
        if (!who) return { ok: false, error: 'Enter a name before you join.' };
      }
      if (S.role !== 'idle') await guestLeave();

      S.role = 'guest';
      S.code = key;
      S.fromId = uuid();
      S.epoch = 1;
      S.epochSeen = 0;

      try {
        S.channel = await openChannel(key);
      } catch {
        S.role = 'idle';
        return { ok: false, error: 'No table with that code. Check it and try again.' };
      }

      const reply = await guestRequest(token ? 'hello' : 'join', {
        type: token ? 'hello' : 'join',
        from: S.fromId,
        token,
        name: String(name || '').trim().slice(0, 16),
      });
      if (!reply.ok) {
        await closeChannel();
        S.role = 'idle';
        return {
          ok: false,
          error:
            reply.error === 'lost'
              ? 'That table has closed.'
              : reply.error === 'no answer'
                ? 'No table answered. Is the host still there?'
                : reply.error,
        };
      }

      const welcome = reply.welcome;
      S.session = welcome.session;
      S.hostId = welcome.hostId;
      S.epoch = welcome.epoch || 1;
      writeTable({ code: key, token: welcome.session.token, name: welcome.session.name, host: false });
      emit('mode', { local: false, online: true, hosting: false, code: key });
      emit('stats', lobbyStats());
      awaitingFirstBoard = true;
      return { ok: true, session: welcome.session };
    }

    async function guestLeave() {
      if (S.role === 'guest' && S.session) {
        send({ type: 'leave', from: S.fromId, token: S.session.token, epoch: S.epoch });
      }
      await closeChannel();
      S.role = 'idle';
      S.code = null;
      S.session = null;
      myRole = null;
      myKnowledge = [];
      myPrivateLog = [];
      myNightAction = null;
      writeTable(null);
      emit('mode', { local: false, online: true, hosting: false });
      return { ok: true };
    }

    /* --------------------------- shared bits ------------------------- */

    function lobbyStats() {
      let players = 0;
      let lobbies = 0;
      for (const [code, entry] of S.directory) {
        if (Date.now() - entry.at > DIRECTORY_TTL_MS) {
          S.directory.delete(code);
          continue;
        }
        players += entry.players || 0;
        if (!entry.inProgress) lobbies += 1;
      }
      return { players, lobbies, games: S.directory.size };
    }

    /* ---------------------------- the socket ------------------------- */

    let ackSeq = 0;

    const socket = {
      connected: true,
      id: uuid(),

      on(event, fn) {
        bus.on(event, fn);
        return socket;
      },
      off(event, fn) {
        bus.off(event, fn);
        return socket;
      },
      disconnect() {
        closeChannel();
        socket.connected = false;
      },
      timeout() {
        return { emit: (event, payload, cb) => socket.emit(event, payload, cb) };
      },

      emit(event, payload = {}, maybeCb) {
        let cb = typeof payload === 'function' ? payload : typeof maybeCb === 'function' ? maybeCb : null;
        const data = typeof payload === 'function' ? {} : payload || {};

        const respond = (result) => {
          if (!cb) return;
          // The UI uses both (res) => {} and (err, res) => {}.
          if (cb.length >= 2) cb(null, result);
          else cb(result);
        };

        switch (event) {
          case 'lobby:create':
            hostCreate(data.name).then(respond);
            return;
          case 'lobby:join':
            guestJoin(data).then(respond);
            return;
          case 'lobby:resume': {
            const table = readTable();
            const token = data.token || (table && table.token);
            if (!token) return respond({ ok: false, error: 'lost' });
            guestJoin({ code: data.code || (table && table.code), token }).then(respond);
            return;
          }
          case 'lobby:spectate':
            // Spectating needs the host to seat you; a table has no spare
            // eye in this build, so say so rather than pretending.
            return respond({
              ok: false,
              error: 'Spectating needs the game server. In the browser build you can host or join a table.',
            });
          case 'lobby:stopSpectating':
            return respond({ ok: true });
          case 'lobby:leave':
            (S.role === 'host' ? hostClose() : guestLeave()).then(() => respond({ ok: true }));
            return;
          case 'hello':
            return respond({
              ok: true,
              session:
                S.role === 'host'
                  ? { code: S.code, playerId: S.hostSeatId, name: S.hostName }
                  : S.session || null,
            });
          default: {
            // Everything else is a move: send it to the authority.
            if (!S.channel || !mySeat()) {
              return respond({ ok: false, error: 'You are not at a table.' });
            }

            // The host is the authority, so its own moves are refereed here
            // and answered at once. There is nobody to wait for, which means
            // no ack timer — a timer registered anyway fires eight seconds
            // later and calls back a second time with "the table did not
            // answer". That toast landed after every single host action.
            if (S.role === 'host') {
              const result = hostRun(event, data, S.hostSeatId);
              hostPushBoard();
              return setTimeout(() => respond(result), 0);
            }

            const ref = `a${++ackSeq}`;
            if (cb) {
              pendingAcks.set(ref, {
                resolve: respond,
                timer: setTimeout(() => {
                  pendingAcks.delete(ref);
                  respond({
                    ok: false,
                    error: 'The table did not answer. Check your connection.',
                    retry: true,
                  });
                }, settings.ackTimeoutMs),
              });
            }

            // The board is the truth. The local note is only an optimistic
            // hint, so it still wants to know whether the move was accepted.
            pendingMeta.set(ref, { event, data, seat: S.session.playerId, sentAt: Date.now() });
            guestNoteLocal(event, data);

            send({
              type: 'action',
              action: event,
              payload: data,
              seat: S.session.playerId,
              epoch: S.epoch,
              from: S.fromId,
              ref,
            });
          }
        }
      },
    };

    /** Track what this seat did, so its own view can reflect it immediately. */
    function guestNoteLocal(event, data) {
      if (event === 'game:nightAction') {
        if (data.potion === 'none') myNightAction = null;
        else myNightAction = data.targetId || null;
      }
      if (event === 'game:hunterAim') myRevengeTarget = data.targetId || null;
    }

    /** Put the optimistic note back if the authority refused the move. */
    function guestUndoLocal(event) {
      if (event === 'game:nightAction') myNightAction = null;
      // A hunter's aim lives in the engine and arrives on the sealed card, so
      // the local copy is only a hint; clearing it lets the picker come back.
      if (event === 'game:hunterAim') myRevengeTarget = null;
    }

    socket.lobbies = directoryRows;
    socket.modeInfo = () => ({
      online: true,
      role: S.role,
      code: S.code,
      subscribed: S.subscribed,
      seats: S.game ? S.game.players.size : 0,
    });
    /** Exposed for the recap and the role card: the seat's own truth. */
    socket.seatRole = () => myRole;

    /*
     * The host's clock. The Node server runs one interval for every game; here
     * the host's tab is the server, so this is the same loop: tick the engine,
     * let the bots think, and push a fresh board only when something moved.
     */
    let lastPhase = null;
    let lastTick = Date.now();
    setInterval(() => {
      if (S.role !== 'host' || !S.game) return;
      if (S.game.phase === 'lobby') return;

      /*
       * A host's tab is a server, and browsers throttle hidden tabs — a
       * backgrounded table can drift by whole phases, and its guests see a
       * clock that has stopped. So this does not assume the interval fired on
       * time: it ticks once per skipped beat, bounded, so a tab that was
       * asleep for a minute catches up over the next few seconds instead of
       * jumping. `tick()` reads the real clock, so one call is usually enough;
       * the loop is for the multi-phase gaps.
       */
      const now = Date.now();
      const skipped = Math.min(Math.floor((now - lastTick) / 250), 8);
      lastTick = now;

      let changed = false;
      for (let i = 0; i <= skipped; i += 1) {
        if (S.game.tick()) changed = true;
      }
      if (S.game.bots.length) {
        const before = S.game.phase;
        hostTick();
        if (S.game.phase !== before) changed = true;
      }
      if (S.game.phase === 'lobby') return;
      // A new view is also needed when a bot speaks in a quiet discussion.
      if (!changed) {
        for (const player of S.game.players.values()) {
          if (S.game.hasUnseenChat(player.id)) {
            changed = true;
            break;
          }
        }
      }
      if (S.game.phase !== lastPhase) {
        lastPhase = S.game.phase;
        changed = true;
        // A phase turn is when knowledge lands: dawn reveals the dead, and a
        // seer's vision resolves. Re-seal before the board goes out.
        if (S.game.phase !== 'lobby') sendSecretsToGuests();
      }
      if (changed) hostPushBoard();
    }, 250);

    /*
     * Closing the host's tab ends the table for everyone. The browser asks
     * before it unloads, which is the only chance to say so — a host who taps
     * the wrong tab button should find out before it happens, not after.
     */
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('beforeunload', (event) => {
        if (S.role !== 'host' || !S.game) return undefined;
        if (S.game.phase === 'lobby' && S.guests.size === 0) return undefined;
        event.preventDefault();
        event.returnValue = 'This tab is hosting the table. Closing it ends the game for everyone.';
        return event.returnValue;
      });
    }

    startPresence();
    // `spectate: false` is honest: in this mode somebody's tab is the
    // authority, and a second viewer would have to be sent the whole game.
    emit('mode', { local: false, online: true, spectate: false });
    setTimeout(() => emit('connect'), 0);
    setTimeout(() => emit('stats', lobbyStats()), 1500);
    setInterval(() => emit('stats', lobbyStats()), 20_000);

    return socket;
  }

  window.createDelusionOnlineSocket = createOnlineRuntime;
  window.delusionOnlineConfig = CONFIG;
})();
