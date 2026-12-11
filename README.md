# Delusion

A real-time social deduction game. Villagers and werewolves sit at the same table:
the wolves hunt by night, and by day the village argues, accuses, and votes.

Five to sixteen players, one shared four-letter code, no accounts and no downloads.

**Just want to play?** Open
**[astralradiance.github.io/Delusion](https://astralradiance.github.io/Delusion/)**.
Everything is there — create a table, share the code, or play solo against bots
with no network at all. Nothing to install, nothing to sign up for, no server of
your own to run.

- **[Play with people](#playing-with-people)** — one player's browser hosts the
  table; everyone else joins with a code.
- **[Play alone](#playing-alone)** — the engine runs in the page against bots,
  online or offline.
- **[Run the server](#run-it)** — if you want spectating, persistence and a
  ref that outlives any one browser tab.

---

## Contents

- [Run it](#run-it)
- [Playing with people](#playing-with-people)
- [Playing alone](#playing-alone)
- [How hosting in a browser works](#how-hosting-in-a-browser-works)
- [The lobby browser](#the-lobby-browser)
- [Spectating](#spectating)
- [Reconnecting](#reconnecting)
- [Roles](#roles)
- [Voting records](#voting-records)
- [The post-game recap](#the-post-game-recap)
- [Static build (GitHub Pages)](#static-build-github-pages)
- [Keeping games alive (Supabase)](#keeping-games-alive-supabase)
- [How the bots think](#how-the-bots-think)
- [How a round plays out](#how-a-round-plays-out)
- [Layout](#layout)
- [Tests](#tests)
- [Not built yet](#not-built-yet)

---

## Run it

```bash
npm install
npm test             # every suite, including a five-player game over a fake Realtime
npm run dev          # a normal server on http://localhost:3000
```

Needs Node 18+. You do **not** need this to play: the published site hosts
tables in browsers. Run it if you want [spectating](#spectating), games that
survive a restart ([Supabase](#keeping-games-alive-supabase)), or a table that
does not depend on anybody's tab staying open.

## Playing with people

Creating a table on the home page gives you a **four-letter code**, and that
code is the whole invite system. It works the same whether you opened the
published site or a local server.

- **Letters only.** The alphabet skips `I` and `O`, so the code cannot be
  misread as `1` or `0` when it is read down a phone line. Everything the player
  types is normalised: lower case, stray spaces and hyphens all land on the same
  table.
- **Join by typing it**, pick it from the lobby browser, or open the invite link
  (`/?lobby=ABCD`, which pre-fills the code and asks for a name).
- **Every seat is a browser.** Phone, laptop, tablet — no install, no account.
- **The host deals.** Once five players are seated the host can start; bots can
  fill any empty seat, so four friends plus a bot is a real game.

A wrong code says so plainly ("No table with that code"), and a code shorter than
four letters is caught before it leaves the page.

## Playing alone

**Play solo against bots** on the home page seats four bots and deals in one
click. The engine for a solo table runs in a Web Worker inside the page: no
network call is made, and the game works in a tunnel, on a plane, or with
`?mode=local`.

Nothing about solo changes when you are online — it is the same rules, the same
bots and the same recap, just without the socket.

## How hosting in a browser works

There is no server behind the published site, so one browser is the server. The
tab that creates a table runs the real game engine; everyone else is a guest
holding a thin client.

```
  host tab  ──  authoritative game engine (server/game.js, unchanged)
      │            ├─ referees every move, holds every role
      │            └─ broadcasts the public board
      │
  Realtime broadcast channel  "delusion:game:ABCD"
      │
  ├── guest 1     sends moves, renders the board it is given
  ├── guest 2
  └── guest n
```

The transport is [Supabase Realtime](https://supabase.com/docs/guides/realtime)
broadcast — a public pub/sub channel, not a database. There are no tables to
create, no policies to write and no migrations to run; the publishable key ships
in the build because it is designed to be public.

**What guests can and cannot see.** A guest is sent the *public* board: seats,
phase, the clock, votes, chat, the dead. It is the same view the server sends a
spectator — no role is in it, and nothing in it marks who the wolves are.

Everything private travels separately, sealed to a single seat with a key
derived from that seat's own token, so another guest reading the channel sees
ciphertext:

- **the role card**, at the deal and again for a seat that reconnects
- **the notes** — a seer's visions, the witch's private log — resent whenever
  they change, because the board has nowhere to carry them

Both use AES-GCM through `crypto.subtle`. Seats on a browser without WebCrypto
fall back to a token-keyed stream cipher; the threat here is a curious player on
the same channel, not a cryptanalyst, and the host can read the plaintext
anyway.

**The honest caveats**, because they matter more than a feature list:

- **The host's tab is the authority.** It has to stay open. If it is closed or
  refreshed, the table ends and guests are told so. This is the price of having
  no server. Closing it asks first, and a backgrounded tab catches its clock up
  when it wakes rather than silently stalling the table.
- **The host can read every role.** The engine is their tab, so a determined
  host can inspect their own traffic. Play with people you would play a board
  game with; the same is true of a physical game and a peeking dealer.
- **No spectating in this mode.** A watcher would need a second copy of the
  game, and the only copy is the host's. The **Watch** button is greyed out and
  says why — see [Spectating](#spectating) for what a server can do.
- **Nothing is saved.** Close every tab and the game is gone.

## The lobby browser

The home page lists every table that is open right now: the host's name, how
many humans are seated, and how full it is. One tap joins it.

In the browser-hosted build the list is itself a Realtime presence channel
(`delusion:lobby`): a host announces its table when it opens and every twelve
seconds after, and listings expire on their own once the host stops announcing.
Under a real server the same panel is fed by `GET /api/lobbies`.

Either way it deliberately exposes nothing else — a code, a seat count, a phase.
No roles, no chat, no tokens. A browser list is an invitation, not a window.

```json
{ "code": "QKRT", "players": 4, "humans": 2, "maxPlayers": 16,
  "host": "Morgan", "inProgress": false }
```

## Spectating

**Only the Node server can do this.** Spectators need somebody to hold the game
who is not a player, and in the browser-hosted mode that somebody is the host's
tab. The published site greys out **Watch** and explains it rather than opening
a window that would either leak roles or show nothing.

With `npm start`, tables that have already dealt can be watched. Spectators are a
separate kind of connection: they get the public board and nothing more.

- no living player's role, not even the wolves' pack list
- no night choices, no seer notes, no private log
- no chat, no votes, no night actions

That is deliberate. A watcher is usually on a call with the people playing, so
anything a spectator could see would leak. The dead are different: they were
seated, they already earned the truth, and they see the board in full.

Open `/watch/ABCD`, or press **Watch** in the lobby browser.

## Reconnecting

Losing the socket does not lose your seat.

The client says what is happening — a banner ("Reconnecting… · Holding your
seat.") instead of a game that appears to have frozen — and the stored session
token in `localStorage` is replayed on reconnection. A seat opened in a second tab
takes over cleanly and the older tab is told so.

- **With a server** the game keeps running while you are away: the phase clock
  is the server's, and you come back to wherever the table has got to.
- **Browser-hosted** the table lives in the host's tab. If a *guest* refreshes,
  it rejoins by its token and is resealed its role card. If the *host* refreshes,
  the table is over — see the caveats above.

## Roles

| Role | Team | Night action |
| --- | --- | --- |
| **Villager** | Village | None — reason, talk and vote |
| **Seer** | Village | Investigates one player and learns if they are a werewolf |
| **Doctor** | Village | Protects one player from the wolves |
| **Hunter** | Village | No night action — takes one player with them when they die |
| **Witch** | Village | One saving draught and one poison, for the whole game |
| **Werewolf** | Wolves | The pack secretly picks one player to kill |
| **Jester** | Themselves | Wins the moment the village votes them out |

**How the deal scales.** Counts come from the player count and the host can
override them in the lobby: 1 wolf at five players, 2 from six to eight, 3 at
nine and ten, 4 above that. The Hunter appears at seven, the Jester at eight,
the Witch at nine. Five-player tables get a seer but no doctor, and no doctor
may protect the same player on consecutive nights — both rules exist because an
unkillable seer turns a small table into a formality.

**The new roles, precisely.**

- **Witch** — her save is chosen blind, at the same time as the pack picks, and
  only matters if the two agree. Her poison never misses and is not stopped by
  the doctor. Both potions are spent at dawn and never come back, and she may
  change her mind freely while the night is open.
- **Hunter** — aims at somebody while alive. The shot fires the moment they die,
  whether the pack killed them or the village banished them, and it fires once.
  A Hunter who never aimed simply dies.
- **Jester** — an independent faction. Being banished ends the game immediately
  in their favour. If the village or the wolves win first, the Jester loses.

## Voting records

Every ballot is kept, and the record is public to everyone at the table.

- **Who voted for whom, every day** — the single richest signal in the game.
  "Always voted with the wolves" is invisible round by round and obvious on one
  screen.
- **Skips are recorded as skips**, not as absences.
- **The verdict screen** already groups ballots by target ("Ada ← Morgan, Bo").

Bots weigh this record too; a player who keeps voting for confirmed innocents
reads badly to them.

## The post-game recap

When the game ends, the result screen tells the story back to you:

- **Deaths in order** — who, what role, which day, and whether they were killed
  at night or banished.
- **The votes that mattered** — every banishment, marked correct, wrong, or
  "played" (the Jester).
- **Who voted for whom**, across the whole game.
- **Table MVP** — the winning-side player who read the table best: survivors
  score, and voting out real wolves scores more.

It is built from the engine's own record, so it can never disagree with what
happened.

## Static build (GitHub Pages)

`npm run build:static` produces `dist/`, the whole game as files: no server, no
build step for the visitor, no account.

```bash
npm run build:static
npx serve dist          # or any static host
```

```
dist/
  index.html             app shell
  app.js                 the UI
  styles.css
  client/entry.js        picks a transport: online, server, or solo
  client/online.js       host-authoritative play over Supabase Realtime
  client/runtime.js      the solo engine, in a Web Worker
  client/delusion-engine.js  server/game.js bundled for the worker
  client/supabase.js     the Realtime client (vendored, no CDN)
```

All paths are relative, so the same `dist/` works at a domain root, under a
project path, or from a memory stick. The workflow in
`.github/workflows/pages.yml` runs the tests, builds `dist/` and publishes it on
every push to `main`; the live copy is at
**[astralradiance.github.io/Delusion](https://astralradiance.github.io/Delusion/)**.

Everything the home page offers works there:

| Feature | Static build | With `npm start` |
| --- | --- | --- |
| Solo against bots | yes, offline | yes |
| Create a table | yes — this tab hosts it | yes |
| Join by code | yes | yes |
| Lobby browser | yes, over Realtime presence | yes, `GET /api/lobbies` |
| Spectating | no, and the UI says why | yes |
| Survives the host closing | no | yes |
| Games survive a restart | no | with Supabase |

`?mode=local` forces the solo engine, `?mode=server` forces a Socket.IO
connection, and `?speed=N` compresses phase clocks for testing.

## Keeping games alive (Supabase)

**Server only.** The browser-hosted mode uses Supabase Realtime for transport and
stores nothing; this section is about the `npm start` server.

By default games live in memory: fast, zero setup, and every table is lost when
the process restarts. Set two environment variables and live games are written
to Supabase Postgres instead, so a redeploy no longer kills the lobby somebody
just created.

```bash
SUPABASE_URL=https://YOURPROJECT.supabase.co
SUPABASE_SERVICE_ROLE_KEY=...      # server only — see below
PORT=3000 npm start
```

On boot the server adopts every unexpired game from the database; players come
back with the session already in their browser, and the phase clock picks up
where it left off. `GET /api/persistence` reports whether persistence is on and
how it is doing. `REQUIRE_PERSISTENCE=1` makes the server refuse to start
without credentials, which is what you want in production.

```
server/store.js        snapshot write-through: coalesced saves, hydrate on boot
delusion_games         one row per table: phase, seat count, jsonb snapshot
delusion_open_lobbies  public view for lobby discovery (no roles, no tokens)
delusion_server_state  heartbeat: which instance is alive and how many tables
```

Two things matter about the design:

- **The socket server is still the only authority.** The database is written to
  and read on boot; moves never travel through it. Synchronisation, secrecy and
  the phase clock stay in one place.
- **Snapshots hold every seat's secret role**, so both tables have row level
  security on with no policies and only the service-role key is used. That key
  must never reach the browser. The only public surface is the
  `delusion_open_lobbies` view, which exposes code, phase and player count.

With no credentials the store is a no-op: no network calls, no startup delay,
and `npm test` needs nothing configured.

## How the bots think

Bots never see anything a human could not see. `server/bots.js` turns one
player's view into a read of the table, then acts on it.

**What they weigh**

| Signal | Effect |
| --- | --- |
| Seer claim with real wolf calls | strongly trusted; the village follows their accusation |
| Contested claims (two "seers") | the one with no results is treated as a wolf |
| Vouched-for player revealed as a wolf | the "seer" who vouched is exposed |
| Public accusations, and who keeps making them | repeated names raise suspicion |
| Vote record | voting for confirmed innocents looks bad; a nose for wolves looks good |
| Silence | a quiet player late in the day reads as guarded |
| Your own private knowledge | wolves know their pack; the seer's notes are trusted by the seer |

**How they behave**

- **Seer** shares a sighting on day one — holding information is how villages
  lose — then keeps clearing people to shrink the suspect pool.
- **Doctor** shadows the seer from night one, guessing by who has stayed quiet.
- **Witch** hoards her potions and spends one only when it buys something:
  poison for the seat the table already fears, a save once there is somebody
  worth protecting.
- **Hunter** keeps their aim on the player they distrust most, ready for the
  moment they die.
- **Jester** has no night power; their whole game is the next vote.
- **Wolves** kill the seer the moment they claim, never vote a packmate, never
  accuse each other, and pile onto a wagon a villager started rather than
  building one of their own.
- **Villagers** vote on evidence, rally behind the biggest honest wagon near
  the deadline instead of splitting the vote, and answer accusations aimed at
  them.

Bots also hold a conversation rather than reciting positions. They open the
discussion, press whoever has said nothing all day, back a case they agree
with, and answer questions — including yours. Name a bot in chat and that bot
is the one who replies, about two seconds later, without talking over anybody
else. Lines are picked against the last few things that bot said, so the table
does not repeat itself.

Timing is deliberate: night choices take a few seconds of deliberation rather
than a fixed share of the night (nothing new is learned after dark), and
ballots are cast at staggered moments so the tally can form instead of everyone
voting at once.

## How a round plays out

1. **The deal** (14s) — every player gets a private role card.
2. **Night** (up to 40s) — wolves choose a victim, the doctor chooses a patient,
   the seer investigates, the witch decides on her potions. Chat is muted so
   nothing leaks, and dawn breaks a moment after the last action rather than
   waiting out the clock.
3. **Dawn** (14s) — deaths are announced and the dead player's role is revealed.
   The doctor's save is announced without naming the patient.
4. **Discussion** (90s, or 25s at a solo table) — open chat. "Keep talking" buys
   another 20 seconds once; the host can skip ahead.
5. **The vote** (30s) — one vote each (or skip). Most votes is banished; a tie
   spares everyone. The banished player's role is revealed.
6. Repeat until **the village wins** (all wolves dead), **the wolves win** (they
   equal or outnumber the village), or **the Jester wins** (they are banished).
   The host can start a rematch from the result screen.

The night ends early once every night role has acted, and the vote ends early
once every living player has voted.

## Layout

```
server/game.js      authoritative state: roles, phases, votes, claims, per-player views
server/bots.js      bot reasoning: evidence model, dialogue, decisions, controller
server/index.js     Express + Socket.IO host: lobbies, browser, clock, presence, cleanup
server/store.js     durable snapshots to Supabase, hydrate on boot (optional)
public/             index.html, styles.css, app.js — the client (no build step)
client/online.js    browser hosting: one tab runs the engine, guests join by code
client/runtime.js   solo transport: runs the engine in a Web Worker
client/entry.js     picks a transport: online, server or solo
scripts/build-static.js
                    bundles the engine and the Realtime client into dist/
test/               roles · bots · engine · lobby · ui · persistence · static · online
```

The server never sends anyone a role they have not earned: `viewFor(playerId)`
filters the state per socket, so werewolf identities, night targets and seer
notes cannot be read from the network traffic by a curious villager. Spectators
go through `spectatorView()`, which filters harder still.

The browser-hosted mode reuses the same engine and the same filter: guests are
sent `spectatorView()`, and their own role comes separately, sealed to their seat
token. `aftermathView()` exists for the one moment the board may carry every
role — after the game is over, when the recap is meant to reveal it.

## Tests

```bash
npm test               # everything (~90s)
npm run test:roles     # the role rules, voting records and the recap
npm run test:bots      # bot reasoning + hundreds of simulated games
npm run test:engine    # real sockets against a real server
npm run test:lobby     # five humans, one code, the browser, spectating, reconnecting
npm run test:ui        # the real client in jsdom, every screen
npm run test:store     # persistence against a fake PostgREST
npm run test:static    # the built dist/ in jsdom, solo play, deployment shape
npm run test:online    # five browsers, one table, a whole game over fake Realtime
```

The online suite is the one to read if you want to know whether browser hosting
actually works. It covers, among other things, the failures this code has
already had:

- a guest's role card **over real AES-GCM**, not just the fallback cipher the
  rest of jsdom uses (that path had a crash in it, so no guest in a real browser
  ever saw its role);
- a **guest seer being told what she saw**, which needs knowledge to travel
  separately from the public board;
- **a guest still being able to act after a rematch**, when the epoch moves;
- **a host action answering exactly once**, rather than twice with a spurious
  "table did not answer" eight seconds later;
- **no wolf marker on the public board**.

 it boots the real `dist/` five times in jsdom, hosts a table in
one page, joins from four more with the four-letter code, deals, plays a full
game through nights and votes, and asserts that no living player's role ever
appears in another page's board. The only fake is the Realtime hop — a
twenty-line in-process pub/sub — because the sandbox cannot reach
`*.supabase.co` and a test that needed the network would fail for the wrong
reasons. It also covers the ugly case: every subscription silently never
confirming, with solo play still seating five and dealing.

The bot suite simulates all-bot games on a virtual clock and seeds its own
random stream, so a run is reproducible and the balance assertions cannot
flicker. Over 120 simulated games the table lands around **44% village, 45%
werewolf, 11% jester**, with day-one banishments hitting a wolf far more often
than chance.

## Not built yet

Ideas that fit the engine, roughly in order of value:

- **Accounts and match history** — Supabase Auth is already wired into the same
  project; the session token in `localStorage` is the seed of it. Deliberately
  not built yet: the game is better when there is no sign-up wall.
- **Installable PWA** — solo mode already runs entirely in the browser, so
  caching `dist/` gives a real offline game and a home-screen icon. The missing
  piece is only the manifest and a service worker.
- **Spectating in browser-hosted mode** — it needs a second authority that is
  not a player. The options are an always-on relay (a server, which is what this
  mode exists to avoid) or replaying the whole game to a watcher, which is a
  bigger change than it sounds.
- **Surviving a host refresh** — a guest could be promoted to host mid-game if
  seats could hand over the sealed role cards. Possible, and the reason the
  limitation above is written down rather than hidden.
- **Dead chat** — a ghost channel, which is half the fun in person.
- **Voice** — WebRTC rooms would remove the need for a separate call.
- **Speaking order** — a timed rotation, so the fastest typist stops dominating
  the discussion.
- **More roles** — Cupid, Minion, Alpha Wolf, Trapper. `ROLES`, the dealer and
  the night resolver are all table-driven, so each is small.
- **Smarter bots** — they reason from the public record only; memory across
  games, or differing skill levels, is the natural next step.
- **Voting styles** — secret ballots (currently public), majority-required
  votes, or a runoff on a tie.
