/* ==================================================================
   Delusion — client
   ================================================================== */
(() => {
  'use strict';

  const socket = io();
  const $ = (sel, root = document) => root.querySelector(sel);
  const app = $('#app');
  const STORE = 'delusion.session.v1';
  const NAME_KEY = 'delusion.name';

  const S = {
    session: loadSession(),
    // The static build flips this on: a table with no server has no lobby to
    // invite anyone to, so invite affordances are hidden.
    localMode: false,
    view: null,
    drafts: {},
    ready: false,
    connected: false,
    // When the current view arrived, and how far this browser's clock drifts
    // from the game's. Both feed the countdown.
    viewReceivedAt: 0,
    clockOffset: 0,
    revealAck: false,
    lastPhase: null,
    lastRole: null,
    stats: { players: 0, lobbies: 0 },
    // Open tables from GET /api/lobbies. Null until the first fetch resolves,
    // so the UI can tell "still loading" from "nobody is playing".
    lobbies: null,
    lobbiesError: null,
    // Set by the transport's mode event: who is running the engine here.
    hosting: false,
    tableCode: null,
    // Set by the transport: can this build show a live table to a stranger?
    canSpectate: false,
    // Reconnect: how many times we have retried, and when the socket last
    // dropped. A seat is never lost on a brief disconnect — the server holds
    // it for a grace period and we resume with the stored token.
    // The home-page error lives in state, not just in the DOM: the lobby
    // browser re-renders this screen, and a message written straight into the
    // element was silently wiped by the next paint.
    homeError: '',
    reconnecting: false,
    reconnectAttempts: 0,
    disconnectedAt: 0,
  };

  /* ------------------------------ helpers ------------------------- */

  function loadSession() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORE) || 'null');
      return raw && raw.code && raw.token ? raw : null;
    } catch {
      return null;
    }
  }

  function saveSession(session) {
    S.session = session;
    try {
      if (session) localStorage.setItem(STORE, JSON.stringify(session));
      else localStorage.removeItem(STORE);
    } catch {
      /* private mode */
    }
  }

  /**
   * Role guide entries come across the wire, and a name can be missing for a
   * role this build does not know (a newer host, a stale cached bundle). Read
   * it defensively: one unknown role should cost that line, not the render.
   */
  const roleInfo = (guide, role) =>
    (guide && role && guide[role]) || { name: String(role || 'Unknown'), team: 'village', tagline: '', description: '' };

  const esc = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    })[ch]);

  const initial = (name) => (String(name || '?').trim()[0] || '?').toUpperCase();

  function toast(message, tone = 'info', duration = 3400) {
    if (!message) return;
    const host = $('#toasts');
    const el = document.createElement('div');
    el.className = 'toast';
    el.dataset.tone = tone;
    el.textContent = message;
    host.appendChild(el);
    setTimeout(() => {
      el.classList.add('is-out');
      setTimeout(() => el.remove(), 320);
    }, duration);
  }

  async function call(event, payload = {}) {
    return new Promise((resolve) => {
      socket.timeout(8000).emit(event, payload, (err, res) => {
        if (err) {
          toast('The table did not answer. Check your connection.', 'error');
          return resolve({ ok: false });
        }
        // A missing acknowledgement is not a refusal. The authority may well
        // have applied the move and had only the reply dropped, so a guest is
        // told the truth ("still waiting") rather than "that did not work".
        if (res && res.error) {
          if (res.retry) toast('The table is slow to answer. Your move may still land.', 'info');
          else toast(res.error, 'error');
          return resolve(res);
        }
        resolve(res || { ok: true });
      });
    });
  }

  const ICONS = {
    villager: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 12.4a3.6 3.6 0 1 0 0-7.2 3.6 3.6 0 0 0 0 7.2Z" stroke="currentColor" stroke-width="1.6"/><path d="M4.5 20.2c.6-3.4 3.7-5.6 7.5-5.6s6.9 2.2 7.5 5.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`,
    doctor: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3.2 5 6.1v5.6c0 4 2.9 7.2 7 9.1 4.1-1.9 7-5.1 7-9.1V6.1L12 3.2Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M12 8.6v6.2M8.9 11.7h6.2" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>`,
    seer: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2.6 12S6 5.8 12 5.8 21.4 12 21.4 12 18 18.2 12 18.2 2.6 12 2.6 12Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="1.1" fill="currentColor"/></svg>`,
    werewolf: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 21.2c-4.7 0-8.4-3.3-8.4-7.4 0-1.4.4-2.7 1.2-3.7l-1-4 3.7 1.7A8.7 8.7 0 0 1 12 6.6c1.6 0 3.1.4 4.5 1.2l3.7-1.7-1 4c.8 1 1.2 2.3 1.2 3.7 0 4.1-3.7 7.4-8.4 7.4Z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="9.4" cy="12.1" r="1.15" fill="currentColor"/><circle cx="14.6" cy="12.1" r="1.15" fill="currentColor"/><path d="M9.8 15.6c.6.8 1.3 1.2 2.2 1.2s1.6-.4 2.2-1.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
    hunter: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 20 9.5 14.5M14 3.8l6.2 6.2-2.6 2.6-6.2-6.2z" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="12" cy="12" r="6.6" stroke="currentColor" stroke-width="1.4" stroke-dasharray="1.6 2.4"/><circle cx="12" cy="12" r="1.1" fill="currentColor"/></svg>`,
    witch: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M9.4 3.6h5.2M10.2 3.6v3.1L6.4 13a5.6 5.6 0 1 0 11.2 0l-3.8-6.3V3.6" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7.6 15.2c1.6 1.2 3 1.2 4.4 0s2.8-1.2 4.4 0" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="12" cy="9.4" r=".9" fill="currentColor"/></svg>`,
    jester: `<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M6 10.4c0-3.4 2.7-6.1 6-6.1s6 2.7 6 6.1" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M6 10.4c-1.6-.5-3 .6-3 2.1 0 1.4 1.1 2.4 2.5 2.4M18 10.4c1.6-.5 3 .6 3 2.1 0 1.4-1.1 2.4-2.5 2.4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><path d="M6.2 10.6c0 4 2.6 7.2 5.8 7.2s5.8-3.2 5.8-7.2" stroke="currentColor" stroke-width="1.5"/><circle cx="9.8" cy="13.2" r="1" fill="currentColor"/><circle cx="14.2" cy="13.2" r="1" fill="currentColor"/><path d="M9.6 16.4c1.5 1 3.3 1 4.8 0" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>`,
  };

  const roleIcon = (role) => ICONS[role] || ICONS.villager;
  const ROLE_ORDER = ['werewolf', 'seer', 'doctor', 'hunter', 'witch', 'jester', 'villager'];

  /* ------------------------- phase presentation ------------------- */

  const PHASES = {
    lobby: { label: 'Lobby', note: 'Waiting for players' },
    reveal: { label: 'The deal', note: 'Learn your role' },
    night: { label: 'Night', note: 'The village sleeps' },
    dawn: { label: 'Dawn', note: 'The village wakes' },
    discuss: { label: 'Discussion', note: 'Accuse, defend, decide' },
    vote: { label: 'The vote', note: 'Choose who leaves' },
    verdict: { label: 'Verdict', note: 'The village has spoken' },
    over: { label: 'Game over', note: 'The end' },
  };

  /* ------------------------------ render -------------------------- */

  /**
   * A visible connection state. Silently losing the socket used to look like
   * the game freezing; now the table says what is happening and for how long.
   */
  function connectionHTML() {
    if (S.reconnecting) {
      const secs = S.disconnectedAt ? Math.round((Date.now() - S.disconnectedAt) / 1000) : 0;
      return `<div class="conn conn--lost" role="status">
        <span class="conn__dot"></span>
        <b>Reconnecting…</b>
        <span>${secs < 50 ? 'Holding your seat.' : 'Your seat is still yours for a little longer.'}</span>
      </div>`;
    }
    if (!S.connected) return '';
    return '';
  }

  function render() {
    const active = document.activeElement;
    const focusId = active && active.id ? active.id : null;
    const selStart = active && 'selectionStart' in active ? active.selectionStart : null;
    const selEnd = active && 'selectionEnd' in active ? active.selectionEnd : null;

    document.querySelectorAll('#app input').forEach((input) => {
      if (input.id) S.drafts[input.id] = input.value;
    });

    document.body.dataset.phase = S.view ? S.view.phase : 'home';

    let html = '';
    if (!S.view) html = homeHTML();
    else if (S.view.phase === 'lobby') html = lobbyHTML(S.view);
    else {
      /*
       * The game screen is the one place a bad value can take the whole page
       * with it: the board, the chat and the overlay are all built from state
       * that arrives over the wire. If anything in it throws, keep the seat and
       * show what is known rather than a blank document — a blank page during
       * the day looks like the game died, and the player has no way to tell a
       * rendering fault from a lost connection.
       */
      try {
        html = gameHTML(S.view);
      } catch (error) {
        console.error('[delusion] the game screen failed to render', error);
        html = fallbackHTML(S.view, error);
        if (!S.renderFailed) {
          S.renderFailed = true;
          toast('Something went wrong drawing the table. Your seat is safe — refreshing will rejoin.', 'error', 8000);
        }
      }
    }

    app.innerHTML = connectionHTML() + html;
    restoreInputs();
    renderOverlays();

    if (focusId) {
      const el = document.getElementById(focusId);
      if (el && typeof el.focus === 'function') {
        el.focus({ preventScroll: true });
        try {
          if (selStart !== null && el.setSelectionRange) el.setSelectionRange(selStart, selEnd);
        } catch {
          /* not a text input */
        }
      }
    }

    scrollChats();
    updateStats();
  }

  /**
   * The minimum that keeps a seat playable when the full screen cannot draw:
   * the phase, the clock, the seats, and the chat. Deliberately plain HTML so
   * it cannot fail the same way the thing that just failed did.
   */
  function fallbackHTML(view, error) {
    const seats = (view.players || [])
      .map(
        (p) =>
          `<li>${esc(p.name)}${p.alive ? '' : ' · dead'}${p.isYou ? ' · you' : ''}${
            p.role ? ` · ${esc(p.role)}` : ''
          }</li>`
      )
      .join('');
    return `<section class="game game--fallback">
      <header class="game-head">
        <h1>The table</h1>
        <span class="phase-badge">${esc(view.phase)}</span>
      </header>
      <p class="prompt-text">This screen could not draw itself just now. Your seat is still held, and the rest of the table is unaffected.</p>
      <p class="prompt-note">${esc(String((error && error.message) || 'Unknown error').slice(0, 160))}</p>
      <ul class="fallback-seats">${seats}</ul>
      <div class="chat-scroll">${chatHTML(view.chat || [], view.you?.id)}</div>
      <button class="btn btn--secondary" data-act="leave" type="button">Leave table</button>
    </section>`;
  }

  function restoreInputs() {
    const nameField = $('#homeName');
    if (nameField) {
      const cached = S.drafts.homeName ?? localStorage.getItem(NAME_KEY) ?? '';
      nameField.value = cached;
      S.drafts.homeName = cached;
    }
    const joinCode = $('#joinCode');
    if (joinCode) joinCode.value = (S.drafts.joinCode || '').toUpperCase();
    for (const id of ['lobbyChatInput', 'gameChatInput']) {
      const el = document.getElementById(id);
      if (el) el.value = S.drafts[id] || '';
    }
  }

  function scrollChats() {
    document.querySelectorAll('.chat-scroll').forEach((box) => {
      if (box.dataset.scrolled === 'away') return;
      box.scrollTop = box.scrollHeight;
    });
  }

  function updateStats() {
    const text = $('#liveStatsText');
    if (!text) return;
    const { players, lobbies } = S.stats;
    text.textContent = players > 0 ? `${players} online · ${lobbies} ${lobbies === 1 ? 'lobby' : 'lobbies'}` : 'No one online yet';
  }

  /* ------------------------------- home --------------------------- */

  /**
   * The lobby browser. Static hosting has no /api/lobbies, so a failed fetch
   * is the normal case there and simply hides the panel.
   */
  async function loadLobbies() {
    // Solo play has no shared tables to list.
    if (S.localMode) {
      S.lobbies = [];
      return;
    }
    try {
      // The browser-hosted build knows its own directory; the Node server
      // answers over HTTP. Same shape either way.
      if (typeof socket.lobbies === 'function') {
        const data = socket.lobbies();
        S.lobbies = Array.isArray(data.lobbies) ? data.lobbies : [];
        S.lobbiesError = null;
      } else {
        const res = await fetch('/api/lobbies', { headers: { accept: 'application/json' } });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        S.lobbies = Array.isArray(data.lobbies) ? data.lobbies : [];
        S.lobbiesError = null;
      }
    } catch (err) {
      S.lobbies = [];
      S.lobbiesError = err.message;
    }
    if (!S.view) render();
  }

  function lobbiesHTML() {
    if (S.localMode) return '';
    if (S.lobbies === null) {
      return `<section class="browser" aria-busy="true">
        <div class="browser__head"><h2>Open tables</h2><span class="hint">Looking…</span></div>
      </section>`;
    }
    const open = S.lobbies.filter((l) => !l.inProgress);
    const live = S.lobbies.filter((l) => l.inProgress);

    const row = (lobby) => `
      <li class="browser__row" data-lobby="${esc(lobby.code)}">
        <span class="browser__code">${esc(lobby.code)}</span>
        <span class="browser__who">
          <b>${esc(lobby.host)}</b>
          <span>${lobby.humans} ${lobby.humans === 1 ? 'human' : 'humans'} · ${
            lobby.players
          }/${lobby.maxPlayers} seated</span>
        </span>
        ${
          lobby.inProgress
            ? S.canSpectate
              ? `<button class="btn btn--ghost btn--xs" data-act="spectate" data-code="${esc(
                  lobby.code
                )}" type="button">Watch</button>`
              : `<span class="hint" title="A table hosted in a browser has no spare view to watch from.">In play</span>`
            : `<button class="btn btn--secondary btn--xs" data-act="browse-join" data-code="${esc(
                lobby.code
              )}" type="button">Join</button>`
        }
      </li>`;

    const body =
      S.lobbies.length === 0
        ? `<p class="browser__empty">${
            S.lobbiesError
              ? 'Could not reach the lobby directory. Check your connection and refresh.'
              : 'Nobody has a table open. Create one and it will appear here.'
          }</p>`
        : `<ul class="browser__list">
             ${live.length ? open.map(row).join('') + live.map(row).join('') : open.map(row).join('')}
           </ul>`;

    return `<section class="browser">
      <div class="browser__head">
        <h2>Open tables</h2>
        <button class="btn btn--ghost btn--xs" data-act="refresh-lobbies" type="button">Refresh</button>
      </div>
      ${body}
    </section>`;
  }

  function homeHTML() {
    const roles = [
      ['villager', 'Trust your instincts.', 'village'],
      ['seer', 'One truth each night.', 'village'],
      ['hunter', 'Takes one with them.', 'village'],
      ['witch', 'One save, one poison.', 'village'],
      ['werewolf', 'Hide in plain sight.', 'werewolf'],
      ['jester', 'Wants your vote.', 'jester'],
    ];
    return `
      <section class="home">
        <div class="home__hero">
          <p class="eyebrow"><span class="dot dot--amber"></span> Real-time social deduction</p>
          <h1 class="hero-title">The village is quiet.<br /><em>Something is not.</em></h1>
          <p class="hero-sub">
            Werewolves hide among villagers, taking one life a night. Talk, accuse and vote
            before they outnumber them. Five to sixteen players — no downloads, no accounts,
            and one of these browsers runs the table.
          </p>

          <div class="hero-actions">
            <div class="field field--inline">
              <label class="field__label" for="homeName">Your name</label>
              <input class="input input--lg" id="homeName" maxlength="16" placeholder="e.g. Morgan" autocomplete="nickname" />
            </div>
            <button class="btn btn--primary btn--lg" data-act="create" type="button">
              Create a lobby
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-5-6 6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
            </button>
          </div>
          <button class="quickplay" data-act="solo" type="button">
            <span class="quickplay__icon">
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="4" y="7" width="16" height="12" rx="4" stroke="currentColor" stroke-width="1.6"/><path d="M12 3.5v3M9 13h6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
            </span>
            <span>
              <b>Play solo against bots</b>
              <span>Works offline. Five seats, four bots that reason, accuse and vote.</span>
            </span>
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" class="quickplay__arrow"><path d="M5 12h14m-5-6 6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>

          <form class="join-row" id="joinForm" autocomplete="off">
            <div class="field">
              <label class="field__label" for="joinCode">Or join with a code</label>
              <input class="input input--code" id="joinCode" maxlength="4" placeholder="ABCD" spellcheck="false" inputmode="latin" autocapitalize="characters" />
            </div>
            <button class="btn btn--secondary" type="submit">Join lobby</button>
          </form>
          <p class="form-error" id="homeError" role="alert"${S.homeError ? '' : ' hidden'}>${esc(
            S.homeError
          )}</p>
        </div>

        <aside class="home__panel">
          <div class="panel-heading">
            <h2>The cast</h2>
            <p>Seven roles, three goals.</p>
          </div>
          <ul class="role-strip">
            ${roles
              .map(
                ([role, tease, team]) => `
              <li class="${team === 'werewolf' ? 'is-wolf' : ''}">
                <span class="emblem" data-role="${role}">${roleIcon(role)}</span>
                <span>
                  <span class="role-name">${role.charAt(0).toUpperCase() + role.slice(1)}</span><br />
                  <span class="role-tease">${tease}</span>
                </span>
                <span class="role-team">${team === 'werewolf' ? 'Wolves' : 'Village'}</span>
              </li>`
              )
              .join('')}
          </ul>
          <div class="faction-row">
            <div class="faction faction--village">
              <span class="faction__label">Village</span>
              <span class="faction__goal">Survive the night. Find the wolves.</span>
            </div>
            <div class="faction faction--wolf">
              <span class="faction__label">Werewolves</span>
              <span class="faction__goal">Outnumber them. Leave no witnesses.</span>
            </div>
          </div>
        </aside>

        ${lobbiesHTML()}

        <section class="steps">
          <article class="step"><span class="step__num">01</span><h3>Gather</h3><p>Share a four-letter code. Everyone joins from a browser — phone or desktop.</p></article>
          <article class="step"><span class="step__num">02</span><h3>Deal</h3><p>Roles stay secret. The wolves learn their pack; the village learns nothing.</p></article>
          <article class="step"><span class="step__num">03</span><h3>Hunt</h3><p>Night actions resolve at dawn. The dead are revealed — the killer is not.</p></article>
          <article class="step"><span class="step__num">04</span><h3>Decide</h3><p>Argue by day, then vote someone out. Ties spare everyone. Wolves win on numbers.</p></article>
        </section>
      </section>`;
  }

  /* ------------------------------ seats --------------------------- */

  function seatHTML(player, opts = {}) {
    const {
      me = false,
      targetable = false,
      selected = false,
      cta = '',
      showVotes = false,
      voteTotal = 0,
      roleGuide = {},
    } = opts;

    const tags = [];
    if (me) tags.push('<span class="tag tag--you">You</span>');
    if (player.isBot) tags.push('<span class="tag tag--bot">Bot</span>');
    if (player.isHost) tags.push('<span class="tag tag--host">Host</span>');
    if (!player.alive) tags.push('<span class="tag tag--dead">Dead</span>');
    if (!player.connected) tags.push('<span class="tag">Away</span>');

    const roleChip = player.role
      ? `<span class="seat__role" data-team="${roleGuide[player.role]?.team || 'village'}">${esc(
          roleGuide[player.role]?.name || player.role
        )}</span>`
      : '';

    const voteBar =
      showVotes && player.votes > 0
        ? `<div class="seat__vote-bar"><span class="vote-bar"><span style="width:${Math.round(
            (player.votes / Math.max(voteTotal, 1)) * 100
          )}%"></span></span></div>`
        : '';

    return `
      <li class="seat ${me ? 'is-you' : ''} ${!player.alive ? 'is-dead' : ''} ${
        !player.connected ? 'is-away' : ''
      } ${player.isWolf && player.role ? 'is-wolf' : ''} ${targetable ? 'is-targetable' : ''} ${
        selected ? 'is-selected' : ''
      }" ${targetable ? `data-target="${player.id}" role="button" tabindex="0"` : ''}>
        <span class="seat__avatar" aria-hidden="true">${initial(player.name)}</span>
        <span class="seat__body">
          <span class="seat__name">${esc(player.name)} ${roleChip}</span>
          <span class="seat__meta">
            <span class="seat__tags">${tags.join('')}</span>
            ${player.hasVoted && !showVotes ? '<span class="tag tag--ready">Voted</span>' : ''}
            ${player.hasActed ? '<span class="tag tag--ready">Ready</span>' : ''}
          </span>
          ${voteBar}
        </span>
        <span class="seat__tags">
          ${player.votes > 0 ? `<span class="seat__votes">${player.votes}<span class="vote-dots">${'<i></i>'.repeat(
            Math.min(player.votes, 4)
          )}</span></span>` : ''}
          ${targetable ? `<span class="seat__cta">${esc(cta || 'Choose')}</span>` : ''}
        </span>
      </li>`;
  }

  function chatHTML(messages, meId) {
    if (!messages.length) {
      return `<p class="chat-empty">No chatter yet. Break the ice.</p>`;
    }
    return messages
      .map(
        (m) => `
      <div class="chat-msg ${m.playerId === meId ? 'is-you' : ''}">
        <span class="chat-msg__who">${esc(m.name)}${
          m.kind === 'claim'
            ? ' <span class="chat-msg__tag">claim</span>'
            : m.kind === 'clear'
              ? ' <span class="chat-msg__tag chat-msg__tag--clear">clear</span>'
              : m.kind === 'accuse'
                ? ' <span class="chat-msg__tag chat-msg__tag--warn">accuses</span>'
                : ''
        }</span>
        <span class="chat-msg__text">${esc(m.text)}</span>
      </div>`
      )
      .join('');
  }

  function logHTML(log) {
    if (!log || !log.length) return '<p class="log-empty">The story has not begun.</p>';
    return log
      .slice()
      .reverse()
      .map((item) => `<li class="log-item" data-type="${esc(item.type)}">${esc(item.text)}</li>`)
      .join('');
  }

  /* ------------------------------ lobby --------------------------- */

  const ROLE_COPY = {
    werewolf: 'Kills one player each night. Knows the pack.',
    seer: 'Learns one player’s true nature each night.',
    doctor: 'Protects one player from the wolves each night.',
    hunter: 'Takes one player with them when they die.',
    witch: 'One save, one poison — each usable once.',
    jester: 'Wins by getting themselves voted out.',
    villager: 'No power. Only instinct, argument and the vote.',
  };

  function lobbyHTML(view) {
    const isHost = view.you && view.you.id === view.hostId;
    const count = view.players.length;
    const need = Math.max(0, 5 - count);
    const plan = view.rolePlan;
    const canStart = count >= 5 && view.settings.werewolf >= 1;
    const botCount = view.players.filter((p) => p.isBot).length;

    const stepper = (key, value, min, max, label) => `
      <div class="stepper" role="group" aria-label="${label}">
        <button type="button" data-act="settings" data-key="${key}" data-delta="-1" ${
          !isHost || value <= min ? 'disabled' : ''
        } aria-label="Fewer ${label}">−</button>
        <output>${value}</output>
        <button type="button" data-act="settings" data-key="${key}" data-delta="1" ${
          !isHost || value >= max ? 'disabled' : ''
        } aria-label="More ${label}">+</button>
      </div>`;

    const ROLE_MAX = { werewolf: 6, seer: 3, doctor: 3, hunter: 2, witch: 2, jester: 1 };
    const configRows = ROLE_ORDER.map((role) => {
      const guide = view.roleGuide[role];
      const max = ROLE_MAX[role] || 3;
      const editable = role !== 'villager';
      return `
        <div class="config-row">
          <span class="emblem" data-role="${role}">${roleIcon(role)}</span>
          <span>
            <span class="role-name">${esc(guide.name)}</span><br />
            <span class="role-desc">${esc(ROLE_COPY[role])}</span>
          </span>
          ${
            editable
              ? stepper(role, view.settings[role], role === 'werewolf' ? 1 : 0, max, guide.name)
              : `<span class="chip">Fills the rest</span>`
          }
        </div>`;
    }).join('');

    return `
      <section class="game">
        <div class="game__head">
          <div>
            <p class="eyebrow"><span class="dot dot--mint"></span> Lobby <span class="sep">·</span> <span>${
              need > 0 ? `${need} more to begin` : 'Ready when you are'
            }</span></p>
            <h1 class="game__title">Make your introductions.</h1>
          </div>
          <div class="code-block">
            ${
              S.localMode
                ? `<span class="code-block__label">Table</span>
            <div class="code-block__value">
              <strong>Solo</strong>
            </div>`
                : `<span class="code-block__label">Lobby code</span>
            <div class="code-block__value">
              <strong id="lobbyCode">${esc(view.code)}</strong>
              <button class="icon-btn" data-act="copy-code" type="button" title="Copy code" aria-label="Copy code">
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5" stroke="currentColor" stroke-width="1.7"/><path d="M15 6.5A2.5 2.5 0 0 0 12.5 4H6a2 2 0 0 0-2 2v6.5A2.5 2.5 0 0 0 6.5 15" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
              </button>
            </div>`
            }
            ${
              // A static host has no shared lobby to invite anyone to.
              S.localMode
                ? '<span class="hint">Solo table — no invite needed</span>'
                : '<button class="btn btn--ghost btn--xs" data-act="copy-link" type="button">Copy invite link</button>'
            }
          </div>
        </div>

        <div class="game__grid">
          <section class="card card--seats">
            <header class="card__head">
              <h2>Players <span class="count">${count}</span></h2>
              <span class="hint">${
                botCount ? `${botCount} bot${botCount === 1 ? '' : 's'} · ` : ''
              }${view.players.filter((p) => p.connected).length} connected</span>
              ${
                S.hosting
                  ? '<span class="hint hint--host">This tab is hosting the table — it has to stay open.</span>'
                  : ''
              }
            </header>
            <ul class="seat-list">
              ${view.players.map((p) => seatHTML(p, { me: p.isYou })).join('')}
              ${need > 0
                ? `<li class="seat" style="opacity:.5;border-style:dashed;background:transparent">
                     <span class="seat__avatar" style="background:rgba(255,255,255,.06);color:#6c7a96;border-color:var(--line)">+</span>
                     <span class="seat__body">
                       <span class="seat__name">Waiting for ${need} more ${need === 1 ? 'player' : 'players'}</span>
                       <span class="seat__meta">Share the code ${esc(view.code)} — five players minimum</span>
                     </span>
                   </li>`
                : ''}
            </ul>
            <div class="lobby-actions">
              ${
                isHost
                  ? `<button class="btn btn--primary" data-act="start" type="button" ${canStart ? '' : 'disabled'}>
                       ${canStart ? 'Deal the roles' : `Need ${need} more`}
                     </button>
                     <button class="btn btn--secondary" data-act="add-bots" type="button" ${
                       count >= view.settings.maxPlayers ? 'disabled' : ''
                     }>
                       <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 5v14M5 12h14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
                       Add bots
                     </button>
                     ${
                       botCount
                         ? `<button class="btn btn--ghost" data-act="remove-bot" type="button">Remove a bot</button>`
                         : ''
                     }
                     <button class="btn btn--ghost" data-act="fill-bots" type="button" ${
                       count >= 5 ? 'disabled' : ''
                     }>Solo game (fill to 5)</button>
                     <button class="btn btn--ghost" data-act="leave" type="button">Close lobby</button>
                     <span class="hint">You are the host. Add bots to play alone, or share the code and play with people — bots fill any empty seats.</span>`
                  : `<span class="hint" style="order:0;flex:1">Waiting for the host to deal the roles…</span>
                     <button class="btn btn--ghost" data-act="leave" type="button">Leave lobby</button>`
              }
            </div>
          </section>

          <section class="card card--config">
            <header class="card__head">
              <h2>Role setup</h2>
              <span class="hint">${isHost ? 'Adjust to taste' : 'Set by the host'}</span>
            </header>
            <div class="role-config ${isHost ? '' : 'is-locked'}">${configRows}</div>
            <div class="role-plan">
              <span class="chip chip--wolf">Werewolves <b>${plan.werewolf}</b></span>
              <span class="chip chip--village">Village <b>${
                plan.villager + plan.seer + plan.doctor + plan.hunter + plan.witch
              }</b></span>
              ${plan.seer ? `<span class="chip">Seers <b>${plan.seer}</b></span>` : ''}
              ${plan.doctor ? `<span class="chip">Doctors <b>${plan.doctor}</b></span>` : ''}
              ${plan.hunter ? `<span class="chip">Hunters <b>${plan.hunter}</b></span>` : ''}
              ${plan.witch ? `<span class="chip">Witches <b>${plan.witch}</b></span>` : ''}
              ${plan.jester ? `<span class="chip chip--jester">Jesters <b>${plan.jester}</b></span>` : ''}
              <span class="chip">${count} of ${view.settings.maxPlayers} seats</span>
            </div>
            ${
              plan.villager === 0 && count > 0
                ? `<p class="hint" style="margin-top:12px;color:var(--danger)">No plain villagers with this setup — every player has a special role.</p>`
                : ''
            }
          </section>

          <section class="card card--chat">
            <header class="card__head"><h2>Table talk</h2><span class="hint">Pre-game</span></header>
            <div class="chat-scroll" id="lobbyChat">${chatHTML(view.chat, view.you?.id)}</div>
            <form class="chat-form" data-act="chat" data-channel="lobby">
              <input class="input" id="lobbyChatInput" maxlength="240" placeholder="Say something…" autocomplete="off" />
              <button class="btn btn--primary btn--sm" type="submit">Send</button>
            </form>
          </section>
        </div>
      </section>`;
  }

  /* ------------------------------- game --------------------------- */

  /**
   * Where the game clock has got to. `serverNow` is a snapshot taken when the
   * view was built, so on its own it never advances — the countdown has to add
   * the time that has passed since that message arrived. We also subtract the
   * one-off error we saw between the server's clock and this browser's, so the
   * deadline is right even when the two machines disagree.
   */
  function gameNow() {
    /*
     * An estimate of the authority's clock, in the authority's units.
     *
     * `serverNow` is the moment the view was built, so the current server time
     * is that stamp plus however long ago it arrived. `clockOffset` is
     * `serverNow - Date.now()` sampled when the phase changed: positive when
     * the server is ahead of this machine. Adding it converts a local reading
     * into a server one — subtracting it (as this did) doubles the error
     * instead of cancelling it.
     *
     * In the host's own tab the two clocks are the same clock, so the offset
     * is ~0 and the old sign was invisible; the countdown still ran at the
     * wrong rate whenever a tick was late, which is what made it look like it
     * was stalling. On a guest whose clock is off it was simply wrong.
     */
    const view = S.view;
    if (!view || !view.serverNow) return Date.now();
    const age = S.viewReceivedAt ? Date.now() - S.viewReceivedAt : 0;
    return view.serverNow + Math.max(0, age);
  }

  /** Local time, corrected onto the authority's clock. */
  function serverNow() {
    return Date.now() + (S.clockOffset || 0);
  }

  function timeLeft(view) {
    if (!view || !view.phaseEndsAt) return null;
    return Math.max(0, view.phaseEndsAt - gameNow());
  }

  function bannerFor(view) {
    const me = view.you;
    if (!me) return null;
    if (!me.alive) {
      return { tone: 'calm', text: 'You are dead. You may watch, but the living cannot hear you.' };
    }
    switch (view.phase) {
      case 'night':
        if (me.role === 'werewolf') return { tone: 'wolf', text: 'Night. Your pack is awake — choose a victim together.' };
        if (me.role === 'doctor') return { tone: 'calm', text: 'Night. Choose someone to protect.' };
        if (me.role === 'seer') return { tone: 'calm', text: 'Night. Look into one soul before dawn.' };
        return { tone: 'calm', text: 'Night. You sleep — keep your eyes closed if you are playing in person.' };
      case 'dawn': {
        const n = view.lastNight;
        if (!n) return { tone: 'calm', text: 'Dawn breaks.' };
        if (!n.deaths.length) {
          return {
            tone: 'calm',
            text: n.saved ? 'Dawn breaks. Somebody survived the night — the doctor was faster than the wolves.' : 'Dawn breaks. Nobody died last night.',
          };
        }
        return { tone: 'wolf', text: `Dawn breaks. ${n.deaths.map((d) => d.name).join(', ')} did not survive.` };
      }
      case 'discuss':
        return { tone: 'calm', text: 'Discuss. Accuse, defend, compare stories. The vote opens in a moment.' };
      case 'vote':
        return { tone: 'wolf', text: 'The vote is open. Choose a living player, or skip to spare everyone.' };
      default:
        return null;
    }
  }

  function youCardHTML(view) {
    const me = view.you;
    if (!me) return '';
    if (view.spectator) {
      return `<header class="card__head"><h2>Watching</h2><span class="hint">Public board</span></header>
        <p class="you-role__text">You are not seated at this table, so roles, night choices and hidden notes are not shown to you. Everything you can see, the whole village can see.</p>`;
    }
    const guide = me.role ? view.roleGuide[me.role] : null;
    const alive = me.alive;
    const wolves = view.wolves || [];

    const knowledge = (me.knowledge || []).length
      ? `<div class="knowledge">
           ${me.knowledge
             .map(
               (k) => `<div class="knowledge__item" data-wolf="${k.isWolf}">
                 <span>${esc(k.name)}</span><b>${k.isWolf ? 'Werewolf' : 'Not a wolf'}</b>
               </div>`
             )
             .join('')}
         </div>`
      : '';

    const pack = me.role === 'werewolf'
      ? `<div class="pack-list">
           ${wolves
             .map(
               (w) => `<span class="pack-chip ${w.id === me.id ? 'is-you' : ''}">
                 ${esc(w.name)}${w.alive ? '' : ' †'}${w.id === me.id ? ' (you)' : ''}
               </span>`
             )
             .join('')}
         </div>`
      : '';

    return `
      <header class="card__head"><h2>${alive ? 'Your role' : 'Spectating'}</h2>
        <span class="hint">${view.phase === 'over' ? 'Revealed' : 'Secret'}</span>
      </header>
      <div class="you-head">
        <span class="seat__avatar">${initial(me.name)}</span>
        <div>
          <div class="you-name">${esc(me.name)}</div>
          <div class="you-sub">${alive ? 'Alive' : 'Dead'} · ${view.day ? `Day ${view.day}` : 'Pre-game'}</div>
        </div>
      </div>
      ${!guide && !view.you.role && view.phase !== 'lobby'
        ? `<div class="you-role"><p class="you-role__text">Your role card will appear here once the round begins.</p></div>`
        : ''}
      ${
        guide
          ? `<div class="you-role">
              <div class="you-role__title"><span class="emblem" data-role="${me.role}">${roleIcon(me.role)}</span>${esc(guide.name)}</div>
              <p class="you-role__text">${esc(guide.description)}</p>
              <div class="you-goal">
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.4" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="3.4" stroke="currentColor" stroke-width="1.6"/></svg>
                <span>${esc(guide.goal)}</span>
              </div>
              ${pack}
              ${knowledge}
            </div>`
          : ''
      }`;
  }

  function actionCardHTML(view) {
    const me = view.you;
    if (!me) return '';
    if (view.spectator) {
      return `<div class="prompt-title">Spectating</div>
        <p class="prompt-text">Watch the table work it out. You cannot speak, vote or act.</p>
        <p class="prompt-note">${view.players.filter((p) => p.alive).length} alive · Day ${view.day || 1}</p>`;
    }

    const alivePeers = view.players.filter((p) => p.alive && p.id !== me.id);
    const guide = me.role ? view.roleGuide[me.role] : null;

    const picker = (targets, selectedId, cta) => `
      <div class="prompt-choices">
        ${targets
          .map(
            (p) => `<button type="button" class="pick-btn" data-target="${p.id}" aria-pressed="${
              selectedId === p.id
            }"><span class="pick-btn__avatar">${initial(p.name)}</span>${esc(p.name)}</button>`
          )
          .join('')}
      </div>`;

    if (!me.alive) {
      return `<div class="prompt-title">Silence</div>
        <p class="prompt-text">You are dead. Stay quiet — you cannot speak, vote or act. Watch, and take notes for next round.</p>`;
    }

    if (view.phase === 'night') {
      if (me.role === 'werewolf') {
        const votesIn = (view.wolves || []).filter((w) => w.alive && w.targetId).length;
        const packAlive = (view.wolves || []).filter((w) => w.alive).length;
        return `<div class="prompt-title">Choose the hunt</div>
          <p class="prompt-text">Your pack votes in secret. The most-chosen victim falls at dawn.</p>
          ${picker(alivePeers, me.nightAction, 'Hunt')}
          <p class="prompt-note ${votesIn === packAlive ? 'prompt-note--live' : ''}">${
            votesIn === packAlive ? 'The pack has chosen. Waiting for dawn…' : `${votesIn} of ${packAlive} wolves have chosen.`
          }</p>`;
      }
      if (me.role === 'doctor') {
        return `<div class="prompt-title">Protect a life</div>
          <p class="prompt-text">You may shield one player — including yourself — from the wolves tonight. You cannot stop the vote.</p>
          ${picker(view.players.filter((p) => p.alive), me.nightAction, 'Protect')}
          <p class="prompt-note ${me.nightAction ? 'prompt-note--live' : ''}">${
            me.nightAction ? 'Your patient is safe. Waiting for dawn…' : 'No one protected yet.'
          }</p>`;
      }
      if (me.role === 'witch') {
        const potions = me.potions || { save: true, poison: true };
        const acted = !!me.nightAction || me.actedTonight;
        return `<div class="prompt-title">The witch's table</div>
          <p class="prompt-text">Two potions for the whole game. The save only matters if the wolves chose the same person; the poison never misses.</p>
          <div class="potion-row">
            <span class="potion ${potions.save ? '' : 'is-spent'}">Save ${potions.save ? '· ready' : '· spent'}</span>
            <span class="potion ${potions.poison ? '' : 'is-spent'}">Poison ${potions.poison ? '· ready' : '· spent'}</span>
          </div>
          ${
            potions.save
              ? `<p class="prompt-note">Save tonight</p>${picker(view.players.filter((p) => p.alive), me.nightAction, 'Save')}`
              : ''
          }
          ${
            potions.poison
              ? `<p class="prompt-note">Poison tonight</p>${picker(alivePeers, null, 'Poison').replace(
                  /data-target="/g,
                  'data-poison="'
                )}`
              : ''
          }
          <button type="button" class="btn btn--ghost btn--sm" data-act="witch-none">Hold both potions</button>
          <p class="prompt-note">Night ends when you decide.</p>`;
      }
      if (me.role === 'hunter') {
        return `<div class="prompt-title">Keep your aim</div>
          <p class="prompt-text">You have no night action. But if you die — tonight or by vote — you take the person you are aiming at with you.</p>
          ${picker(alivePeers, me.revengeTargetId, 'Aim')}
          <p class="prompt-note ${me.revengeTargetId ? 'prompt-note--live' : ''}">${
            me.revengeTargetId ? 'Your shot is ready.' : 'You have not aimed at anyone yet.'
          }</p>`;
      }
      if (me.role === 'jester') {
        return `<div class="prompt-title">You sleep — happily</div>
          <p class="prompt-text">You have no power at night. Your whole game is getting the village to vote you out tomorrow.</p>
          <p class="prompt-note">Be suspicious. But not so suspicious that they think you want it.</p>`;
      }
      if (me.role === 'seer') {
        if (me.nightAction) {
          return `<div class="prompt-title">The vision fades</div>
            <p class="prompt-text">You have used your sight tonight. Dawn is coming — think about who to trust with the truth.</p>`;
        }
        return `<div class="prompt-title">Look into the dark</div>
          <p class="prompt-text">Choose one player to investigate. You will learn whether they are a werewolf. One look per night.</p>
          ${picker(alivePeers, me.nightAction, 'Investigate')}`;
      }
      return `<div class="prompt-title">You sleep</div>
        <p class="prompt-text">You have no night action. Close your eyes, keep your ears open, and trust the wrong person at your peril.</p>
        <p class="prompt-note">Dawn is coming.</p>`;
    }

    if (view.phase === 'vote') {
      const votes = view.voteStats;
      return `<div class="prompt-title">Cast your vote</div>
        <p class="prompt-text">Who leaves the village? The most votes is banished. A tie spares everyone.</p>
        ${picker(alivePeers, me.vote, 'Vote')}
        <div class="prompt-choices" style="grid-template-columns:1fr">
          <button type="button" class="pick-btn" data-target="skip" aria-pressed="${me.vote === 'skip'}">
            <span class="pick-btn__avatar">–</span>Skip the vote
          </button>
        </div>
        <p class="prompt-note ${votes.votedCount === votes.livingCount ? 'prompt-note--live' : ''}">${
          me.vote ? `Your vote is in. ${votes.votedCount} of ${votes.livingCount} have voted.` : `${votes.votedCount} of ${votes.livingCount} have voted.`
        }</p>`;
    }

    if (view.phase === 'discuss') {
      return `<div class="prompt-title">Talk it out</div>
        <p class="prompt-text">Ask hard questions. Who was quiet at dawn? Who is too quick to accuse?</p>
        <p class="prompt-note">The vote opens when the discussion timer ends.</p>
        ${
          view.phaseExtended
            ? '<p class="prompt-note prompt-note--live">Extra time — the table is still talking.</p>'
            : '<button type="button" class="btn btn--ghost btn--sm" data-act="keep-talking">Keep talking</button>'
        }`;
    }

    if (view.phase === 'dawn') {
      const n = view.lastNight;
      const lines = n && n.deaths.length
        ? n.deaths
            .map((d) => `${esc(d.name)} was a ${esc(roleInfo(view.roleGuide, d.role).name)}.`)
            .join(' ')
        : 'Nobody died in the night.';
      return `<div class="prompt-title">The dawn report</div>
        <p class="prompt-text">${lines}</p>
        <p class="prompt-note">Discussion begins in a moment.</p>`;
    }

    if (view.phase === 'reveal' && guide) {
      return `<div class="prompt-title">${esc(guide.name)}</div>
        <p class="prompt-text">Read your role carefully. The night begins shortly.</p>`;
    }

    return `<div class="prompt-title">${esc(PHASES[view.phase]?.label || 'Wait')}</div>
      <p class="prompt-text">${esc(PHASES[view.phase]?.note || 'Hold tight.')}</p>`;
  }

  function gameHTML(view) {
    const me = view.you;
    const phase = PHASES[view.phase] || PHASES.lobby;
    const banner = bannerFor(view);
    const NIGHT_PICKERS = ['werewolf', 'doctor', 'seer', 'witch', 'hunter'];
    const targetable =
      me &&
      me.alive &&
      ((view.phase === 'night' && NIGHT_PICKERS.includes(me.role)) || view.phase === 'vote');
    const CTA = {
      werewolf: 'Hunt',
      doctor: 'Protect',
      seer: 'Investigate',
      witch: 'Choose',
      hunter: 'Aim',
    };
    const cta = view.phase === 'vote' ? 'Vote' : CTA[me?.role] || 'Choose';
    const showVotes = ['vote', 'verdict'].includes(view.phase);

    const boardHint = !me
      ? ''
      : !me.alive
        ? 'You are spectating'
        : view.phase === 'vote'
          ? 'Tap a player to vote'
          : view.phase === 'night' && NIGHT_PICKERS.includes(me.role)
            ? 'Tap a player to choose'
            : `${view.players.filter((p) => p.alive).length} alive`;

    const timer = view.phaseEndsAt ? `<span>${Math.ceil(timeLeft(view) / 1000)}s</span>` : '';

    const spectatorBar = view.spectator
      ? `<div class="spectate-bar" role="status">
           <span class="spectate-bar__icon">◉</span>
           <b>Spectating</b>
           <span>You see the public board only — no roles, no night actions.</span>
           <button class="btn btn--ghost btn--xs" data-act="leave-spectate" type="button">Stop watching</button>
         </div>`
      : '';

    const votesDisabled = !me || !me.alive || view.phase !== 'vote';

    return `
      <section class="game game--playing">
        ${spectatorBar}
        <div class="game__head game__head--compact">
          <div class="phase-line">
            <span class="phase-badge">${esc(phase.label)}</span>
            <span class="phase-meta">${view.day ? `Day ${view.day}` : esc(phase.note)}</span>
          </div>
          <div class="timer ${timeLeft(view) !== null && timeLeft(view) < 12000 ? 'is-urgent' : ''}" id="timer">
            <svg class="timer__ring" viewBox="0 0 44 44" aria-hidden="true">
              <circle class="timer__track" cx="22" cy="22" r="19"></circle>
              <circle class="timer__bar" id="timerBar" cx="22" cy="22" r="19"></circle>
            </svg>
            <span class="timer__value" id="timerValue">${timer ? Math.ceil(timeLeft(view) / 1000) : '—'}</span>
          </div>
          <div class="code-block code-block--mini">
            <span class="code-block__label">Code</span>
            <strong>${esc(view.code)}</strong>
          </div>
        </div>

        ${banner ? `<div class="banner" data-tone="${banner.tone}">${esc(banner.text)}</div>` : ''}

        <div class="game__grid game__grid--playing">
          <aside class="stack">
            <section class="card card--you">${youCardHTML(view)}</section>
            <section class="card card--prompt">${actionCardHTML(view)}</section>
          </aside>

          <section class="card card--board">
            <header class="card__head">
              <h2>Village <span class="count">${view.players.filter((p) => p.alive).length}</span></h2>
              <span class="hint">${boardHint}</span>
            </header>
            <ul class="seat-list seat-list--board">
              ${view.players
                .map((p) =>
                  seatHTML(p, {
                    me: p.isYou,
                    targetable: !!targetable && p.alive && !p.isYou,
                    selected: (me?.nightAction === p.id) || (me?.vote === p.id),
                    cta,
                    showVotes,
                    voteTotal: view.players.filter((x) => x.alive).length,
                    roleGuide: view.roleGuide,
                  })
                )
                .join('')}
            </ul>
            <div class="board-foot">
              <span class="hint">${
                view.phase === 'vote'
                  ? `${view.voteStats.votedCount} of ${view.voteStats.livingCount} votes cast`
                  : view.phase === 'night'
                    ? 'Night actions are hidden from the village'
                    : 'Roles are revealed only in death'
              }</span>
              ${
                me && me.id === view.hostId && ['dawn', 'discuss'].includes(view.phase)
                  ? `<button class="btn btn--ghost btn--sm" data-act="skip" type="button">Skip ahead</button>`
                  : ''
              }
              ${
                me && me.alive && view.phase === 'vote'
                  ? `<button class="btn btn--secondary btn--sm" data-act="skip-vote" type="button" ${
                      me.vote === 'skip' ? 'aria-pressed="true"' : ''
                    }>Skip vote</button>`
                  : ''
              }
            </div>
          </section>

          <aside class="stack">
            <section class="card card--log">
              <header class="card__head"><h2>Dawn report</h2></header>
              <ol class="log-list">${logHTML(view.log)}</ol>
            </section>
            <section class="card card--chat">
              <header class="card__head">
                <h2>Table talk</h2>
                <span class="hint">${!me?.alive && view.phase !== 'over' ? 'Dead silent' : ['night', 'reveal'].includes(view.phase) ? 'Muted at night' : 'Open'}</span>
              </header>
              <div class="chat-scroll chat-scroll--short" id="gameChat">${chatHTML(view.chat, me?.id)}</div>
              <form class="chat-form ${me && !me.canSpeak ? 'is-muted' : ''}" data-act="chat" data-channel="game">
                <input class="input" id="gameChatInput" maxlength="240" placeholder="${
                  me && me.canSpeak ? 'Say something…' : 'You cannot speak right now'
                }" autocomplete="off" ${me && me.canSpeak ? '' : 'disabled'} />
                <button class="btn btn--primary btn--sm" type="submit" ${me && me.canSpeak ? '' : 'disabled'}>Send</button>
              </form>
            </section>
          </aside>
        </div>
      </section>`;
  }

  /* ---------------------------- overlays -------------------------- */

  function renderOverlays() {
    const root = $('#overlays') || createOverlayRoot();
    const view = S.view;
    root.innerHTML = '';
    if (!view) return;
    const me = view.you;

    if (view.phase === 'reveal' && me && me.role && !S.revealAck) {
      root.insertAdjacentHTML('beforeend', revealHTML(view));
    }
    if (view.phase === 'verdict' && view.lastVerdict) {
      root.insertAdjacentHTML('beforeend', verdictHTML(view));
    }
    if (view.phase === 'over') {
      root.insertAdjacentHTML('beforeend', overHTML(view));
    }
  }

  function createOverlayRoot() {
    const el = document.createElement('div');
    el.id = 'overlays';
    document.body.appendChild(el);
    return el;
  }

  function revealHTML(view) {
    const me = view.you;
    const guide = roleInfo(view.roleGuide, me.role);
    const isWolf = me.role === 'werewolf';
    const pack = view.wolves || [];
    const others = pack.filter((w) => w.id !== me.id);

    return `
      <section class="overlay reveal">
        <div class="reveal__card">
          <p class="eyebrow" id="revealEyebrow">${isWolf ? 'The pack' : 'Your role'}</p>
          <div class="role-emblem" data-role="${me.role}">${roleIcon(me.role)}</div>
          <h1 class="reveal__name">${esc(guide.name)}</h1>
          <p class="reveal__tagline">${esc(guide.tagline)}</p>
          <p class="reveal__desc">${esc(guide.description)}</p>
          <div class="reveal__goal">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.4" stroke="currentColor" stroke-width="1.6"/><circle cx="12" cy="12" r="3.4" stroke="currentColor" stroke-width="1.6"/></svg>
            <span>${esc(guide.goal)}</span>
          </div>
          ${
            isWolf
              ? `<div class="reveal__pack">
                   <strong>Your fellow ${others.length === 1 ? 'wolf' : 'wolves'}</strong>
                   ${others.length ? others.map((w) => esc(w.name)).join(' · ') : 'You are the only werewolf. Trust no one.'}
                 </div>`
              : ''
          }
          <div class="reveal__foot">
            <button class="btn btn--primary btn--lg" data-act="reveal-ack" type="button">Got it — begin the night</button>
            <span class="hint">Role cards stay on the board all game.</span>
          </div>
        </div>
      </section>`;
  }

  function verdictHTML(view) {
    const v = view.lastVerdict;
    const guide = v.eliminated ? roleInfo(view.roleGuide, v.eliminated.role) : null;
    const byTarget = new Map();
    for (const b of v.ballots) {
      const key = b.targetId;
      if (!byTarget.has(key)) byTarget.set(key, []);
      byTarget.get(key).push(b.voterName);
    }
    const nameFor = (id) =>
      id === 'skip' ? 'Skip' : view.players.find((p) => p.id === id)?.name || 'Unknown';

    return `
      <section class="overlay verdict">
        <div class="verdict__card">
          <p class="eyebrow">Day ${v.day} · the village has spoken</p>
          <h1 class="verdict__title">${esc(v.reason)}</h1>
          ${
            v.eliminated
              ? `<div class="verdict__reveal">
                   <div class="banished">
                     <span class="banished__avatar">${initial(v.eliminated.name)}</span>
                     <span class="banished__name">${esc(v.eliminated.name)}</span>
                     <span class="seat__role" data-team="${guide.team}">${esc(guide.name)}</span>
                   </div>
                 </div>`
              : ''
          }
          <div class="ballots">
            ${
              v.ballots.length
                ? [...byTarget.entries()]
                    .map(
                      ([targetId, voters]) => `
                  <div class="ballot">
                    <b>${esc(nameFor(targetId))}</b>
                    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h13m-4-5 5 5-5 5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
                    <span>${voters.map((n) => esc(n)).join(', ')}</span>
                  </div>`
                    )
                    .join('')
                : '<p class="hint">No votes were cast.</p>'
            }
          </div>
          <p class="hint" style="margin-top:20px">Night falls in ${Math.max(1, Math.ceil(timeLeft(view) / 1000))}s…</p>
        </div>
      </section>`;
  }

  /**
   * The story of the game, told back to the table. Everything here comes from
   * the engine's own record, so it can never disagree with what happened.
   */
  function recapHTML(view) {
    const recap = view.recap;
    if (!recap) return '';
    const mins = Math.max(1, Math.round((recap.durationMs || 0) / 60000));
    const me = view.you;

    const deathLine = (d) => `
      <li class="recap__death" data-role="${esc(d.role)}">
        <span class="recap__day">Day ${d.day}</span>
        <span class="recap__who">${esc(d.name)}</span>
        <span class="recap__role">${esc(d.roleName)}</span>
        <span class="recap__cause">${
          d.phase === 'vote' ? 'banished' : d.phase === 'night' ? 'killed at night' : d.phase
        }</span>
      </li>`;

    const swingLine = (sw) => `
      <li class="recap__swing ${sw.correct ? 'is-right' : sw.jester ? 'is-jester' : 'is-wrong'}">
        <span class="recap__day">Day ${sw.day}</span>
        <span>${esc(sw.name)}</span>
        <b>${sw.correct ? 'a werewolf' : esc(sw.roleName)}</b>
        <span class="recap__verdict">${sw.correct ? 'correct' : sw.jester ? 'played' : 'wrong'}</span>
      </li>`;

    const patternLine = (row) => `
      <li class="recap__pattern">
        <b>${esc(row.name)}</b>
        <span>${
          row.votes.length
            ? row.votes.map((v) => `D${v.day} → ${esc(v.targetName)}`).join(' · ')
            : 'never voted'
        }${row.skipped ? ` · skipped ×${row.skipped}` : ''}</span>
      </li>`;

    return `
      <section class="recap">
        <header class="recap__head">
          <h2>The story of the game</h2>
          <span class="hint">${recap.days} day${recap.days === 1 ? '' : 's'} · about ${mins} min</span>
        </header>

        ${
          recap.mvp
            ? `<div class="recap__mvp">
                 <span class="recap__mvp-label">Table MVP</span>
                 <b>${esc(recap.mvp.name)}</b>
                 <span>${esc(recap.mvp.roleName)} · ${
                   recap.mvp.alive ? 'survived' : 'died a hero'
                 }${recap.mvp.id === (me && me.id) ? ' · that was you' : ''}</span>
               </div>`
            : ''
        }

        <div class="recap__grid">
          <div class="recap__col">
            <h3>Deaths, in order</h3>
            ${
              recap.deaths.length
                ? `<ul class="recap__list">${recap.deaths.map(deathLine).join('')}</ul>`
                : '<p class="hint">Nobody died. A remarkable village.</p>'
            }
          </div>

          <div class="recap__col">
            <h3>The votes that mattered</h3>
            ${
              recap.swings.length
                ? `<ul class="recap__list">${recap.swings.map(swingLine).join('')}</ul>`
                : '<p class="hint">No one was banished all game.</p>'
            }
          </div>

          <div class="recap__col recap__col--wide">
            <h3>Who voted for whom</h3>
            ${
              recap.votingPatterns && recap.votingPatterns.length
                ? `<ul class="recap__list">${recap.votingPatterns.map(patternLine).join('')}</ul>`
                : '<p class="hint">No votes were recorded.</p>'
            }
          </div>
        </div>
      </section>`;
  }

  function overHTML(view) {
    const me = view.you;
    const wolves = view.players.filter((p) => p.role === 'werewolf');
    const village = view.players.filter((p) => p.role && p.role !== 'werewolf');
    const iWon = me && me.role && (view.winner === 'werewolf' ? me.role === 'werewolf' : me.role !== 'werewolf');
    const isHost = me && me.id === view.hostId;

    const column = (title, list, win, teamRole) => `
      <div class="team-col ${win ? 'is-win' : ''}">
        <div class="team-col__head">${title} ${win ? '<span>Victory</span>' : ''}</div>
        <ul>
          ${list
            .map(
              (p) => `<li data-role="${teamRole}"><i>${initial(p.name)}</i>${esc(p.name)}${
                p.isYou ? ' <span class="tag tag--you">You</span>' : ''
              }<b>${esc(view.roleGuide[p.role]?.name || '')}${p.alive ? '' : ' · dead'}</b></li>`
            )
            .join('')}
        </ul>
      </div>`;

    return `
      <section class="overlay gameover">
        <div class="gameover__card">
          <p class="eyebrow">${iWon ? 'You won' : me ? 'You lost' : 'Game over'}</p>
          <h1 class="gameover__title">${
            view.winner === 'werewolf' ? 'The wolves <em>won</em>.' : 'The village <em>survives</em>.'
          }</h1>
          <p class="gameover__sub">${
            view.winner === 'werewolf'
              ? 'The werewolves outnumbered the village. Every secret is out now.'
              : 'Every werewolf was found and banished. The village can sleep.'
          }</p>
          <div class="gameover__split">
            ${column('Werewolves', wolves, view.winner === 'werewolf', 'werewolf')}
            ${column('Village', village, view.winner === 'village', 'village')}
          </div>
          ${recapHTML(view)}
          <div class="gameover__actions">
            ${
              isHost
                ? `<button class="btn btn--primary" data-act="rematch" type="button">Play again</button>`
                : '<span class="hint" style="align-self:center">Waiting for the host to start another round…</span>'
            }
            <button class="btn btn--ghost" data-act="leave" type="button">Leave table</button>
          </div>
        </div>
      </section>`;
  }

  /* ------------------------------ timers -------------------------- */

  setInterval(() => {
    const view = S.view;
    if (!view || !view.phaseEndsAt) return;
    const remaining = timeLeft(view);
    const secondsLeft = Math.ceil(remaining / 1000);
    const value = $('#timerValue');
    const bar = $('#timerBar');
    const timer = $('#timer');
    if (value) value.textContent = String(Math.max(0, secondsLeft));
    if (bar) {
      const duration = (view.phaseDuration || 30) * 1000;
      const progress = Math.min(1, Math.max(0, remaining / duration));
      const circumference = 2 * Math.PI * 19;
      bar.style.strokeDashoffset = String(circumference * (1 - progress));
    }
    if (timer) timer.classList.toggle('is-urgent', remaining < 12000);
    const verdictHint = document.querySelector('.verdict__card .hint');
    if (verdictHint && view.phase === 'verdict') {
      verdictHint.textContent = `Night falls in ${Math.max(1, secondsLeft)}s…`;
    }
  }, 250);

  /* ------------------------------ socket -------------------------- */

  /** Everything the UI listens for on a transport. Re-runnable, because the
   *  static build swaps transports when a player goes solo. */
  function wireSocket(target) {
    target.on('connect', () => {
      S.connected = true;
      const wasReconnecting = S.reconnecting;
      S.reconnecting = false;
      clearInterval(S.reconnectTicker);
      if (wasReconnecting && S.view) toast('Back in. Your seat was kept.', 'success');
      if (S.session) {
        target.emit('lobby:resume', { code: S.session.code, token: S.session.token }, (res) => {
          if (res && res.ok) {
            S.session = { ...S.session, ...res.session };
            saveSession(S.session);
          } else if (res && res.error === 'lost') {
            saveSession(null);
            S.view = null;
            render();
            toast('That table has closed.', 'info');
          }
        });
      }
    });

    target.on('disconnect', () => {
      S.connected = false;
      // Only treat it as a reconnect if we were actually in a game — a visitor
      // on the home page does not need a "reconnecting" banner.
      if (S.view || S.session) {
        S.reconnecting = true;
        S.disconnectedAt = Date.now();
        render();
        // Update the "holding your seat" line while we wait.
        clearInterval(S.reconnectTicker);
        S.reconnectTicker = setInterval(() => {
          if (!S.reconnecting) return clearInterval(S.reconnectTicker);
          const el = document.querySelector('.conn--lost span:last-child');
          if (el) {
            const secs = Math.round((Date.now() - S.disconnectedAt) / 1000);
            el.textContent = secs < 50 ? 'Holding your seat.' : 'Your seat is still yours for a little longer.';
          }
        }, 1000);
      }
    });

    target.on('connect_error', () => {
      S.connected = false;
      if (S.view || S.session) {
        S.reconnecting = true;
        if (!S.disconnectedAt) S.disconnectedAt = Date.now();
        render();
      }
    });

    // Live lobby directory. The browser-hosted build pushes changes; polling is
    // only a backstop for the HTTP one.
    target.on('lobbies', (data) => {
      if (!data || !Array.isArray(data.lobbies)) return;
      S.lobbies = data.lobbies;
      S.lobbiesError = null;
      if (!S.view) render();
    });

    target.on('mode', (mode) => {
      if (!mode) return;
      if (typeof mode.local === 'boolean') S.localMode = mode.local;
      S.hosting = !!mode.hosting;
      if (mode.code) S.tableCode = mode.code;
      if (S.view) render();
      loadLobbies();
    });

    target.on('state', (view) => {
      if (!view) return;
      // Stamp the arrival and measure the clock we should be counting against.
      // The offset is learned once per phase: re-measuring on every message would
      // make the countdown jitter every time a bot spoke.
      S.viewReceivedAt = Date.now();
      if (view.serverNow && (!S.view || S.view.phase !== view.phase)) {
        S.clockOffset = view.serverNow - Date.now();
      }
      if (view.phase !== S.lastPhase) {
        if (view.phase === 'reveal') S.revealAck = false;
        S.lastPhase = view.phase;
      }
      if (view.you && view.you.role !== S.lastRole) {
        if (view.you.role && view.phase === 'reveal') S.revealAck = false;
        S.lastRole = view.you.role;
      }
      S.view = view;
      S.ready = true;
      S.renderFailed = false;
      if (S.session && S.session.code !== view.code) {
        saveSession({ ...S.session, code: view.code });
      }
      render();
    });

    target.on('stats', (stats) => {
      S.stats = stats || S.stats;
      updateStats();
    });

    target.on('presence', (presence) => {
      if (presence && S.view && presence.code === S.view.code) {
        S.stats = { ...S.stats, players: presence.connected };
        updateStats();
      }
    });

    target.on('error:toast', (message) => toast(message, 'error'));

    // The host closed the tab or ended the table.
    target.on('table:closed', () => {
      saveSession(null);
      S.view = null;
      S.localMode = false;
      history.replaceState({}, '', '/');
      render();
      loadLobbies();
      toast('The host closed the table.', 'info');
    });

    target.on('session:replaced', () => {
      toast('This seat was opened in another tab.', 'info');
      saveSession(null);
      S.view = null;
      render();
    });
  }

  wireSocket(socket);

  /** Leave a solo table and return the page to its normal transport. */
  function restoreTransport() {
    if (window.__delusionMode !== 'local' || !window.__delusionOnlineSocket) return;
    setTimeout(() => {
      window.__delusionOnlineSocket = null;
      window.__delusionMode = 'online';
      socket = window.createDelusionSocket({ local: false }).socket;
      wireSocket(socket);
    }, 0);
  }

  /* ------------------------------ actions ------------------------- */

  function myName() {
    const field = $('#homeName');
    const value = (field ? field.value : S.drafts.homeName || localStorage.getItem(NAME_KEY) || '').trim();
    return value;
  }

  async function createLobby({ solo = false } = {}) {
    const name = myName() || (solo ? 'You' : '');
    if (!name) {
      showHomeError('Enter a name so people know who they are talking to.');
      $('#homeName')?.focus();
      return;
    }
    localStorage.setItem(NAME_KEY, name);
    clearHomeError();

    // Solo play runs the engine in a worker in this tab, so it must never
    // depend on a network that may be down. Swap to the local transport for
    // this table and put the online one back when the player leaves.
    if (solo && window.createDelusionLocalSocket) {
      window.__delusionOnlineSocket = socket;
      window.__delusionMode = 'local';
      socket = window.createDelusionLocalSocket();
      wireSocket(socket);
      if (!socket.connected) socket.connect();
    }

    const res = await call('lobby:create', { name });
    if (res.ok && res.session) {
      saveSession({ code: res.session.code, token: res.session.token, name: res.session.name });
      history.replaceState({}, '', `/?lobby=${res.session.code}`);
      if (solo) {
        await call('lobby:addBots', { count: 4 });
        toast('Four bots took their seats. Deal when you are ready.', 'success');
      }
    }
  }

  async function joinLobby(codeRaw) {
    const code = String(codeRaw || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    if (code.length < 4) {
      showHomeError('Lobby codes are four characters.');
      $('#joinCode')?.focus();
      return;
    }
    const name = myName();
    if (!name) {
      showHomeError('Enter a name before you join.');
      $('#homeName')?.focus();
      return;
    }
    localStorage.setItem(NAME_KEY, name);
    clearHomeError();
    const res = await call('lobby:join', { code, name });
    if (res.ok && res.session) {
      saveSession({ code: res.session.code, token: res.session.token, name: res.session.name });
      history.replaceState({}, '', `/?lobby=${res.session.code}`);
      return;
    }
    // Say why. A cross-network join can fail by silence (nobody there) or by
    // refusal (table closed, game already under way); both deserve words.
    showHomeError(res.error || 'Could not join that table. Check the code and try again.');
    $('#joinCode')?.focus();
  }

  function showHomeError(message) {
    S.homeError = message || '';
    const el = $('#homeError');
    if (!el) return toast(message, 'error');
    el.textContent = S.homeError;
    el.hidden = !S.homeError;
  }

  function clearHomeError() {
    if (!S.homeError) return;
    S.homeError = '';
    const el = $('#homeError');
    if (el) {
      el.textContent = '';
      el.hidden = true;
    }
  }

  async function copy(text, message) {
    try {
      await navigator.clipboard.writeText(text);
      toast(message, 'success');
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand('copy');
        toast(message, 'success');
      } catch {
        toast(text, 'info');
      }
      area.remove();
    }
  }

  document.addEventListener('click', async (event) => {
    const copyBtn = event.target.closest('[data-act="copy-code"], [data-act="copy-link"]');
    if (copyBtn && S.view) {
      const isLink = copyBtn.dataset.act === 'copy-link';
      const link = `${location.origin}/join/${S.view.code}`;
      copy(isLink ? link : S.view.code, isLink ? 'Invite link copied.' : 'Lobby code copied.');
      return;
    }

    const action = event.target.closest('[data-act]');
    if (action) {
      const act = action.dataset.act;
      if (act === 'create') return createLobby();
      if (act === 'solo') return createLobby({ solo: true });
      if (act === 'start') {
        action.disabled = true;
        const res = await call('lobby:start');
        if (!res.ok) action.disabled = false;
        return;
      }
      if (act === 'refresh-lobbies') {
        S.lobbies = null;
        render();
        return loadLobbies();
      }
      if (act === 'browse-join') {
        const code = action.dataset.code;
        const name = myName();
        if (!name) {
          showHomeError('Enter a name first, then pick a table.');
          $('#homeName')?.focus();
          return;
        }
        $('#joinCode').value = code;
        S.drafts.joinCode = code;
        return joinLobby(code);
      }
      if (act === 'spectate') {
        const code = action.dataset.code;
        // In the browser-hosted build there is no spare view: the table lives
        // in the host's tab. A table that the transport can actually stream
        // says so; anything else gets told, not left clicking into nothing.
        if (!S.canSpectate) {
          toast(
            'That table is running inside its host’s browser, so there is no view to watch from. Ask them to set up a server for spectators.',
            'info',
            7000
          );
          return;
        }
        const res = await call('lobby:spectate', { code });
        if (res.ok) {
          saveSession(null);
          history.replaceState({}, '', `/watch/${code}`);
          toast('Watching — you only see what everyone at the table sees.', 'info');
        } else {
          toast(res.error || 'That table is not open for watching.', 'error');
        }
        return;
      }
      if (act === 'leave-spectate') {
        await call('lobby:stopSpectating');
        S.view = null;
        saveSession(null);
        history.replaceState({}, '', '/');
        render();
        return loadLobbies();
      }
      if (act === 'add-bots') return call('lobby:addBots', { count: 1 });
      if (act === 'remove-bot') return call('lobby:removeBot');
      if (act === 'fill-bots') {
        const missing = Math.max(0, 5 - (S.view?.players.length || 0));
        if (!missing) return;
        return call('lobby:addBots', { count: missing });
      }
      if (act === 'claim') {
        const me = S.view?.you;
        if (!me || !me.role) return;
        // A wolf's "claim" is a bluff as the seer; power roles declare honestly.
        const role = me.role === 'werewolf' ? 'seer' : me.role;
        return call('player:claim', { role });
      }
      if (act === 'rematch') return call('lobby:rematch');
      if (act === 'witch-none') return call('game:nightAction', { potion: 'none' });
      if (act === 'keep-talking') return call('game:keepTalking');
      if (act === 'skip') return call('game:skip');
      if (act === 'skip-vote') return call('game:vote', { targetId: 'skip' });
      if (act === 'leave') {
        await call('lobby:leave');
        saveSession(null);
        S.view = null;
        S.lobbies = null;
        S.localMode = false;
        history.replaceState({}, '', '/');
        render();
        restoreTransport();
        loadLobbies();
        return;
      }
      if (act === 'reveal-ack') {
        S.revealAck = true;
        renderOverlays();
        return;
      }
      if (act === 'settings') {
        const key = action.dataset.key;
        const delta = Number(action.dataset.delta);
        const current = Number(S.view?.settings?.[key]) || 0;
        const patch = { [key]: Math.max(0, current + delta) };
        return call('lobby:settings', patch);
      }
      if (act === 'close-modal') {
        $('#howToModal').hidden = true;
        return;
      }
    }

    const target = event.target.closest('[data-target], [data-poison]');
    if (target && S.view) {
      const me = S.view.you;
      if (!me || !me.alive) return;

      // The witch's poison picker is separate from the save picker, so the two
      // buttons on screen can never be confused for one another.
      if (target.dataset.poison && S.view.phase === 'night') {
        return call('game:nightAction', { targetId: target.dataset.poison, potion: 'poison' });
      }

      const targetId = target.dataset.target;
      if (S.view.phase === 'vote') {
        if (me.vote === targetId) return;
        return call('game:vote', { targetId });
      }
      if (S.view.phase === 'night') {
        // The hunter's pick is an aim, not a kill: it fires when they die.
        if (me.role === 'hunter') {
          if (me.revengeTargetId === targetId) return;
          return call('game:hunterAim', { targetId });
        }
        if (me.role === 'witch') {
          return call('game:nightAction', { targetId, potion: 'save' });
        }
        if (me.nightAction === targetId) return;
        if (me.role === 'seer' && me.nightAction) return;
        return call('game:nightAction', { targetId });
      }
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      $('#howToModal').hidden = true;
      return;
    }
    if (event.key === 'Enter' || event.key === ' ') {
      const target = event.target.closest('[data-target]');
      if (target && target.tagName !== 'INPUT') {
        event.preventDefault();
        target.click();
      }
    }
  });

  document.addEventListener('submit', (event) => {
    const form = event.target;
    if (form.id === 'joinForm') {
      event.preventDefault();
      joinLobby($('#joinCode')?.value);
      return;
    }
    if (form.matches('form[data-act="chat"]')) {
      event.preventDefault();
      const input = form.querySelector('input');
      if (!input || input.disabled) return;
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      S.drafts[input.id] = '';
      call('chat:send', { text });
    }
  });

  document.addEventListener('input', (event) => {
    const el = event.target;
    if (el.id === 'homeName') clearHomeError();
    if (el.id === 'joinCode') {
      const cleaned = el.value.toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
      el.value = cleaned;
      S.drafts.joinCode = cleaned;
      clearHomeError();
    }
  });

  document.addEventListener(
    'scroll',
    (event) => {
      const box = event.target;
      if (!box.classList || !box.classList.contains('chat-scroll')) return;
      const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
      box.dataset.scrolled = nearBottom ? '' : 'away';
    },
    true
  );

  /* ------------------------------ misc ---------------------------- */

  $('#howToBtn').addEventListener('click', () => {
    $('#howToBody').innerHTML = howToHTML();
    $('#howToModal').hidden = false;
  });

  $('#howToModal').addEventListener('click', (event) => {
    if (event.target.closest('[data-close]')) $('#howToModal').hidden = true;
  });

  $('#brand').addEventListener('click', async (event) => {
    if (!S.view) return;
    event.preventDefault();
    if (!confirm('Leave this table and return home?')) return;
    await call('lobby:leave');
    saveSession(null);
    S.view = null;
    history.replaceState({}, '', '/');
    render();
  });

  function howToHTML() {
    return `
      <h3>The idea</h3>
      <p>Most players are villagers. A few are <b>werewolves</b> hiding among them. Each night the wolves kill someone; each day the village argues and votes one player out. The wolves win once they equal or outnumber the village. The village wins when every wolf is gone.</p>
      <h3>The loop</h3>
      <ul>
        <li><b>Night</b> — wolves pick a victim, the doctor may protect someone, the seer may investigate one player. Villagers sleep.</li>
        <li><b>Dawn</b> — deaths are announced. Roles of the dead are revealed, so information is costly but real.</li>
        <li><b>Discussion</b> — talk in the table chat. Make a case, question alibis.</li>
        <li><b>Vote</b> — everyone living votes. Most votes is banished; a tie spares everyone. Skipping is allowed.</li>
      </ul>
      <h3>The roles</h3>
      <ul>
        <li><b>Werewolf</b> — kills each night, knows the pack, lies by day.</li>
        <li><b>Seer</b> — learns one player's true nature each night.</li>
        <li><b>Doctor</b> — protects one player from the wolves each night.</li>
        <li><b>Villager</b> — no power. Only your read on people.</li>
      </ul>
      <h3>Tips</h3>
      <ul>
        <li>Say something early. Silence is suspicious and also boring.</li>
        <li>A seer who reveals too soon becomes tonight's victim.</li>
        <li>Count the numbers. When wolves are close to parity, a wrong vote loses the game.</li>
      </ul>
      <h3>In person</h3>
      <p>Everyone plays on their own phone or laptop and looks at their role card. If you are together in a room, keep reactions to yourself at night — the app handles the secret choices.</p>`;
  }

  /* --------------------------- boot / routes ---------------------- */

  function bootRoute() {
    const watch = location.pathname.match(/^\/watch\/([A-Za-z]{4})$/i);
    if (watch) {
      socket.once('connect', () => {
        socket.emit('lobby:spectate', { code: watch[1].toUpperCase() }, () => {});
      });
      if (socket.connected) {
        socket.emit('lobby:spectate', { code: watch[1].toUpperCase() }, () => {});
      }
    }
    const match = location.pathname.match(/^\/join\/([A-Za-z]{4})/i);
    const fromQuery = new URLSearchParams(location.search).get('lobby');
    const code = (match ? match[1] : fromQuery || '').toUpperCase();
    if (code && !S.session) {
      const field = $('#joinCode');
      if (field) {
        field.value = code;
        S.drafts.joinCode = code;
      }
    }
    const savedName = localStorage.getItem(NAME_KEY);
    if (savedName) S.drafts.homeName = savedName;
  }

  render();
  bootRoute();
  render();
  updateStats();
  loadLobbies();
  // Keep the list fresh while the player is looking at it.
  setInterval(() => {
    if (!S.view && document.visibilityState === 'visible') loadLobbies();
  }, 20_000);

  window.addEventListener('beforeunload', () => {
    socket.emit('lobby:leave');
  });
})();
