#!/usr/bin/env node
'use strict';

/* ------------------------------------------------------------------ *
 *  Builds the static site that GitHub Pages serves.
 *
 *  public/  -> browser UI (unchanged)
 *  server/  -> bundled engine, wrapped as a Web Worker
 *  client/  -> local runtime shim + entry point
 *
 *  Output: dist/  (fully self-contained; the game runs with no server)
 * ------------------------------------------------------------------ */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist');

const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const write = (file, contents) => {
  const target = path.join(OUT, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
};

const exists = (file) => fs.existsSync(path.join(ROOT, file));

function uuid() {
  // Browsers have crypto.randomUUID; keep a fallback for older engines.
  return `(() => {
  if (self.crypto && self.crypto.randomUUID) return self.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  self.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
})()`;
}

function buildEngineBundle() {
  const gameSource = read('server/game.js');
  const botsSource = read('server/bots.js');

  return `/* Delusion local engine — generated from server/game.js + server/bots.js.
 * Do not edit by hand: npm run build:static regenerates it.
 */
(function () {
  'use strict';
  const __uuid = () => ${uuid()};
  const __process = { env: {} };
  const modules = {};

  const game = (() => {
    const module = { exports: {} };
    const exports = module.exports;
    const require = (id) => {
      const key = String(id).replace('./', '').replace('.js', '');
      if (key === 'crypto') return { randomUUID: __uuid };
      if (key === 'game') return modules.game;
      if (key === 'bots') return modules.bots;
      throw new Error('Cannot find module ' + id + ' in the local engine');
    };
    const process = __process;
    ${gameSource}
    return module.exports;
  })();
  modules.game = game;

  const bots = (() => {
    const module = { exports: {} };
    const exports = module.exports;
    const require = (id) => {
      const key = String(id).replace('./', '').replace('.js', '');
      if (key === 'game') return modules.game;
      throw new Error('Cannot find module ' + id + ' in the local engine');
    };
    const process = __process;
    ${botsSource}
    return module.exports;
  })();
  modules.bots = bots;

  window.DelusionEngine = {
    Game: game.Game,
    ROLES: game.ROLES,
    BotController: bots.BotController,
    BOT_NAMES: bots.BOT_NAMES,
    planFor: bots.planFor,
  };
})();
`;
}

function buildIndex() {
  let html = read('public/index.html');

  html = html
    // Static hosts do not serve socket.io; load the local runtime instead.
    .replace(
      /<script src="\/socket\.io\/socket\.io\.js"><\/script>/,
      [
        '<script src="client/supabase.js"></script>',
        '<script src="client/delusion-engine.js"></script>',
        '<script src="client/runtime.js"></script>',
        '<script src="client/online.js"></script>',
      ].join('\n    ')
    )
    .replace(
      /<script src="\/app\.js"><\/script>/,
      '<script src="client/entry.js"></script>\n    <script src="app.js"></script>'
    )
    // Absolute paths break project pages (/Delusion/...).
    .replace('href="/" id="brand"', 'href="./" id="brand"')
    .replace('href="/favicon.svg"', 'href="favicon.svg"')
    .replace('href="/styles.css"', 'href="styles.css"')
    // Tell search engines this is the standalone build.
    .replace(
      '<meta name="description"',
      '<meta name="delusion-build" content="static" />\n    <meta name="description"'
    );

  return html;
}

function buildApp() {
  let app = read('public/app.js');

  // Choose the backend: real socket when a server answers, otherwise run the
  // engine locally in a worker. One flag decides everything downstream.
  app = app.replace(
    "  const socket = io();",
    `  // The static build picks its own transport: online play over Supabase
  // Realtime by default, solo (engine in a worker) when there is no table or
  // ?mode=local is set. See client/entry.js.
  const STATIC_BUILD = true;
  let socket = (() => {
    const chosen = window.createDelusionSocket({ local: false });
    window.__delusionMode = chosen.mode;
    return chosen.socket;
  })();`
  );

  // The static build has no lobby to invite anyone to.

  // Local mode never fires a socket 'connect' event, so adopt the local seat
  // explicitly: the page always resumes the engine's single human player.
  app = app.replace(
    "  socket.on('connect', () => {",
    `  socket.on('connect', () => {
    if (window.__delusionMode === 'local') {
      socket.emit('hello', {}, (res) => {
        if (res && res.ok && res.session) {
          S.session = { ...res.session };
          saveSession(S.session);
        }
        return undefined;
      });
      return undefined;
    }`
  );


  // Countdowns need no special casing: app.js derives the game clock from
  // serverNow plus the time since the view arrived, which is correct for the
  // hosted server and for the in-page engine alike (including ?speed=).

  // Expose the transport for diagnostics ("delusion socket" in devtools).
  app = app.replace(
    "  const socket = (() => {",
    "  window.__delusionSocket = null;\n  const socket = (() => {"
  );
  app = app.replace(
    "  })();\n  const $ = (sel, root = document) => root.querySelector(sel);",
    "  })();\n  window.__delusionSocket = socket;\n  const $ = (sel, root = document) => root.querySelector(sel);"
  );

  return app;
}

function buildStyles() {
  return read('public/styles.css');
}

function main() {
  fs.rmSync(OUT, { recursive: true, force: true });

  write('index.html', buildIndex());
  write('app.js', buildApp());
  write('styles.css', buildStyles());
  write('favicon.svg', read('public/favicon.svg'));
  write('client/runtime.js', read('client/runtime.js'));
  write('client/entry.js', read('client/entry.js'));
  write('client/online.js', read('client/online.js'));
  write(
    'client/supabase.js',
    fs.readFileSync(path.join(ROOT, 'node_modules/@supabase/supabase-js/dist/umd/supabase.js'), 'utf8')
  );
  write('client/delusion-engine.js', buildEngineBundle());

  // Helpers that make a project-page deployment behave like a site root.
  write('.nojekyll', '');
  write(
    '404.html',
    `<!doctype html>
<meta charset="utf-8" />
<title>Delusion</title>
<script>
  // GitHub Pages serves project sites under /<repo>/. Redirect anything that
  // 404s back to the app root, keeping the query string.
  const base = location.origin + '/' + location.pathname.split('/')[1] + '/';
  location.replace(base + (location.search || ''));
</script>
<p>Taking you to <a id="l" href="/">the village</a>…</p>
<script>document.getElementById('l').href = location.origin + '/' + location.pathname.split('/')[1] + '/';</script>
`
  );

  const files = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(path.relative(OUT, full));
    }
  };
  walk(OUT);

  const total = files.reduce((sum, file) => sum + fs.statSync(path.join(OUT, file)).size, 0);
  console.log(`Built dist/ — ${files.length} files, ${(total / 1024).toFixed(1)} kB`);
  for (const file of files.sort()) {
    const size = fs.statSync(path.join(OUT, file)).size;
    console.log(`  ${file.padEnd(32)} ${(size / 1024).toFixed(1)} kB`);
  }
}

main();
