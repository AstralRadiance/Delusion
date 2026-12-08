/* ------------------------------------------------------------------ *
 *  Delusion — connection entry point.
 *
 *  One UI, three transports: online (host-authoritative, over Supabase
 *  Realtime), hosted (a Socket.IO server, when one is running) and local
 *  (the engine in a Web Worker, for solo play).
 * ------------------------------------------------------------------ */
(() => {
  'use strict';

  /**
   * Three transports, one UI:
   *
   *   online  — host-authoritative play over Supabase Realtime. Somebody's
   *             browser runs the engine, everyone joins by a four-letter
   *             code. No server of ours anywhere.
   *   hosted  — a normal Socket.IO connection, for when the Node server is
   *             running (`npm start`). Kept because it is the better answer
   *             when you have somewhere to run it.
   *   local   — the engine in a Web Worker. Solo play, and the fallback when
   *             there is no network or no table answers.
   *
   * `?mode=` forces one: `?mode=local` for offline solo, `?mode=online` to
   * insist on the Realtime transport.
   */
  const params = new URLSearchParams(location.search);
  const forced = params.get('mode');

  /** Hosted mode: a normal websocket to the Delusion server. */
  function createHostedSocket(options) {
    const socket = window.io(options.url || location.origin, {
      path: '/socket.io',
      transports: ['websocket', 'polling'],
      timeout: 12000,
    });
    return socket;
  }

  window.createDelusionSocket = function createDelusionSocket(options = {}) {
    if (forced === 'local' && window.createDelusionLocalSocket) {
      return { socket: window.createDelusionLocalSocket(), mode: 'local' };
    }
    if (forced === 'server' && window.io) {
      return { socket: createHostedSocket(options), mode: 'online' };
    }
    if (window.createDelusionOnlineSocket) {
      try {
        return { socket: window.createDelusionOnlineSocket(options.online), mode: 'online' };
      } catch (error) {
        console.error('[delusion] online transport unavailable', error);
      }
    }
    if (window.createDelusionLocalSocket) {
      return { socket: window.createDelusionLocalSocket(), mode: 'local' };
    }
    return { socket: createHostedSocket(options), mode: 'online' };
  };
})();
