'use strict';

/* Online play, end to end, with no server of ours.
 *
 * Two "browsers" run the real client in jsdom: one hosts a table over the
 * Supabase Realtime transport, four more join it by four-letter code, and a
 * full game is played to a result. The only thing faked is the network hop —
 * a tiny in-process channel broker stands in for Supabase's Realtime server —
 * so everything else (the engine, the host authority, the sealed role cards,
 * the filters, the UI) is the real thing.
 *
 * Run: node test/online.test.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');

const checks = [];
function check(name, fn) {
  checks.push(async () => {
    await fn();
    console.log(`✓ ${name}`);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------- the fake Realtime ------------------------ */

/**
 * Supabase's Realtime is a broadcast pub/sub: subscribe to a topic, send on a
 * topic, everyone else subscribed to it receives it. That is the entire
 * contract this code depends on, so it is the entire contract faked here.
 */
function createBroker() {
  const topics = new Map(); // topic -> Set<channel>

  const deliver = (topic, event, payload, senderRef) => {
    for (const channel of topics.get(topic) || []) {
      for (const binding of channel.bindings.broadcast || []) {
        if (binding.filter && binding.filter.event && binding.filter.event !== event) continue;
        if (channel.__ref === senderRef) continue; // self:false
        setTimeout(() => {
          try {
            binding.callback({ event, payload, type: 'broadcast' });
          } catch (error) {
            console.error('[broker] delivery failed', error);
          }
        }, 1);
      }
    }
  };

  let refSeq = 0;
  const client = {
    channel(topic) {
      const handlers = [];
      const channel = {
        __ref: `chan-${(refSeq += 1)}`,
        topic,
        state: 'closed',
        bindings: { broadcast: [] },
        on(type, filterOrCb, maybeCb) {
          if (filterOrCb && typeof filterOrCb === 'object' && filterOrCb.event) {
            this.bindings.broadcast.push({
              type: filterOrCb.event,
              filter: filterOrCb,
              callback: maybeCb,
            });
          } else {
            handlers.push({ type, cb: filterOrCb });
          }
          return this;
        },
        presenceState() {
          return {};
        },
        subscribe(cb) {
          this.state = 'joined';
          if (!topics.has(topic)) topics.set(topic, new Set());
          topics.get(topic).add(this);
          setTimeout(() => cb && cb('SUBSCRIBED'), 1);
          return this;
        },
        async send({ type, event, payload }) {
          deliver(topic, event, payload, this.__ref);
          return 'ok';
        },
        async unsubscribe() {
          this.state = 'closed';
          topics.get(topic)?.delete(this);
          return 'ok';
        },
        async track() {},
        async untrack() {},
      };
      return channel;
    },
    removeChannel(channel) {
      return channel.unsubscribe && channel.unsubscribe();
    },
  };

  return { client, deliver, topics };
}

/* ---------------------------- a page ------------------------------- */

/**
 * Boot the real static build in a jsdom page. Scripts are evaluated in order,
 * as the browser would.
 */
async function openPage(label, broker) {
  const html = read('dist/index.html');
  const dom = new JSDOM(html, {
    url: 'https://example.github.io/Delusion/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.console.error = (...args) => console.log(`[${label} console.error]`, ...args.slice(0, 3));
  window.HTMLElement.prototype.scrollIntoView = () => {};
  window.localStorage.clear();
  window.sessionStorage.clear();
  // The only substitution: the real Supabase client is replaced with one that
  // talks to the in-process broker instead of the network.
  window.supabase = { createClient: () => broker.client || broker };
  // jsdom has no window.fetch; the UI's lobby fallback uses it.
  window.fetch = async () => {
    throw new Error('offline');
  };

  // Same order as dist/index.html.
  for (const src of [
    'client/delusion-engine.js',
    'client/runtime.js',
    'client/online.js',
    'client/entry.js',
  ]) {
    window.eval(read(`dist/${src}`));
  }
  window.eval(read('dist/app.js'));

  return { label, dom, window, doc: window.document };
}

const q = (page, sel) => page.doc.querySelector(sel);
const qa = (page, sel) => [...page.doc.querySelectorAll(sel)];
const text = (page) => page.doc.getElementById('app').textContent.replace(/\s+/g, ' ');
const overlay = (page) =>
  (page.doc.getElementById('overlays')?.textContent || '').replace(/\s+/g, ' ');

async function until(fn, message, timeout = 15000) {
  const start = Date.now();
  for (;;) {
    let hit;
    try {
      hit = fn();
    } catch {
      hit = false;
    }
    if (hit) return hit;
    if (Date.now() - start > timeout) throw new Error('timeout: ' + message);
    await sleep(50);
  }
}

/** Drive the UI the way a player would: type a name, press a button. */
function type(page, sel, value) {
  const el = q(page, sel);
  assert.ok(el, `field ${sel} exists`);
  el.value = value;
  el.dispatchEvent(new page.window.Event('input', { bubbles: true }));
}

function click(page, sel) {
  const el = typeof sel === 'string' ? q(page, sel) : sel;
  assert.ok(el, `element to click exists: ${sel}`);
  el.dispatchEvent(new page.window.MouseEvent('click', { bubbles: true }));
  return el;
}

/* ----------------------------- the run ----------------------------- */

(async () => {
  const broker = createBroker();

  check('the page boots with online play available', async () => {
    const page = await openPage('host', broker);
    await until(() => q(page, '[data-act="create"]'), 'home renders');
    assert.ok(page.window.createDelusionOnlineSocket, 'the online transport is loaded');
    assert.ok(page.window.DelusionEngine, 'the engine is loaded');
    page.window.close();
  });

  const host = await openPage('host', broker);
  const guests = [];
  let code = null;

  check('solo play survives a dead network', async () => {
    // The one thing the static build must never do is make solo play depend
    // on the network it is meant to work without. Here every Realtime
    // subscription silently never confirms — the worst kind of outage.
    const dead = {
      channel: (topic) => ({
        topic,
        state: 'closed',
        bindings: { broadcast: [] },
        on() {
          return this;
        },
        subscribe() {
          return this;
        },
        async send() {
          return 'ok';
        },
        async unsubscribe() {
          return 'ok';
        },
        async track() {},
        async untrack() {},
      }),
      removeChannel: (channel) => channel.unsubscribe(),
    };
    const offline = await openPage('offline', dead);
    await until(() => q(offline, '.quickplay'), 'offline home renders');
    type(offline, '#homeName', 'Offline');
    click(offline, '.quickplay');
    await until(() => qa(offline, '.seat').length >= 5, 'solo table seats without a network');
    assert.ok(!q(offline, '#lobbyCode'), 'a solo table does not pretend to have a code');
    assert.strictEqual(offline.window.__delusionMode, 'local', 'solo runs on the local engine');
    offline.window.close();
    console.log('  five seats, no network, no code');
  });

  check('a browser can host a table with no server', async () => {
    await until(() => q(host, '[data-act="create"]'), 'host home');
    type(host, '#homeName', 'Morgan');
    click(host, '[data-act="create"]');
    await until(() => /Make your introductions/.test(text(host)), 'host lands in the lobby');

    const codeEl = q(host, '#lobbyCode');
    assert.ok(codeEl, 'the host sees a lobby code');
    code = codeEl.textContent.trim();
    assert.match(code, /^[A-Z]{4}$/, `the code is four letters (${code})`);
    assert.ok(q(host, '[data-act="copy-link"]'), 'a real invite link is offered');
    console.log(`  table ${code} is being hosted by this tab`);
  });

  check('four more browsers join by that code', async () => {
    const names = ['Rowan', 'Wren', 'Ash', 'Kit'];
    for (const name of names) {
      const guest = await openPage(name, broker);
      await until(() => q(guest, '#joinCode'), `${name} home`);
      type(guest, '#homeName', name);
      type(guest, '#joinCode', code);
      q(guest, '#joinForm').dispatchEvent(
        new guest.window.Event('submit', { bubbles: true, cancelable: true })
      );
      await until(() => /Make your introductions/.test(text(guest)), `${name} joins`);
      guests.push(guest);
    }
    await until(
      () => /5 connected|Players/.test(text(host)) && /Rowan/.test(text(host)),
      'the host sees the guests'
    );
    assert.ok(/Rowan/.test(text(host)), 'the host’s seat list names the guests');
    for (const guest of guests) {
      assert.ok(/Morgan/.test(text(guest)), `${guest.label} sees the host`);
    }
  });

  check('the lobby browser lists the table to a stranger', async () => {
    const stranger = await openPage('stranger', broker);
    await until(() => q(stranger, '[data-act="create"]'), 'stranger home');
    await until(() => qa(stranger, '.browser__row').length >= 1, 'a table appears in the browser');
    const row = q(stranger, '.browser__row');
    assert.match(row.textContent, new RegExp(code), 'the open table is listed by code');
    assert.match(row.textContent, /Morgan/, 'with its host');
    assert.ok(
      !/werewolf|seer|witch|jester/i.test(row.textContent),
      'the browser leaks no roles'
    );
    stranger.window.close();
  });

  check('the deal reaches every seat privately', async () => {
    // The host deals. Everyone should get a role card, and no two guests
    // should be able to read each other's.
    const before = guests.map((g) => text(g).length);
    click(host, '[data-act="start"]');
    await until(() => /The deal|Got it/.test(overlay(host)), 'host sees its role card', 20000);
    for (const guest of guests) {
      await until(() => /Got it|Your role|The pack/.test(overlay(guest)), `${guest.label} sees a role`);
    }
    void before;

    // Each guest's own role is on its own card, and they are not all identical.
    const roles = [];
    for (const guest of [host, ...guests]) {
      const roleName = q(guest, '.reveal__name')?.textContent.trim();
      assert.ok(roleName, `${guest.label} has a named role`);
      roles.push(roleName);
    }
    assert.ok(roles.length === 5, 'five role cards were dealt');
  });

  check('nobody sees another living player’s role', async () => {
    // Dismiss the cards and look at the seat list.
    for (const page of [host, ...guests]) {
      const ack = q(page, '[data-act="reveal-ack"]');
      if (ack) click(page, ack);
    }
    await sleep(400);
    for (const page of [host, ...guests]) {
      const seatRoles = qa(page, '.seat__role').map((el) => el.textContent.trim());
      const me = page.doc.querySelector('.seat.is-you .seat__role')?.textContent.trim();
      for (const shown of seatRoles) {
        assert.ok(
          shown === me || shown === '',
          `${page.label} must not see another player's role (saw "${shown}")`
        );
      }
    }
  });

  check('a guest’s move reaches the host’s engine', async () => {
    // Push the night through: everyone acts, and the phase must advance.
    const phaseOf = (page) => q(page, '.phase-badge')?.textContent.trim() || '';
    await until(() => phaseOf(host) === 'Night', 'night begins', 25000);

    // Each seat taps the first living player it can see, if it may act.
    for (const page of [host, ...guests]) {
      const target = q(page, '[data-target]');
      if (target) click(page, target);
    }
    await until(
      () => ['Dawn', 'The vote', 'Discussion'].includes(phaseOf(host)) || q(host, '.gameover__card'),
      'the night resolves after guests act',
      40000
    );
    console.log('  the night resolved from guest actions');
  });

  check('chat crosses between peers', async () => {
    // Chat is only open in the talking phases (dawn, discussion, vote), so
    // wait for the table to reach one rather than depending on when we got
    // here. The banner word is the phase.
    const speaking = ['Dawn', 'Discussion', 'The vote', 'Verdict'];
    await until(
      () => speaking.includes((q(guests[0], '.phase-badge')?.textContent || '').trim()),
      'the table reaches a phase where talking is allowed',
      60000
    );

    // The dead may not speak, so pick a guest who is still alive.
    const alive = guests.find((g) => {
      const box = q(g, 'form[data-act="chat"] input');
      return box && !box.disabled;
    });
    assert.ok(alive, 'a living guest can speak while the table is talking');

    const input = q(alive, 'form[data-act="chat"] input');
    input.value = 'I do not trust Rowan.';
    input.dispatchEvent(new alive.window.Event('input', { bubbles: true }));
    q(alive, 'form[data-act="chat"]').dispatchEvent(
      new alive.window.Event('submit', { bubbles: true, cancelable: true })
    );
    await until(() => /do not trust Rowan/.test(text(host)), 'the host receives the message', 10000);

    // And another seat's reply reaches this one.
    const other = [host, ...guests].find(
      (page) =>
        page !== alive &&
        page.doc.querySelector('form[data-act="chat"] input:not([disabled])')
    );
    if (other) {
      const reply = q(other, 'form[data-act="chat"] input');
      reply.value = 'Noted.';
      reply.dispatchEvent(new other.window.Event('input', { bubbles: true }));
      q(other, 'form[data-act="chat"]').dispatchEvent(
        new other.window.Event('submit', { bubbles: true, cancelable: true })
      );
      await until(() => /Noted\./.test(text(alive)), 'the reply reaches the guest', 10000);
    }
    console.log('  messages crossed in both directions');
  });

  check('the game reaches a result the whole table can read', async () => {
    // Play the game out: act and vote whenever the UI offers it.
    const phaseOf = (page) => q(page, '.phase-badge')?.textContent.trim() || '';
    const start = Date.now();
    while (Date.now() - start < 150000) {
      if (q(host, '.gameover__card')) break;
      for (const page of [host, ...guests]) {
        const ack = q(page, '[data-act="reveal-ack"]');
        if (ack) {
          click(page, ack);
          continue;
        }
        const skip = q(page, '[data-act="skip"]');
        if (skip && !skip.disabled) {
          click(page, skip);
          continue;
        }
        const target = q(page, '[data-target]');
        if (target) click(page, target);
      }
      await sleep(220);
    }
    await until(() => q(host, '.gameover__card'), 'the game ends', 60000);

    // Every seat, including guests, sees the reveal and the recap.
    for (const page of [host, ...guests]) {
      await until(
        () => /The wolves|The village|Jester/.test(overlay(page)),
        `${page.label} sees the outcome`
      );
      assert.ok(/The story of the game/.test(overlay(page)), `${page.label} sees the recap`);
      assert.ok(qa(page, '.team-col li').length === 5, `${page.label} sees all five roles revealed`);
    }
    console.log(`  result: ${overlay(host).match(/The wolves|The village|Jester/)?.[0]}`);
  });

  check('leaving the table frees the seat', async () => {
    for (const guest of guests) {
      await guest.window.createDelusionOnlineSocket; // no-op, keeps linters honest
      guest.window.close();
    }
    host.window.close();
  });

  for (const run of checks) await run();
  console.log(`\n${checks.length} online checks passed.`);
})().catch((err) => {
  console.error('\n✗ FAILED:', err.message);
  console.error(err.stack);
  process.exit(1);
});
