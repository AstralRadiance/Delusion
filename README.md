# Delusion

A real-time social deduction game. Villagers and werewolves sit at the same table:
the wolves hunt by night, and by day the village argues, accuses, and votes.

Five to sixteen players, one shared four-letter code, no accounts and no downloads.

## Run it

```bash
npm install
npm start          # http://localhost:3000
npm run dev        # same, restarting on file changes
npm test           # end-to-end engine + socket test (spins up a real server)
```

Open the site, enter a name, create a lobby, and share the code (or the "copy invite
link" button) with everyone else. The host deals the roles once at least five
players are seated.

`PORT` picks the port. `DELUSION_SPEED=60` compresses every phase timer, which is
handy for demos and is what the test suite uses.

## Roles (v0.1)

| Role | Team | Night action |
| --- | --- | --- |
| **Villager** | Village | None — reason, talk and vote |
| **Seer** | Village | Investigates one player and learns if they are a werewolf |
| **Doctor** | Village | Protects one player from the wolves |
| **Werewolf** | Wolves | The pack secretly picks one player to kill |

Role counts are auto-balanced from the player count (1 wolf at 5–6 players, 2 at 6–10,
3 at 11+), and the host can override wolves, seers and doctors in the lobby. Everyone
else fills in as a plain villager. Werewolves see each other; nobody else learns a role
until that player dies.

## How a round plays out

1. **The deal** — every player gets a private role card.
2. **Night** (40s) — wolves choose a victim, the doctor chooses a patient, the seer
   investigates. Chat is muted so nothing leaks.
3. **Dawn** (14s) — deaths are announced and the dead player's role is revealed. The
   doctor's save is announced without naming the patient.
4. **Discussion** (90s) — open chat. The host can skip ahead.
5. **The vote** (30s) — one vote each (or skip). Most votes is banished; a tie spares
   everyone. The banished player's role is revealed.
6. Repeat until **the village wins** (all wolves dead) or **the wolves win** (wolves
   equal or outnumber the village). The host can start a rematch from the result screen.

The night ends early once every night-role has acted, and the vote ends early once
every living player has voted.

## Layout

```
server/game.js   authoritative game state, roles, phases, win conditions, per-player views
server/index.js  Express static host + Socket.IO events, lobbies, clock, cleanup
public/          index.html, styles.css, app.js — the client (no build step)
test/            end-to-end test that plays a full round over real sockets
```

The server never sends anyone a role they have not earned: `viewFor(playerId)` filters
the state per socket, so werewolf identities, night targets and seer notes cannot be
read from the network traffic by a curious villager.

## Where to go next

The engine was built to grow. Some obvious next steps:

- **More roles** — Hunter (revenge kill), Witch (save/poison), Cupid, Minion, Jester.
  `ROLES`, the dealer and the night resolver are all table-driven.
- **Voting styles** — secret ballots (currently public), majority-required votes, or
  a second runoff on a tie.
- **Accounts and persistence** — history, stats, friend lists; the session token in
  `localStorage` is already the seed of that.
- **Voice** — WebRTC rooms would remove the need for a separate call.
- **Dead chat** — a separate channel for ghosts, which is half the fun in person.
