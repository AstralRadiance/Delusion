/* ------------------------------------------------------------------ *
 *  Delusion — connection entry point.
 *
 *  One UI, two backends:
 *   • hosted  — a normal Socket.IO connection to the Delusion server, so you
 *               can play with other people.
 *   • local   — the very same server code running in a Web Worker inside your
 *               browser, so a single player can play with bots on a static
 *               host such as GitHub Pages (no server to run).
 * ------------------------------------------------------------------ */
(() => {
  'use strict';

  /* Local play is provided by runtime.js, which runs the engine in a worker.
   * This file only decides which transport to hand the UI. */

  /** Hosted mode: a normal websocket to the Delusion server. */
  function createHostedSocket(options) {
    // eslint-disable-next-line no-undef
    const socket = window.io(options.url || location.origin, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      timeout: 12000,
    });
    let connectedOnce = false;
    socket.on('connect', () => {
      connectedOnce = true;
      if (options.requestedLocal && !window.__delusionLocalFallback) {
        window.__delusionLocalFallback = true;
        options.onUnavailable?.();
      }
    });
    socket.on('connect_error', () => {
      if (!connectedOnce) {
        if (window.__delusionLocalFallback) return;
        window.__delusionLocalFallback = true;
        options.onUnavailable?.();
      }
    });
    return socket;
  }

  /**
   * Picks a backend. When the page is served without a Delusion server (a
   * static host, or simply not running) the local engine is used, which is
   * what makes the game playable solo anywhere.
   */
  window.createDelusionSocket = function createDelusionSocket(options = {}) {
    const params = new URLSearchParams(location.search);
    const forced = params.get('mode');
    const wantsLocal = forced === 'local' || options.local;

    if (wantsLocal && window.createDelusionLocalSocket) {
      return { socket: window.createDelusionLocalSocket(), mode: 'local' };
    }
    return { socket: createHostedSocket(options), mode: 'online' };
  };
})();
