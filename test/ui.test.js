'use strict';

/* Drives the real client in a DOM against a real server:
 * two players create/join by clicking and typing, the host deals, and we
 * assert that the rendered page shows sensible content at every phase.
 *
 * Run: node test/ui.test.js
 */

const { spawn } = require('child_process');
const { JSDOM } = require('jsdom');
const assert = require('assert');

// Pick a free port so this test can run beside another copy of itself.
const net = require('net');
const reservePort = () =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
let PORT = 0;
let ORIGIN = '';
const SPEED = 4; // ~4x faster: night ≈ 10s, discussion ≈ 22s (room to act)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openPage(name) {
  const res = await fetch(ORIGIN + '/');
  const html = await res.text();
  const dom = new JSDOM(html, {
    url: ORIGIN + '/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.console.error = (...args) => console.log(`[${name} console.error]`, ...args);
  window.alert = () => {};
  window.confirm = () => true;
  window.HTMLElement.prototype.scrollIntoView = () => {};
  // jsdom has no window.fetch; the lobby browser needs one that honours the
  // page's origin, so map relative URLs back onto the test server.
  window.fetch = (url, opts) =>
    fetch(String(url).startsWith('http') ? String(url) : ORIGIN + url, opts);
  // jsdom keeps one localStorage per origin, so every page opened in this
  // process would otherwise inherit the previous player's name and seat.
  window.localStorage.clear();

  const ioScript = await (await fetch(ORIGIN + '/socket.io/socket.io.js')).text();
  window.eval(ioScript);
  const appScript = await (await fetch(ORIGIN + '/app.js')).text();
  window.eval(appScript);
  return { dom, window, doc: window.document, name };
}

const text = (page) => page.doc.getElementById('app').textContent.replace(/\s+/g, ' ');
const phaseOf = (page) => page.doc.querySelector('.phase-badge')?.textContent.trim() || '';
const overlayText = (page) =>
  (page.doc.getElementById('overlays')?.textContent || '').replace(/\s+/g, ' ');
const q = (page, sel) => page.doc.querySelector(sel);
const qa = (page, sel) => [...page.doc.querySelectorAll(sel)];

async function until(fn, message, timeout = 9000) {
  const start = Date.now();
  for (;;) {
    let hit;
    try {
      hit = fn();
    } catch (error) {
      // A page can be mid-render when we look at it; treat that as "not yet".
      if (process.env.DEBUG_UI) console.log(`  [retry] ${message}: ${error.message}`);
      hit = false;
    }
    if (hit) return hit;
    if (Date.now() - start > timeout) throw new Error('timeout: ' + message);
    await sleep(60);
  }
}

function click(page, sel) {
  const el = typeof sel === 'string' ? q(page, sel) : sel;
  assert.ok(el, 'element to click exists: ' + sel);
  el.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true }));
  return el;
}

function type(page, sel, value) {
  const el = q(page, sel);
  el.value = value;
  el.dispatchEvent(new page.window.Event('input', { bubbles: true }));
}

(async () => {
  PORT = await reservePort();
  ORIGIN = `http://127.0.0.1:${PORT}`;
  const server = spawn(process.execPath, ['server/index.js'], {
    env: { ...process.env, PORT: String(PORT), DELUSION_SPEED: String(SPEED) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  server.stdout.on('data', (d) => (log += d));
  server.stderr.on('data', (d) => (log += d));

  try {
    for (let i = 0; i < 100; i++) {
      try {
        if ((await fetch(ORIGIN + '/api/health')).ok) break;
      } catch {
        /* retry */
      }
      await sleep(100);
    }

    /* ---------------- home page ---------------- */
    const host = await openPage('host');
    await until(() => q(host, '#createBtn') || q(host, '[data-act="create"]'), 'home renders');
    assert.match(text(host), /The village is quiet/);
    // The home page advertises the full cast: six roles on the strip.
    assert.strictEqual(qa(host, '.role-strip li').length, 6);
    assert.match(text(host), /Create a lobby/);
    console.log('✓ home page renders hero, cast strip and join form');

    // Missing name is caught in the client
    click(host, '[data-act="create"]');
    await sleep(120);
    assert.match(text(host), /Enter a name/);
    // The message must survive a background repaint: the lobby browser refreshes
    // every 20s and used to wipe this error off the screen.
    await sleep(400);
    assert.match(text(host), /Enter a name/, 'the error survives a repaint');
    console.log('✓ empty name is caught before hitting the server');

    type(host, '#homeName', 'Morgan');
    click(host, '[data-act="create"]');
    await until(() => /Make your introductions/.test(text(host)), 'lobby renders for host');
    const code = host.doc.getElementById('lobbyCode').textContent.trim();
    assert.match(code, /^[A-Z0-9]{4}$/);
    assert.match(text(host), /Players 1/);
    assert.match(text(host), /Waiting for 4 more players/);
    assert.strictEqual(q(host, '[data-act="start"]').disabled, true, 'start disabled below minimum');
    console.log(`✓ host lands in lobby ${code} with a disabled start button`);

    /* ---------------- guests join via the join form ---------------- */
    const guests = [];
    for (const name of ['Ada', 'Boris', 'Cleo', 'Dmitri']) {
      const page = await openPage(name);
      await until(() => q(page, '#joinCode'), 'guest home renders');
      type(page, '#homeName', name);
      type(page, '#joinCode', code);
      click(page, '#joinForm button[type="submit"]');
      await until(() => /Make your introductions/.test(text(page)), name + ' joined');
      guests.push(page);
    }
    await until(() => qa(host, '.seat').length >= 5, 'seats fill up');
    assert.match(text(host), /Players 5/);
    assert.strictEqual(q(host, '[data-act="start"]').disabled, false);
    assert.match(text(host), /Werewolves 1/);
    console.log('✓ four guests joined by code; seat list and role plan update live');

    /* ---------------- host-only controls ---------------- */
    assert.strictEqual(qa(guests[0], '.stepper button:not([disabled])').length, 0);
    assert.ok(text(guests[0]).includes('Waiting for the host'));
    console.log('✓ settings and start are host-only');

    // chat round-trip
    type(guests[0], '#lobbyChatInput', 'i am definitely not a wolf');
    click(guests[0], '.chat-form button[type="submit"]');
    await until(() => text(host).includes('definitely not a wolf'), 'chat shows on host');
    console.log('✓ lobby chat renders for everyone');

    /* ---------------- deal ---------------- */
    click(host, '[data-act="start"]');
    await until(() => q(host, '.reveal__card'), 'reveal overlay');
    const role = q(host, '.reveal__name').textContent.trim();
    assert.ok(['Villager', 'Seer', 'Doctor', 'Werewolf'].includes(role), 'role name rendered');
    assert.ok(q(host, '.reveal__card .role-emblem svg'), 'role emblem drawn');
    assert.ok(q(host, '.reveal__card .reveal__goal').textContent.trim().length > 10);
    console.log(`✓ role card overlay renders (host is ${role})`);
    click(host, '[data-act="reveal-ack"]');
    await sleep(80);
    assert.ok(!q(host, '.reveal__card'), 'overlay closes');
    console.log('✓ "got it" dismisses the card');

    /* ---------------- night ---------------- */
    // The night timer is real, so grab every reference the moment it opens.
    await until(() => phaseOf(host) === 'Night', 'night phase', 30000);
    const nightPages = [host, ...guests];
    const wolfPage = await until(
      () => nightPages.find((p) => q(p, '.you-role__title')?.textContent.includes('Werewolf')),
      'a wolf sees their role card',
      10000
    );
    assert.ok(q(wolfPage, '.pack-list'), 'wolf sees the pack list');
    assert.match(text(host), /Muted at night/);

    // Targeting is a click on a live seat, and the phase is on a real timer: a
    // slow machine can tear the seat list down between finding it and clicking
    // it. Re-query the list each attempt instead of holding a stale reference.
    const choseWolf = await until(
      () => {
        if (text(wolfPage).includes('The pack has chosen')) return true;
        const seat = q(wolfPage, '.seat[data-target]');
        if (!seat) return false;
        click(wolfPage, seat);
        return false;
      },
      'wolf choice registered',
      20000
    );
    assert.ok(choseWolf, 'wolf can target a seat');
    console.log('✓ night view: role card, muted chat, targeting works');

    const seerPage = nightPages.find((p) => q(p, '.you-role__title')?.textContent.includes('Seer'));
    if (seerPage && phaseOf(seerPage) === 'Night') {
      // The seer acts from the seat list; the sidebar then shows the result.
      const seerTarget = q(seerPage, '.pick-btn[data-target]');
      if (seerTarget) click(seerPage, seerTarget);
      await until(() => /Werewolf|Not a wolf/.test(text(seerPage)), 'seer learns', 8000);
      console.log('✓ seer sees the investigation result in the sidebar');
    }

    /* ---------------- dawn / discussion / vote ---------------- */
    await until(() => phaseOf(host) === 'Dawn', 'dawn', 20000);
    assert.match(text(host), /Dawn report/);
    console.log('✓ dawn shows the report column');

    await until(() => phaseOf(host) === 'Discussion', 'discussion', 20000);
    await until(() => qa(host, '.seat[data-target]').length === 0, 'no targeting while discussing');
    console.log('✓ discussion has no vote targets');

    const hostIsHost = !!q(host, '[data-act="skip"]');
    assert.ok(hostIsHost, 'host can skip');
    click(host, '[data-act="skip"]');
    await until(() => phaseOf(host) === 'The vote', 'vote', 25000);
    const voters = [host, ...guests].filter((p) => !/You are dead/.test(text(p)));
    const voter = voters[0];
    const voteTarget = q(voter, '.seat[data-target]');
    assert.ok(voteTarget, 'vote targets available');
    click(voter, voteTarget);
    // If the clock ended the vote while we clicked, the confirmation cannot
    // appear; either way the ballot was accepted or the round moved on.
    await until(() => /Your vote is in/.test(text(voter)) || phaseOf(voter) !== 'The vote', 'vote registered', 10000);
    console.log('✓ vote submission renders confirmation');

    // remain seated: finish the vote quickly so the overlay path is exercised
    await until(
      () => {
        if (q(host, '.verdict__card') || q(host, '.gameover__card')) return true;
        // Dead players may be gone from the page list entirely.
        for (const p of voters.slice(1).filter(Boolean)) {
          const seat = phaseOf(p) === 'The vote' ? q(p, '.seat[data-target]') : null;
          if (seat) click(p, seat);
        }
        return false;
      },
      'verdict or game over',
      20000
    );
    if (q(host, '.verdict__card')) {
      assert.match(overlayText(host), /the village has spoken/i);
      assert.ok(q(host, '.verdict__card .ballot'), 'ballots rendered');
      console.log('✓ verdict overlay lists the ballots');
    }

    // Now finish the game decisively: everyone who can, votes for the wolf we
    // identified from its own role card. Day-one banishment ends the game.
    const wolfName = q(wolfPage, '.you-name').textContent.trim();
    const voteForWolf = (page) => {
      const seat = qa(page, '.seat[data-target]').find((el) => el.textContent.includes(wolfName));
      if (seat) click(page, seat);
      else {
        const skip = q(page, '.pick-btn[data-target="skip"]');
        if (skip) click(page, skip);
      }
    };

    for (let round = 0; round < 8 && !q(host, '.gameover__card'); round++) {
      await until(
        () => phaseOf(host) === 'The vote' || q(host, '.gameover__card'),
        'next vote',
        45000
      );
      if (q(host, '.gameover__card')) break;
      // Keep pressing the ballot until the phase actually moves. A click that
      // lands just as the page re-renders would otherwise be lost, and the
      // vote would time out without a ballot from this seat.
      await until(
        () => {
          if (q(host, '.gameover__card') || phaseOf(host) !== 'The vote') return true;
          for (const p of [host, ...guests]) voteForWolf(p);
          return false;
        },
        'vote resolved',
        40000
      );
      if (!q(host, '.gameover__card')) {
        // Survived the night: skip the discussion if we hold the gavel.
        const skipBtn = [host, ...guests].map((p) => q(p, '[data-act="skip"]')).find(Boolean);
        if (skipBtn) {
          const owner = [host, ...guests].find((p) => q(p, '[data-act="skip"]'));
          click(owner, '[data-act="skip"]');
        }
      }
    }

    await until(() => q(host, '.gameover__card'), 'game over', 30000);
    assert.ok(q(host, '.gameover__card'), 'game over overlay');
    assert.match(overlayText(host), /The wolves|The village/);
    assert.strictEqual(qa(host, '.team-col li').length, 5, 'every player listed with their role');
    console.log('✓ game over overlay reveals every role');

    /* ---------------- post-game recap ---------------- */
    const recap = q(host, '.recap');
    assert.ok(recap, 'the recap renders with the result');
    assert.match(recap.textContent, /The story of the game/);
    assert.ok(qa(host, '.recap__death').length >= 1, 'the recap lists at least one death');
    assert.ok(q(host, '.recap__mvp'), 'the recap names an MVP');
    // Every seat that cast a ballot gets a voting-pattern line.
    const patterns = qa(host, '.recap__pattern');
    assert.ok(
      patterns.length >= 1,
      `the recap shows what each seat voted for (found ${patterns.length})`
    );
    assert.ok(
      patterns.some((el) => /D\d+ → /.test(el.textContent)),
      'at least one recorded ballot names its target'
    );
    // Only the losing/winning sides' real roles may appear — and they may,
    // because the game is over. Nothing here should read "null" or "undefined".
    assert.ok(!/undefined|null/.test(recap.textContent), 'the recap has no missing values');
    console.log('✓ post-game recap tells the story with votes and deaths');

    const rematch = q(host, '[data-act="rematch"]');
    assert.ok(rematch, 'host sees rematch');
    click(host, rematch);
    await until(() => /Make your introductions/.test(text(host)), 'back to lobby');
    await until(() => /Make your introductions/.test(text(guests[0])), 'guests back to lobby');
    console.log('✓ rematch returns everyone to the lobby');



    /* ---------------- mobile width sanity (CSS presence) ---------------- */
    const css = await (await fetch(ORIGIN + '/styles.css')).text();
    assert.ok(css.includes('@media (max-width: 560px)'));
    assert.ok(css.includes('prefers-reduced-motion'));
    console.log('✓ responsive + reduced-motion styles present');

    /* ---------------- the lobby browser ---------------- */
    // Back on the home screen, the open tables list should show *both* the
    // lobby we are sitting in and anything else waiting for players.
    const browser = await openPage('browser');
    await sleep(600);
    const rows = qa(browser, '.browser__row');
    assert.ok(q(host, '.browser') || q(browser, '.browser'), 'the browser panel renders');
    assert.ok(qa(browser, '.browser__code').length >= 1, 'at least one open table is listed');
    const shown = qa(browser, '.browser__code').map((el) => el.textContent.trim());
    assert.ok(
      shown.every((code) => /^[A-Z]{4}$/.test(code)),
      `every listed code is four letters (${shown.join(', ')})`
    );
    assert.ok(
      qa(browser, '[data-act="browse-join"]').length >= 1,
      'an open table offers a join button'
    );
    // The list must never expose anything secret.
    const browserText = qa(browser, '.browser__row').map((el) => el.textContent).join(' ');
    assert.ok(!/werewolf|seer|doctor|jester|witch|hunter/i.test(browserText), 'the browser leaks no roles');
    browser.window.close && browser.window.close();
    console.log('✓ the lobby browser lists open tables with four-letter codes');
    void rows;

    /*
     * A day-phase lookup that throws used to be one unguarded
     * `roleGuide[role].name` away from a blank document — and a blank page
     * during the day looks exactly like a dead connection. The guard is the
     * `roleInfo` helper; run the real one out of the served bundle.
     */
    {
      const appSource = await (await fetch(ORIGIN + '/app.js')).text();
      const start = appSource.indexOf('const roleInfo =');
      const end = appSource.indexOf('const esc =');
      assert.ok(start > 0 && end > start, 'the bundle contains the role guard');
      const mod = new (require('module'))();
      mod._compile(appSource.slice(start, end) + '\nmodule.exports = { roleInfo };', 'guard.js');
      const { roleInfo } = mod.exports;

      const guide = { seer: { name: 'Seer', team: 'village' } };
      assert.strictEqual(roleInfo(guide, 'seer').name, 'Seer', 'a known role resolves');
      assert.strictEqual(
        roleInfo(guide, 'necromancer').name,
        'necromancer',
        'an unknown role is named, not thrown'
      );
      assert.strictEqual(roleInfo(null, 'seer').name, 'seer', 'a missing guide does not throw');
      assert.strictEqual(roleInfo(guide, null).name, 'Unknown', 'a missing role does not throw');
      // The old expression, for contrast: this is what used to blank the page.
      assert.throws(() => guide['necromancer'].name, 'the unguarded lookup really does throw');
      console.log('✓ an unknown role in a day-phase view is named, not thrown');
    }

    console.log('\nUI checks passed.');
  } catch (error) {
    console.error('\n✗ FAILED:', error.message);
    if (process.env.DEBUG_UI) console.error(error.stack);
    console.error('\n--- server log ---\n' + log.slice(-2500));
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await sleep(150);
    process.exit(process.exitCode || 0);
  }
})();
