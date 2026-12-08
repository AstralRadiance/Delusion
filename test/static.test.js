'use strict';

/* Verifies the GitHub Pages build: a static site with no server at all.
 * Loads dist/ files over a fake http origin, runs the engine in a worker,
 * and plays a complete solo game through the real UI.
 *
 * Run: node test/static.test.js
 */

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const assert = require('assert');


const DIST = path.join(__dirname, '..', 'dist');
const ORIGIN = 'https://astralradiance.github.io/Delusion/';
const FAST = ORIGIN + '?speed=10';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Minimal static host: serves dist/ at the project-page URL prefix. */
function serve(url) {
  const { pathname } = new URL(url);
  const relative = pathname.replace('/Delusion/', '').replace(/^\/+/, '') || 'index.html';
  const file = path.join(DIST, relative);
  if (!fs.existsSync(file)) {
    return { ok: false, status: 404, body: fs.readFileSync(path.join(DIST, '404.html'), 'utf8') };
  }
  return { ok: true, status: 200, body: fs.readFileSync(file, 'utf8') };
}

async function openPage(label) {
  const virtualConsole = new VirtualConsole();
  virtualConsole.on('jsdomError', (error) => console.error(`[${label}] jsdom:`, error.message));
  virtualConsole.on('error', (...args) => console.error(`[${label}] page error:`, ...args));

  const page = serve(ORIGIN);
  assert.ok(page.ok, 'index.html exists');

  const dom = new JSDOM(page.body, {
    url: FAST,
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
  });
  const { window } = dom;
  window.alert = () => {};
  window.confirm = () => true;
  window.HTMLElement.prototype.scrollIntoView = () => {};

  // jsdom does not fetch scripts; evaluate them in document order, resolving
  // paths the way the static host would.
  const scripts = [...page.body.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);
  for (const src of scripts) {
    const file = serve(new URL(src, ORIGIN).href);
    assert.ok(file.ok, `script exists: ${src}`);
    window.eval(file.body);
  }

  return { dom, window, doc: window.document };
}

const text = (p) => p.doc.getElementById('app').textContent.replace(/\s+/g, ' ');

async function until(fn, label, timeout = 20000) {
  const start = Date.now();
  for (;;) {
    if (fn()) return true;
    if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${label}`);
    await sleep(100);
  }
}

function click(page, sel) {
  const el = typeof sel === 'string' ? page.doc.querySelector(sel) : sel;
  assert.ok(el, `clickable exists: ${typeof sel === 'string' ? sel : 'element'}`);
  el.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true }));
  return el;
}

function type(page, sel, value) {
  const el = page.doc.querySelector(sel);
  el.value = value;
  el.dispatchEvent(new page.window.Event('input', { bubbles: true }));
}

(async () => {
  try {
    assert.ok(fs.existsSync(path.join(DIST, 'index.html')), 'run npm run build:static first');

    /* ---- the build itself ---- */
    const index = serve(ORIGIN).body;
    assert.ok(index.includes('client/runtime.js'), 'static index loads the local runtime');
    assert.ok(!index.includes('/socket.io/socket.io.js'), 'static index does not need a socket server');
    assert.ok(index.includes('href="styles.css"'), 'relative asset paths for project pages');
    // Every asset has to be relative. An absolute path only works on a project
    // page because GitHub serves 404.html, so one missing file would silently
    // swap the game for an error page instead of failing loudly.
    const absoluteAssets = [...index.matchAll(/(?:src|href)="(\/[^"]*)"/g)]
      .map((m) => m[1])
      .filter((path) => !path.startsWith('//'));
    assert.deepStrictEqual(absoluteAssets, [], `static index uses only relative assets: ${absoluteAssets}`);
    console.log('✓ every asset path is relative');
    const engineBundle = serve(ORIGIN + 'client/delusion-engine.js');
    assert.ok(engineBundle.ok && engineBundle.body.includes('BotController'), 'engine bundled into the worker');
    assert.ok(fs.existsSync(path.join(DIST, '.nojekyll')), '.nojekyll present for GitHub Pages');
    assert.ok(fs.existsSync(path.join(DIST, '404.html')), '404 shim present for project pages');
    console.log('✓ dist/ is a self-contained static build');

    /* ---- boot the page with no server ---- */
    const page = await openPage('solo');
    await until(() => page.doc.querySelector('.quickplay'), 'home page renders');
    assert.match(text(page), /Play solo against bots/);
    await until(() => /local/.test(text(page)) || page.doc.querySelector('#liveStatsText'), 'stats wired');
    console.log('✓ page boots with the engine running locally (no server)');

    /* ---- one click into a bot table ---- */
    type(page, '#homeName', 'Solo Player');
    click(page, '.quickplay');
    await until(() => /Make your introductions/.test(text(page)), 'lobby renders');
    await until(() => page.doc.querySelectorAll('.seat').length >= 5, 'four bots seated');
    const seats = [...page.doc.querySelectorAll('.seat')];
    assert.strictEqual(seats.length, 5, 'five seats');
    assert.strictEqual(page.doc.querySelectorAll('.tag--bot').length, 4, 'four bots badged');
    assert.match(text(page), /4 bots/);
    console.log('✓ solo quick-play seats a human plus four bots');
    assert.ok(!page.doc.querySelector('[data-act="copy-link"]'), 'no invite link on a solo table');
    assert.match(text(page), /no invite needed/i);

    const startBtn = page.doc.querySelector('[data-act="start"]');
    assert.ok(startBtn && !startBtn.disabled, 'deal button enabled');
    click(page, '[data-act="start"]');

    /* ---- role card, then play the game through ---- */
    await until(() => page.doc.querySelector('.reveal__card'), 'role card');
    assert.ok(page.doc.querySelector('.reveal__card .role-emblem svg'), 'role art renders');
    const role = page.doc.querySelector('.reveal__name').textContent.trim();
    click(page, '[data-act="reveal-ack"]');
    console.log(`✓ solo game dealt (human is ${role})`);

    // Play until the game ends. Handle the reveal card, act at night, vote,
    // and let the compressed-but-real phase clock run between actions.
    for (let step = 0; step < 900; step++) {
      if (page.doc.querySelector('.gameover__card')) break;

      const ack = page.doc.querySelector('[data-act="reveal-ack"]');
      if (ack) {
        click(page, ack);
        await sleep(200);
        continue;
      }

      const target = page.doc.querySelector('.seat[data-target]');
      if (target) {
        click(page, target);
        await sleep(250);
        continue;
      }

      const skipVote = page.doc.querySelector('[data-act="skip-vote"]');
      if (skipVote) {
        click(page, skipVote);
        await sleep(250);
        continue;
      }

      await sleep(200);
    }

    const overCard = page.doc.querySelector('.gameover__card');
    assert.ok(overCard, 'a solo game reaches a result');
    const overlay = page.doc.getElementById('overlays').textContent.replace(/\s+/g, ' ');
    assert.match(overlay, /The wolves|The village/);
    assert.strictEqual(page.doc.querySelectorAll('.team-col li').length, 5, 'all roles revealed');
    console.log('✓ a full solo game plays to a result in the static build');

    // The bots must have actually spoken and reasoned.
    assert.strictEqual(page.doc.querySelectorAll('.chat-msg').length > 0, true, 'bots talk');
    console.log('✓ bots contributed chat during the solo game');

    /* ---- rematch works locally too ---- */
    const rematch = page.doc.querySelector('[data-act="rematch"]');
    if (rematch) {
      click(page, rematch);
      await until(() => /Make your introductions/.test(text(page)), 'solo rematch');
      console.log('✓ local rematch returns to the lobby');
    }

    /* ---- online mode still works when a server exists ---- */
    const onlineIndex = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
    assert.ok(onlineIndex.includes('/socket.io/socket.io.js'), 'server build keeps the socket client');
    assert.ok(onlineIndex.includes('app.js'));
    console.log('✓ the hosted build is untouched by the static bundling');

    console.log('\nStatic build checks passed.');
  } catch (error) {
    console.error('\n✗ FAILED:', error.message);
    process.exitCode = 1;
  } finally {
    await sleep(200);
    process.exit(process.exitCode || 0);
  }
})();
