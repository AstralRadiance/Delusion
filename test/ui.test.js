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

const PORT = 3997;
const ORIGIN = `http://127.0.0.1:${PORT}`;
const SPEED = 10; // phases run ~10x faster; night ≈ 4s, discussion ≈ 9s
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

  const ioScript = await (await fetch(ORIGIN + '/socket.io/socket.io.js')).text();
  window.eval(ioScript);
  const appScript = await (await fetch(ORIGIN + '/app.js')).text();
  window.eval(appScript);
  return { dom, window, doc: window.document, name };
}

const text = (page) => page.doc.getElementById('app').textContent.replace(/\s+/g, ' ');
const overlayText = (page) =>
  (page.doc.getElementById('overlays')?.textContent || '').replace(/\s+/g, ' ');
const q = (page, sel) => page.doc.querySelector(sel);
const qa = (page, sel) => [...page.doc.querySelectorAll(sel)];

async function until(fn, message, timeout = 9000) {
  const start = Date.now();
  for (;;) {
    if (fn()) return true;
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
    assert.strictEqual(qa(host, '.role-strip li').length, 4);
    assert.match(text(host), /Create a lobby/);
    console.log('✓ home page renders hero, cast strip and join form');

    // Missing name is caught in the client
    click(host, '[data-act="create"]');
    await sleep(120);
    assert.match(text(host), /Enter a name/);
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
    await until(() => q(host, '.phase-badge') && q(host, '.phase-badge').textContent.trim() === 'Night', 'night phase', 15000);
    const wolfPage = [host, ...guests].find((p) => q(p, '.you-role__title')?.textContent.includes('Werewolf'));
    const seerPage = [host, ...guests].find((p) => q(p, '.you-role__title')?.textContent.includes('Seer'));
    assert.ok(wolfPage, 'a wolf sees their role card');
    assert.ok(q(wolfPage, '.pack-list'), 'wolf sees the pack list');
    assert.match(text(host), /Muted at night/);
    console.log('✓ night view: role card, muted chat, phase badge');

    const targetSeat = qa(wolfPage, '.seat[data-target]')[0];
    assert.ok(targetSeat, 'wolf can target a seat');
    click(wolfPage, targetSeat);
    await until(() => text(wolfPage).includes('The pack has chosen') || text(wolfPage).includes('1 of 1'), 'wolf choice registered');
    console.log('✓ tapping a seat submits the night action');

    if (seerPage) {
      const seerTarget = qa(seerPage, '.pick-btn[data-target]')[0];
      if (seerTarget) click(seerPage, seerTarget);
      await until(() => text(seerPage).includes('Werewolf') || text(seerPage).includes('Not a wolf'), 'seer learns');
      console.log('✓ seer sees the investigation result in the sidebar');
    }

    /* ---------------- dawn / discussion / vote ---------------- */
    await until(() => q(host, '.phase-badge').textContent.trim() === 'Dawn', 'dawn', 15000);
    assert.match(text(host), /Dawn report/);
    console.log('✓ dawn shows the report column');

    await until(() => q(host, '.phase-badge').textContent.trim() === 'Discussion', 'discussion', 15000);
    await until(() => qa(host, '.seat[data-target]').length === 0, 'no targeting while discussing');
    console.log('✓ discussion has no vote targets');

    const hostIsHost = !!q(host, '[data-act="skip"]');
    assert.ok(hostIsHost, 'host can skip');
    click(host, '[data-act="skip"]');
    await until(() => q(host, '.phase-badge').textContent.trim() === 'The vote', 'vote', 20000);
    const voters = [host, ...guests].filter((p) => !/You are dead/.test(text(p)));
    const voter = voters[0];
    const voteTarget = q(voter, '.seat[data-target]');
    assert.ok(voteTarget, 'vote targets available');
    click(voter, voteTarget);
    await until(() => /Your vote is in/.test(text(voter)), 'vote registered');
    console.log('✓ vote submission renders confirmation');

    // remain seated: finish the vote quickly so the overlay path is exercised
    for (const p of voters.slice(1)) {
      const t = q(p, '.seat[data-target]');
      if (t) click(p, t);
      await sleep(60);
    }
    await until(() => q(host, '.verdict__card') || q(host, '.gameover__card'), 'verdict or game over', 12000);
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
        () => q(host, '.phase-badge')?.textContent.trim() === 'The vote' || q(host, '.gameover__card'),
        'next vote',
        40000
      );
      if (q(host, '.gameover__card')) break;
      for (const p of [host, ...guests]) {
        voteForWolf(p);
        await sleep(70);
      }
      await until(
        () => q(host, '.gameover__card') || q(host, '.phase-badge')?.textContent.trim() !== 'The vote',
        'vote resolved',
        20000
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

    console.log('\nUI checks passed.');
  } catch (error) {
    console.error('\n✗ FAILED:', error.message);
    console.error('\n--- server log ---\n' + log.slice(-2500));
    process.exitCode = 1;
  } finally {
    server.kill('SIGTERM');
    await sleep(150);
    process.exit(process.exitCode || 0);
  }
})();
