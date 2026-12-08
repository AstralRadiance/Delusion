# Delusion

A real-time social deduction game. Villagers and werewolves sit at the same table:
the wolves hunt by night, and by day the village argues, accuses, and votes.

Five to sixteen players, one shared four-letter code, no accounts and no downloads.
Play with friends online, or fill the table with reasoning bots and play alone.

## Run it

```bash
npm install
npm start            # http://localhost:3000
npm run dev          # same, restarting on file changes
npm test             # all five suites (bots, engine, UI, persistence, static build)
```

### Play alone

Every lobby can be filled with bots. A bot is not a timer waiting to fire: it
reads the same view a human player gets and reasons from it.

- **From the home page:** *Play solo against bots* seats you with four bots and
  drops you straight into the lobby.
- **In any lobby:** the host can *Add bots*, *Remove a bot*, or *Solo game
  (fill to 5)*. Humans can join and take seats like any other game, and bots
  fill whatever is left.

Bots are marked `Bot` at the table. They use the same rules as everybody else,
so a solo game is a real game of Delusion.

## Play on the web (GitHub Pages)

`npm run build:static` produces `dist/`, a fully static site: the engine runs
inside the page, so there is no server to deploy and no account to create.

```bash
npm run build:static
npx serve dist        # or any static file server
```

The deploy workflow in `.github/workflows/pages.yml` runs the tests, builds
`dist/` and publishes it to GitHub Pages on every push to `main`.

Open the site, enter a name, create a lobby, and share the code (or the "copy invite
link" button) with everyone else. The host deals the roles once at least five
players are seated.

`PORT` picks the port. `DELUSION_SPEED=60` compresses every phase timer, which is
handy for demos and is what the test suite uses.

## Keeping games alive (Supabase)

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
back with the session already in their browser (`lobby:resume`), and the phase
clock picks up where it left off. `GET /api/persistence` reports whether
persistence is on and how it is doing; `REQUIRE_PERSISTENCE=1` makes the server
refuse to start without credentials, which is what you want in production.

```
server/store.js     snapshot write-through: coalesced saves, hydrate on boot
delusion_games      one row per table: phase, seat count, jsonb snapshot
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

## Roles (v0.1)

| Role | Team | Night action |
| --- | --- | --- |
| **Villager** | Village | None — reason, talk and vote |
| **Seer** | Village | Investigates one player and learns if they are a werewolf |
| **Doctor** | Village | Protects one player from the wolves |
| **Werewolf** | Wolves | The pack secretly picks one player to kill |

Role counts are auto-balanced from the player count: 1 wolf at five players, 2
from six to eight, 3 at nine and ten, 4 above that. Five-player tables get a seer
but no doctor, and no doctor may protect the same player on consecutive nights —
both rules exist because an unkillable seer turns a small table into a formality.
The host can override wolves, seers and doctors in the lobby; everyone else fills
in as a plain villager. Werewolves see each other; nobody else learns a role
until that player dies.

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

`npm run test:bots` simulates hundreds of all-bot games on a virtual clock and
checks that every game finishes, that both factions win regularly, and that
individual decisions (follow the seer, protect the seer, never vote a
packmate) are rational. Each simulation seeds its own random stream, so a run
is reproducible and the balance assertions cannot flicker.

Current balance across 5–14 players is roughly **40% village / 60% wolves**,
with day-one banishments landing on a wolf more than half the time against a
roughly 13% chance baseline. The deal scales with the table to keep that honest: one
wolf at five players, two from six to eight, three at nine and ten, four above
that. The doctor also cannot protect the same person two nights in a row —
without that rule a claimed seer is unkillable and small tables are unwinnable.

## How a round plays out

1. **The deal** — every player gets a private role card.
2. **Night** (up to 40s) — wolves choose a victim, the doctor chooses a patient, the
   seer investigates. Chat is muted so nothing leaks, and dawn breaks a moment
   after the last action rather than waiting out the clock.
3. **Dawn** (14s) — deaths are announced and the dead player's role is revealed. The
   doctor's save is announced without naming the patient.
4. **Discussion** (90s, or 25s at a solo table) — open chat. "Keep talking" buys
   another 20 seconds once; the host can skip ahead.
5. **The vote** (30s) — one vote each (or skip). Most votes is banished; a tie spares
   everyone. The banished player's role is revealed.
6. Repeat until **the village wins** (all wolves dead) or **the wolves win** (wolves
   equal or outnumber the village). The host can start a rematch from the result screen.

The night ends early once every night-role has acted, and the vote ends early once
every living player has voted.

## Layout

```
server/game.js      authoritative state: roles, phases, votes, claims, per-player views
server/bots.js      bot reasoning: evidence model, dialogue, decisions, controller
server/index.js     Express + Socket.IO host: lobbies, clock, presence, cleanup
server/store.js     durable snapshots to Supabase, hydrate on boot (optional)
public/             index.html, styles.css, app.js — the client (no build step)
client/runtime.js   local transport: runs the engine in the page for the static build
client/entry.js     picks the backend for the hosted build
scripts/build-static.js
                    bundles the engine into dist/ for GitHub Pages
test/               bots · engine (real sockets) · ui (jsdom) · persistence · static
```

The server never sends anyone a role they have not earned: `viewFor(playerId)` filters
the state per socket, so werewolf identities, night targets and seer notes cannot be
read from the network traffic by a curious villager.

## Public claims

Besides free chat, two structured moves are recorded as evidence everyone can
see (and every bot weighs):

- **Declare a role** — "I am the Seer." A cheap claim that has to be backed up.
- **Accuse** — "I think Ada is a werewolf." Driven by tapping a seat or by a bot.

A claimed seer can also **clear** a player. Contested claims, contradicted
claims, and accusations that keep missing are all things the table notices.

## Where to go next

The engine was built to grow. Some obvious next steps:

- **More roles** — Hunter (revenge kill), Witch (save/poison), Cupid, Minion, Jester.
  `ROLES`, the dealer and the night resolver are all table-driven.
- **Smarter bots** — they reason from the public record only; a memory of who
  accused whom across games, or differing skill levels, is the natural next step.
- **Voting styles** — secret ballots (currently public), majority-required votes, or
  a second runoff on a tie.
- **Accounts and persistence** — history, stats, friend lists; the session token in
  `localStorage` is already the seed of that.
- **Voice** — WebRTC rooms would remove the need for a separate call.
- **Dead chat** — a separate channel for ghosts, which is half the fun in person.
