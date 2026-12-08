'use strict';

/**
 * Durable storage for live games.
 *
 * Games used to live only in an in-memory Map in server/index.js: after a
 * restart, a redeploy or a crash, every table waiting in a lobby simply
 * vanished and everyone's invite code went dead. This module writes a
 * snapshot of each game to Supabase Postgres so the server can rebuild its
 * tables on boot.
 *
 * The socket server stays the single authority. Supabase is used the way a
 * database should be here — as a place to put state — and never as the
 * transport for moves. Snapshots contain every seat's secret role, so both
 * tables are service-role only (see the delusion_lobby_persistence migration);
 * nothing is ever read by a browser.
 *
 * With no credentials configured this degrades to the old behaviour exactly:
 * no network calls, no startup delay, nothing to configure for local play.
 */

const SAVE_DEBOUNCE_MS = 400;

/* --------------------------- serialisation -------------------------- */

/**
 * A snapshot is the smallest thing that can rebuild a table: membership,
 * roles, phase and clock, plus the public history bots reason over. Socket ids
 * and connection flags are deliberately dropped — after a restart nobody is
 * connected until they resume with their token.
 */
function serializeGame(game) {
  return {
    code: game.code,
    hostId: game.hostId,
    phase: game.phase,
    day: game.day,
    winner: game.winner,
    phaseEndsAt: game.phaseEndsAt,
    phaseExtended: !!game.phaseExtended,
    createdAt: game.createdAt,
    customRoles: !!game.customRoles,
    settings: game.settings,
    players: [...game.players.values()].map((p) => ({
      id: p.id,
      token: p.token,
      name: p.name,
      alive: !!p.alive,
      role: p.role,
      roleRevealed: !!p.roleRevealed,
      knowledge: p.knowledge || [],
      nightAction: p.nightAction || null,
      vote: p.vote || null,
      bot: !!p.bot,
      claim: p.claim || null,
    })),
    chat: game.chat.slice(-80),
    claims: game.claims,
    accusations: game.accusations,
    history: game.history,
    lastNight: game.lastNight,
    lastVerdict: game.lastVerdict,
    lastSavedId: game.lastSavedId,
  };
}

/**
 * Rebuild a Game from a snapshot. Disconnected time starts at "now" so a
 * returning player gets the normal grace period to reload their tab rather
 * than being swept out on the first pass.
 */
function hydrateGame(snapshot, { Game, now = Date.now } = {}) {
  if (!snapshot || !snapshot.code) throw new Error('snapshot has no code');
  const game = new Game(snapshot.code);
  const at = now();

  game.createdAt = snapshot.createdAt || at;
  game.hostId = snapshot.hostId || null;
  game.phase = snapshot.phase || 'lobby';
  game.day = snapshot.day || 0;
  game.winner = snapshot.winner || null;
  game.phaseEndsAt = snapshot.phaseEndsAt || null;
  game.phaseExtended = !!snapshot.phaseExtended;
  game.customRoles = !!snapshot.customRoles;
  if (snapshot.settings) game.settings = { ...game.settings, ...snapshot.settings };

  for (const p of snapshot.players || []) {
    game.players.set(p.id, {
      id: p.id,
      token: p.token,
      name: p.name,
      socketId: null,
      connected: false,
      // Grace window for reconnects, as if they had just closed the tab.
      disconnectedAt: at,
      alive: p.alive !== false,
      role: p.role || null,
      roleRevealed: !!p.roleRevealed,
      knowledge: p.knowledge || [],
      nightAction: p.nightAction || null,
      vote: p.vote || null,
      disconnectedAtSet: true,
      bot: !!p.bot,
      claim: p.claim || null,
      botMemory: null,
    });
    if (p.bot) {
      const seat = game.players.get(p.id);
      seat.connected = true; // bots are always "in the room"
      seat.disconnectedAt = null;
    }
  }

  game.chat = Array.isArray(snapshot.chat) ? snapshot.chat : [];
  game.claims = Array.isArray(snapshot.claims) ? snapshot.claims : [];
  game.accusations = Array.isArray(snapshot.accusations) ? snapshot.accusations : [];
  game.history = Array.isArray(snapshot.history) ? snapshot.history : [];
  game.lastNight = snapshot.lastNight || null;
  game.lastVerdict = snapshot.lastVerdict || null;
  game.lastSavedId = snapshot.lastSavedId || null;
  game.chatSeen = new Map();
  return game;
}

/* ------------------------------ stores ------------------------------ */

class MemoryStore {
  constructor() {
    this.kind = 'memory';
    this.enabled = false;
  }

  track() {}

  forget() {}

  stats() {
    return { kind: this.kind, saved: 0, failures: 0, pending: 0, lastError: null };
  }

  async loadAll() {
    return [];
  }

  async flush() {}

  async heartbeat() {}
}

class SupabaseStore extends MemoryStore {
  constructor({ url, key, log = console.log, fetchImpl = globalThis.fetch }) {
    super();
    if (typeof fetchImpl !== 'function') throw new Error('fetch is not available');
    this.kind = 'supabase';
    this.enabled = true;
    this.url = String(url).replace(/\/+$/, '');
    this.key = key;
    this.log = log;
    this.fetch = fetchImpl;
    this.pending = new Map();
    this.removals = new Set();
    this.timer = null;
    this.saved = 0;
    this.failures = 0;
    this.lastError = null;
    this.inFlight = null;
  }

  headers(extra = {}) {
    return {
      apikey: this.key,
      Authorization: `Bearer ${this.key}`,
      'Content-Type': 'application/json',
      ...extra,
    };
  }

  async request(path, options = {}) {
    const res = await this.fetch(`${this.url}/rest/v1/${path}`, {
      ...options,
      headers: this.headers(options.headers),
    });
    if (!res.ok) {
      let detail = '';
      try {
        detail = await res.text();
      } catch {
        /* body already consumed or empty */
      }
      throw new Error(`supabase ${options.method || 'GET'} ${path} → ${res.status} ${detail.slice(0, 200)}`);
    }
    const text = await res.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  /** What the app calls: note that this game changed. Saves are coalesced. */
  track(game) {
    if (!this.enabled || !game || !game.code) return;
    this.pending.set(game.code, game);
    this.removals.delete(game.code);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch(() => {});
    }, SAVE_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  forget(code) {
    this.pending.delete(code);
    this.removals.add(code);
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush().catch(() => {});
    }, SAVE_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  async flush() {
    if (!this.enabled) return;
    if (this.inFlight) return this.inFlight;

    const saves = [...this.pending.entries()];
    const removals = [...this.removals];
    this.pending.clear();
    this.removals.clear();

    this.inFlight = (async () => {
      for (const code of removals) {
        try {
          await this.request(`delusion_games?code=eq.${encodeURIComponent(code)}`, { method: 'DELETE' });
        } catch (err) {
          this.noteFailure(err);
        }
      }

      if (saves.length) {
        const rows = saves.map(([code, game]) => {
          const snapshot = serializeGame(game);
          return {
            code,
            phase: game.phase,
            players: game.players.size,
            updated_at: new Date().toISOString(),
            snapshot,
          };
        });
        try {
          await this.request('delusion_games', {
            method: 'POST',
            headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
            body: JSON.stringify(rows),
          });
          this.saved += rows.length;
        } catch (err) {
          this.noteFailure(err);
          // Keep the work: a short database blip must not silently lose a table.
          for (const [code, game] of saves) {
            if (!this.pending.has(code) && !this.removals.has(code)) this.pending.set(code, game);
          }
        }
      }
    })().finally(() => {
      this.inFlight = null;
    });

    return this.inFlight;
  }

  noteFailure(err) {
    this.failures += 1;
    this.lastError = err.message;
    // One line per distinct problem, not per save tick.
    if (this.failures === 1 || this.failures % 20 === 0) {
      this.log(`[store] persistence failed (${this.failures}×): ${err.message}`);
    }
  }

  /** Every game the server should adopt on boot. */
  async loadAll() {
    if (!this.enabled) return [];
    try {
      const rows = await this.request(
        'delusion_games?expires_at=gt.now()&select=code,phase,updated_at,snapshot&order=updated_at.desc&limit=200'
      );
      return Array.isArray(rows) ? rows : [];
    } catch (err) {
      this.noteFailure(err);
      return [];
    }
  }

  async heartbeat({ instance, games }) {
    if (!this.enabled) return;
    try {
      await this.request('delusion_server_state', {
        method: 'POST',
        headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify([{ id: 'main', instance, games, last_seen: new Date().toISOString() }]),
      });
    } catch (err) {
      this.noteFailure(err);
    }
  }

  stats() {
    return {
      kind: this.kind,
      saved: this.saved,
      failures: this.failures,
      pending: this.pending.size,
      lastError: this.lastError,
    };
  }
}

/**
 * Pick a backend from the environment. Server-only credentials: never give
 * this key to the browser, it can read every seat's role.
 */
function createStore(env = process.env, { fetchImpl, log = console.log } = {}) {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_KEY;
  if (!url || !key) {
    if (env.REQUIRE_PERSISTENCE === '1') {
      throw new Error(
        'REQUIRE_PERSISTENCE=1 but SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY are not set'
      );
    }
    return new MemoryStore();
  }
  return new SupabaseStore({ url, key, log, fetchImpl });
}

module.exports = {
  createStore,
  hydrateGame,
  serializeGame,
  MemoryStore,
  SupabaseStore,
  SAVE_DEBOUNCE_MS,
};
