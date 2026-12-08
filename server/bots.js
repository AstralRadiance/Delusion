'use strict';

/* ------------------------------------------------------------------ *
 *  Delusion — bot intelligence
 *
 *  Bots do not cheat: each bot receives exactly the view a human player
 *  would receive. Everything below is inference from what that bot can
 *  see — its own role, the public claims, the dawn reports, the vote
 *  record and the chat — plus a little in-character noise.
 * ------------------------------------------------------------------ */

const BOT_NAMES = [
  'Ada', 'Boris', 'Cleo', 'Dmitri', 'Esme', 'Fenwick', 'Greta', 'Hollis',
  'Ivy', 'Jasper', 'Kessa', 'Lorcan', 'Mira', 'Nils', 'Odette', 'Pike',
  'Quill', 'Rhea', 'Silas', 'Tamsin', 'Ulric', 'Vesper', 'Wren', 'Yara',
];

const ROLE_LABEL = {
  villager: 'Villager',
  seer: 'Seer',
  doctor: 'Doctor',
  werewolf: 'Werewolf',
};

const pick = (list, rng) => list[Math.floor(rng() * list.length)];
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

/* ----------------------------- context ---------------------------- */

/**
 * Builds the bot's understanding of the table from its own view.
 * Every number here is derived from public information.
 */
function analyse(view, rng) {
  const me = view.you;
  const role = me.role;
  const isWolf = role === 'werewolf';
  const players = view.players;
  const others = players.filter((p) => p.id !== me.id);
  const living = players.filter((p) => p.alive);
  const livingOthers = others.filter((p) => p.alive);

  // Seer notes and wolf knowledge are private and trustworthy.
  const knownWolves = new Set();
  const knownNotWolves = new Set();
  if (isWolf) {
    for (const p of others) if (p.role === 'werewolf') knownWolves.add(p.id);
  }
  for (const note of me.knowledge || []) {
    if (note.isWolf) knownWolves.add(note.targetId);
    else knownNotWolves.add(note.targetId);
  }

  // Latest claim per player, and who is contesting the same role.
  const claimBy = new Map();
  for (const claim of view.claims || []) claimBy.set(claim.playerId, claim);
  const seerClaimants = [...claimBy.values()].filter((c) => c.role === 'seer' && players.find((p) => p.id === c.playerId)?.alive);
  const doctorClaimants = [...claimBy.values()].filter((c) => c.role === 'doctor' && players.find((p) => p.id === c.playerId)?.alive);

  // The most trusted public seer (first unopposed claim, else earliest claim).
  // Seer claimants are weighed by their public record: a claim vouched for by
  // the wolves' own kills (an accuser who died right after) looks credible.
  const proven = (claimantId) => {
    const chats = (view.chat || []).filter((m) => m.playerId === claimantId && /werewolf/i.test(m.text));
    let score = 0;
    for (const chat of chats) {
      const named = players.find((p) => chat.text.includes(p.name));
      if (named && named.role && named.role === 'werewolf') score += 3; // they were right
    }
    if (knownWolves.has(claimantId)) score -= 99;
    return score;
  };

  // Credibility comes from results. A seer who has called a real wolf earns
  // trust; a "seer" who has only ever vouched appears when villages lose.
  const results = new Map();
  for (const claimant of seerClaimants) {
    let namedWolf = 0;
    let namedClear = 0;
    for (const message of view.chat || []) {
      if (message.playerId !== claimant.playerId) continue;
      const target = players.find((p) => p.id === message.targetId);
      if (!target || !target.role) continue;
      if (message.kind === 'clear' || message.kind === 'accuse') {
        if (target.role === 'werewolf' && message.kind === 'accuse') namedWolf += 1;
        if (target.role !== 'werewolf' && message.kind === 'clear') namedClear += 1;
      }
      if (/werewolf/i.test(message.text)) {
        const named = players.find((p) => message.text.includes(p.name));
        if (named && named.role === 'werewolf') namedWolf += 1;
      }
    }
    results.set(claimant.playerId, { namedWolf, namedClear });
  }

  // A claimant can be disproven by the record: they vouched for someone the
  // village later killed as a wolf, or vouched confidently for someone the
  // wolves then killed in the night.
  const contradictions = new Map();
  for (const claimant of seerClaimants) {
    for (const message of view.chat || []) {
      if (message.playerId !== claimant.playerId || message.kind !== 'clear') continue;
      const vouched = players.find((p) => p.id === message.targetId);
      if (!vouched) continue;
      if (vouched.role === 'werewolf') contradictions.set(claimant.playerId, (contradictions.get(claimant.playerId) || 0) + 6);
      if (!vouched.alive && vouched.role && vouched.role !== 'werewolf' && vouched.role !== 'villager') {
        // cleared a power role that was then killed at night — no guard was ever there
        contradictions.set(claimant.playerId, (contradictions.get(claimant.playerId) || 0) + 1.5);
      }
    }
  }

  let trustedSeer = null;
  if (seerClaimants.length) {
    const ranked = seerClaimants
      .map((c) => ({
        id: c.playerId,
        score:
          proven(c.playerId) -
          (contradictions.get(c.playerId) || 0) +
          (c.day === Math.min(...seerClaimants.map((x) => x.day)) ? 1 : 0) +
          (knownNotWolves.has(c.playerId) ? 0.5 : 0) +
          (results.get(c.playerId)?.namedWolf || 0) * 2.5,
      }))
      .sort((a, b) => b.score - a.score);
    trustedSeer = ranked[0].id;
    if ((contradictions.get(trustedSeer) || 0) > 3) trustedSeer = null;
  }
  const clears = new Map();
  if (trustedSeer) {
    for (const message of view.chat || []) {
      if (message.kind === 'clear' && message.playerId === trustedSeer) clears.set(message.targetId, message.day);
    }
    for (const id of clears.keys()) knownNotWolves.add(id);
  }
  if (trustedSeer && (knownWolves.has(trustedSeer) || !me.alive)) trustedSeer = null;
  if (isWolf && trustedSeer) trustedSeer = null; // wolves know better than that

  // How often each living player has been voted on (pressure), and by how many.
  const votesAgainst = new Map();
  const votesBy = new Map();
  for (const entry of view.history || []) {
    if (entry.type !== 'day' || !entry.votes) continue;
    for (const [targetId, voters] of Object.entries(entry.votes)) {
      votesAgainst.set(targetId, (votesAgainst.get(targetId) || 0) + voters.length);
      for (const voterId of voters) votesBy.set(voterId, (votesBy.get(voterId) || 0) + 1);
    }
  }

  // Wolves win by thinning the herd; the village wants information.
  const wolvesAlive = living.filter((p) => p.role === 'werewolf').length;
  const knownWolfCount = isWolf
    ? wolvesAlive
    : Math.max(knownWolves.size, view.settings ? view.settings.werewolf : 1);
  const villageAlive = living.length - wolvesAlive;
  const urgency = clamp(1 - villageAlive / Math.max(1, living.length), 0, 1);

  // ---- conversation state ------------------------------------------
  // Who actually speaks? Bots reason about a human the same way they reason
  // about each other: the human is just another seat that talks.
  const chats = (view.chat || []).filter((m) => m.kind === 'chat');
  const humans = livingOthers.filter((p) => p.isHuman ?? !p.isBot);
  const humanMessages = chats.filter((m) => humans.some((h) => h.id === m.playerId));

  // Players who have not said anything today: the thing a table notices first.
  const spokeToday = new Set(chats.filter((m) => m.day === view.day).map((m) => m.playerId));
  const silentToday = livingOthers.filter((p) => !spokeToday.has(p.id));

  // A question aimed at the table, and nobody has answered it yet.
  const question = chats
    .slice()
    .reverse()
    .find(
      (m) =>
        m.day === view.day &&
        m.playerId !== me.id &&
        /\?/.test(m.text) &&
        !chats.some((later) => later.day === m.day && later.at > m.at && later.playerId !== m.playerId)
    );

  const lastChat = chats[chats.length - 1] || null;

  // The most recent human message that nobody has answered yet. This is what
  // "responding to the player" actually means: a line spoken after it counts
  // as an answer, whoever it came from.
  const unansweredHuman = (() => {
    const lastHuman = humanMessages[humanMessages.length - 1];
    if (!lastHuman) return null;
    const speaker = players.find((p) => p.id === lastHuman.playerId);
    const name = speaker ? speaker.name : null;
    // Saying something after the human is not the same as answering them. The
    // reply lines all name the person they are talking to, so look for that.
    const answered = chats.some(
      (m) =>
        m.at > lastHuman.at &&
        !humans.some((h) => h.id === m.playerId) &&
        name &&
        m.text.includes(name)
    );
    return answered ? null : lastHuman;
  })();
  const saidToday = chats.filter((m) => m.day === view.day).length;

  return {
    view,
    me,
    role,
    isWolf,
    rng,
    players,
    living,
    livingOthers,
    others,
    knownWolves,
    knownNotWolves,
    claimBy,
    seerClaimants,
    doctorClaimants,
    trustedSeer,
    seerResults: results,
    contradictions,
    clears,
    votesAgainst,
    votesBy,
    wolvesAlive,
    knownWolfCount,
    villageAlive,
    urgency,
    day: view.day,
    chats,
    humans,
    humanMessages,
    unansweredHuman,
    silentToday,
    question: question || null,
    lastChat,
    saidToday,
    byId: (id) => players.find((p) => p.id === id) || null,
    nameOf: (id) => players.find((p) => p.id === id)?.name || 'someone',
  };
}

/* --------------------------- suspicion ---------------------------- */

/**
 * Suspicion from evidence every player can see. Returns a Map id -> score.
 * Higher is guiltier. Wolves use this too — a wolf wants to frame whoever
 * the village already finds suspicious.
 */
function suspicionTable(ctx) {
  const scores = new Map();
  const add = (id, amount) => {
    if (!id || id === ctx.me.id) return;
    scores.set(id, (scores.get(id) || 0) + amount);
  };

  const { view, claimBy, seerClaimants, doctorClaimants, trustedSeer, knownWolves, knownNotWolves } = ctx;

  // Contested role claims: one of them is lying, and liars tend to be wolves.
  const contested = new Set();
  if (seerClaimants.length > 1) for (const c of seerClaimants) contested.add(c.playerId);
  if (doctorClaimants.length > 1) for (const c of doctorClaimants) contested.add(c.playerId);
  for (const id of contested) {
    if (id !== trustedSeer) add(id, 2.6);
  }

  // A seer claim late in the game with no results is a wolf's play.
  for (const claim of claimBy.values()) {
    const player = ctx.byId(claim.playerId);
    if (!player || !player.alive) continue;
    if (claim.role === 'seer') {
      const res = ctx.seerResults ? ctx.seerResults.get(claim.playerId) : null;
      add(claim.playerId, -0.4);
      // An uncorroborated seer claim in a contested field is wolf play.
      if (ctx.seerClaimants.length > 1 && (!res || res.namedWolf === 0)) add(claim.playerId, 2.5);
    }
    const caught = ctx.contradictions ? ctx.contradictions.get(claim.playerId) || 0 : 0;
    if (caught > 3) add(claim.playerId, 5 + caught);
    if (claim.role === 'doctor') {
      // Doctors are judged by save reports. No save after a night or two of
      // play makes the claim look like cover.
      const saves = (view.history || []).filter((h) => h.type === 'night' && h.saved).length;
      add(claim.playerId, saves > 0 ? -0.6 : 0.9);
    }
    if (claim.role === 'werewolf') add(claim.playerId, -0.2); // jester-ish bluff
  }

  // Anyone the trusted seer has called a wolf is effectively marked.
  if (trustedSeer) {
    add(trustedSeer, -3.5); // protect the information source
  }

  // Voting record: repeatedly voting for people who turned out innocent is a tell.
  const deaths = new Map();
  for (const entry of view.history || []) {
    if (entry.type === 'night') for (const id of entry.deaths || []) deaths.set(id, 'night');
    if (entry.type === 'day' && entry.banished) deaths.set(entry.banished, 'vote');
  }
  for (const entry of view.history || []) {
    if (entry.type !== 'day' || !entry.votes) continue;
    for (const [targetId, voters] of Object.entries(entry.votes)) {
      const target = ctx.byId(targetId);
      const wasInnocent = deaths.has(targetId) && target && target.role && target.role !== 'werewolf';
      if (!wasInnocent) continue;
      for (const voterId of voters) add(voterId, 0.7); // pushed a bad vote
    }
  }

  // Public accusations are evidence: being named repeatedly is a real signal,
  // and naming a confirmed innocent too often makes the accuser look bad.
  const accuseTargets = new Map();
  for (const a of view.accusations || []) accuseTargets.set(a.targetId, (accuseTargets.get(a.targetId) || 0) + 1);
  for (const [id, count] of accuseTargets) add(id, count * 0.9);
  if (deaths.size) {
    for (const a of view.accusations || []) {
      const target = ctx.byId(a.targetId);
      const targetKnownInnocent =
        (target && target.alive && target.role && target.role !== 'werewolf') ||
        (deaths.has(a.targetId) && target && target.role && target.role !== 'werewolf');
      if (targetKnownInnocent) add(a.playerId, 0.8);
    }
  }

  // Pressure: someone the table keeps voting for is either unlucky or guilty.
  for (const [id, count] of ctx.votesAgainst) add(id, count * 0.25);

  // When ballots are public, a player whose votes never once landed on a real
  // wolf starts to look like a wolf themselves.
  const ballots = [];
  for (const entry of view.history || []) {
    if (entry.type === 'day' && entry.votes) {
      for (const [targetId, voters] of Object.entries(entry.votes)) ballots.push({ targetId, voters });
    }
  }
  if (ballots.length) {
    const wolfTargets = new Set();
    for (const [id, cause] of deaths) {
      const player = ctx.byId(id);
      if (player && player.role === 'werewolf') wolfTargets.add(id);
    }
    const accuracy = new Map();
    for (const ballot of ballots) {
      for (const voterId of ballot.voters) {
        const record = accuracy.get(voterId) || { votes: 0, wolves: 0 };
        record.votes += 1;
        if (wolfTargets.has(ballot.targetId)) record.wolves += 1;
        accuracy.set(voterId, record);
      }
    }
    for (const [id, record] of accuracy) {
      if (record.votes >= 2 && record.wolves === 0) add(id, 0.9); // never found a wolf
      if (record.wolves >= 2) add(id, -0.8); // a good nose
    }
  }

  // Quiet players: a wolf benefits from saying nothing. Small effect, dips and rises.
  const chatter = new Map();
  for (const message of view.chat || []) chatter.set(message.playerId, (chatter.get(message.playerId) || 0) + 1);
  const avg = ctx.living.length ? [...chatter.values()].reduce((a, b) => a + b, 0) / ctx.living.length : 0;
  for (const player of ctx.livingOthers) {
    const said = chatter.get(player.id) || 0;
    if (said === 0 && ctx.day >= 2) add(player.id, 0.35);
    if (avg > 2 && said < avg * 0.4) add(player.id, 0.2);
  }

  // Wolves who voted for a wolf are almost certainly framing; ignore that noise.
  for (const id of knownWolves) add(id, 20);
  for (const id of knownNotWolves) add(id, -3); // cleared by a seer

  // Anyone who has never named a suspect late in the day reads as guarded.
  const accusers = new Set((view.accusations || []).map((a) => a.playerId));
  if (ctx.day >= 2) {
    for (const player of ctx.livingOthers) if (!accusers.has(player.id)) add(player.id, 0.3);
  }

  // Seeded personality so bots are not identical. Kept small: noise should
  // colour a read, never decide a banishment.
  if (!ctx._noiseApplied) {
    for (const player of ctx.livingOthers) add(player.id, (ctx.rng() - 0.5) * 0.25);
    ctx._noiseApplied = true;
  }

  return scores;
}

/* ---------------------------- decisions --------------------------- */

/** Who a village-side bot wants to vote out, and why. */
function villageVote(ctx, scores) {
  const { trustedSeer, claimBy, view } = ctx;

  // A trusted seer's accusation is the strongest available signal.
  if (trustedSeer) {
    for (const message of [...(view.chat || [])].reverse()) {
      if (message.playerId !== trustedSeer) continue;
      const accused = ctx.livingOthers.find(
        (p) => message.text.includes(p.name) && /wolf|werewolf/i.test(message.text)
      );
      if (accused && !ctx.knownNotWolves.has(accused.id)) {
        return { targetId: accused.id, reason: null, confidence: 3, trustSeer: true };
      }
    }
  }

  // An accusation made by someone the bot already trusts carries weight.
  const accusations = (view.accusations || []).filter((a) => {
    const target = ctx.byId(a.targetId);
    return target && target.alive && !ctx.knownNotWolves.has(a.targetId);
  });
  if (accusations.length) {
    const tally = new Map();
    for (const a of accusations) {
      const accuserTrust = Math.max(0, -(scores.get(a.playerId) || 0)) * 0.5;
      const weight = a.playerId === trustedSeer ? 4 : 1 + accuserTrust;
      tally.set(a.targetId, (tally.get(a.targetId) || 0) + weight);
    }
    let best = null;
    for (const [id, weight] of tally) {
      const total = weight + (scores.get(id) || 0) * 0.8;
      if (!best || total > best.total) best = { id, total };
    }
    const needs = accusations.length === 1 ? 3.2 : 2.6;
    if (best && best.total >= needs && (scores.get(best.id) || 0) > 0.25) {
      return { targetId: best.id, confidence: best.total };
    }
    // A live seer's own named suspect outranks ambient gossip.
    const claimed = accusations.filter((a) => a.playerId === trustedSeer);
    if (claimed.length) return { targetId: claimed[claimed.length - 1].targetId, confidence: 3.5 };
  }

  // Impostors in contested claims are the safest banishes, since one of
  // them must be lying either way.
  const contested = (ctx.seerClaimants.length > 1 ? ctx.seerClaimants : [])
    .filter((c) => c.playerId !== trustedSeer)
    .map((c) => dispatchSafe(ctx, c.playerId));
  if (contested.length) return contested[0];

  // Day one has little evidence: pick from who the table already watched, with
  // the strongest read as a prior rather than a certainty.
  if (ctx.day <= 1) {
    const pool = ctx.livingOthers.filter((p) => p.id !== trustedSeer && !ctx.knownNotWolves.has(p.id));
    if (pool.length && pool.every((p) => (scores.get(p.id) || 0) < 2.5)) {
      const ranked = pool
        .map((p) => ({ id: p.id, score: scores.get(p.id) || 0 }))
        .sort((a, b) => b.score - a.score);
      const shortlist = ranked.slice(0, Math.min(3, ranked.length));
      const choice = shortlist[Math.floor(ctx.rng() * shortlist.length)];
      return { targetId: choice.id, confidence: Math.max(choice.score, 0.4), speculative: true };
    }
  }

  let best = null;
  for (const player of ctx.livingOthers) {
    const score = (scores.get(player.id) || 0) - (player.id === trustedSeer ? 5 : 0);
    if (!best || score > best.score) best = { id: player.id, score };
  }
  if (!best) return null;
  // Not evidence-driven, but the village still needs a body to vote for or it
  // hands the wolves a free night. Prefer whoever the table already eyed.
  const fallback = [...ctx.livingOthers]
    .filter((p) => p.id !== trustedSeer && !ctx.knownNotWolves.has(p.id))
    .sort((a, b) => {
      const byVotes = (ctx.votesAgainst.get(b.id) || 0) - (ctx.votesAgainst.get(a.id) || 0);
      if (byVotes) return byVotes;
      const accused = (id) => (ctx.view.accusations || []).filter((x) => x.targetId === id).length;
      const byAccusations = accused(b.id) - accused(a.id);
      if (byAccusations) return byAccusations;
      return (scores.get(b.id) || 0) - (scores.get(a.id) || 0);
    })[0];

  if (fallback && best.score < 0.35) {
    return { targetId: fallback.id, confidence: Math.max(best.score, 0.2), speculative: true };
  }
  return { targetId: best.id, confidence: best.score, reason: null };
}

function dispatchSafe(ctx, targetId) {
  return { targetId, confidence: 2, reason: null, contested: true };
}

/** Who a wolf wants dead: a threat if one exists, else a convenient villager. */
function wolfVote(ctx, scores) {
  const threats = ctx.livingOthers
    .filter((p) => !ctx.knownWolves.has(p.id))
    .map((p) => {
      let danger = 0;
      if (p.id === ctx.trustedSeer) danger += 6;
      if (ctx.knownWolfCount >= ctx.villageAlive - 1) danger += 3; // one vote from winning
      const claim = ctx.claimBy.get(p.id);
      if (claim && claim.role === 'seer') danger += 4;
      if (claim && claim.role === 'doctor') danger += 2.5;
      danger += (scores.get(p.id) || 0) * 0.9; // pile onto the table's suspect
      return { id: p.id, danger };
    })
    .sort((a, b) => b.danger - a.danger);

  if (!threats.length) return null;
  return { targetId: threats[0].id, confidence: threats[0].danger };
}

/** Night target selection. */
function nightChoice(ctx) {
  const { me, livingOthers, knownWolves } = ctx;
  const candidates = livingOthers.filter((p) => !knownWolves.has(p.id));

  if (me.role === 'werewolf') {
    const scored = candidates.map((p) => {
      let danger = 0;
      const claim = ctx.claimBy.get(p.id);
      if (p.id === ctx.trustedSeer && claim && claim.role === 'seer') danger += 14;
      if (claim && claim.role === 'seer') danger += 12;
      if ((ctx.view.chat || []).some((m) => m.playerId === p.id && /werewolf/i.test(m.text))) danger += 5;
      if ((ctx.view.chat || []).some((m) => m.playerId === p.id && m.kind === 'clear')) danger += 4;
      if (claim && claim.role === 'doctor') danger += 4;
      // Killing a wolf's own most trusted ally's accuser is a nice bonus.
      const suspicion = ctx.scoresRaw ? ctx.scoresRaw.get(p.id) || 0 : 0;
      danger -= suspicion * 0.5; // suspicious players are useful to keep around
      danger += ctx.rng() * 1.4; // unpredictability
      return { id: p.id, danger };
    });
    scored.sort((a, b) => b.danger - a.danger);
    return scored[0] ? scored[0].id : null;
  }

  if (me.role === 'doctor') {
    // Protect the seer. Before any claim the doctor guesses among the quiet,
    // non-accusing players, because a seer who has not spoken is a seer who
    // has been reading. Once a claim exists, guard them every night.
    const seer = candidates.find((p) => p.id === ctx.trustedSeer) ||
      candidates.find((p) => {
        const c = ctx.claimBy.get(p.id);
        return c && c.role === 'seer';
      });
    if (seer) return seer.id;
    const accusers = new Set((ctx.view.accusations || []).map((a) => a.playerId));
    const quiet = candidates.filter((p) => !accusers.has(p.id));
    if (quiet.length && ctx.rng() < 0.7) {
      const pick2 = quiet[Math.floor(ctx.rng() * quiet.length)];
      return pick2.id;
    }
    if (ctx.rng() < 0.25) return me.id;
    const scored = candidates
      .map((p) => ({ id: p.id, score: (ctx.votesBy.get(p.id) || 0) * 0.4 + ctx.rng() }))
      .sort((a, b) => b.score - a.score);
    return scored[0]?.id || me.id;
  }

  if (me.role === 'witch') {
    // The witch does not pick a victim: she decides whether to spend a
    // potion. Poison is aimed at the seat she distrusts most, the save at the
    // seat she most believes; the controller decides which is worth it.
    const feared = candidates
      .map((p) => ({ id: p.id, score: (ctx.scoresRaw ? ctx.scoresRaw.get(p.id) || 0 : 0) + ctx.rng() * 0.5 }))
      .sort((a, b) => b.score - a.score);
    const trusted = candidates
      .map((p) => ({ id: p.id, score: (ctx.scoresRaw ? -(ctx.scoresRaw.get(p.id) || 0) : 0) + ctx.rng() * 0.4 }))
      .sort((a, b) => b.score - a.score);
    return feared[0] ? { poisonTargetId: feared[0].id, saveTargetId: trusted[0] ? trusted[0].id : me.id } : null;
  }

  if (me.role === 'hunter') {
    // The shot only fires on death, so aim at the seat the bot distrusted
    // most when it last looked at the table.
    const feared = candidates
      .map((p) => ({ id: p.id, score: (ctx.scoresRaw ? ctx.scoresRaw.get(p.id) || 0 : 0) + ctx.rng() * 0.5 }))
      .sort((a, b) => b.score - a.score);
    return feared[0] ? feared[0].id : null;
  }

  if (me.role === 'jester') {
    // A jester wants to look guilty without looking like they are trying to.
    // Aim the "night action" at nobody: they have no power at all.
    return null;
  }

  if (me.role === 'seer') {
    // Investigate the person the bot trusts least, preferring unknowns.
    const scored = candidates.map((p) => {
      const claim = ctx.claimBy.get(p.id);
      let score = ctx.rng() * 0.8;
      if (claim && (claim.role === 'seer' || claim.role === 'doctor')) score += 2.5;
      if (ctx.votesAgainst.get(p.id)) score += 0.5;
      if ((ctx.view.chat || []).every((m) => m.playerId !== p.id)) score += 0.4;
      return { id: p.id, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0]?.id || null;
  }

  return null;
}

/* ----------------------------- dialogue ---------------------------- */

const LINES = {
  accuse: [
    '{target} has said nothing all day. That is not nerves — that is a wolf.',
    'I keep coming back to {target}. The timing of their votes is wrong.',
    'If we are wrong about {target}, I will take the blame tomorrow. But I do not think we are.',
    '{target}, you were quick to point at someone innocent. Care to explain?',
    'My read is {target}. Too calm, too careful.',
  ],
  defend: [
    'I am a villager. Banishing me costs us a night, and I would rather spend it catching wolves.',
    'Vote me out and the wolves get a free kill tonight. Think about that.',
    'I have nothing to hide. Look at who is pushing this vote — that is your wolf.',
  ],
  vouch: [
    '{target} is clean. I would stake my vote on it.',
    'Leave {target} alone. Wolves do not play this openly.',
    'I trust {target} more than anyone else at this table.',
  ],
  seerReveal: [
    'I am the Seer. Last night I looked at {target}. They are a werewolf.',
    'No point hiding it now — I am the Seer, and {target} is a wolf.',
  ],
  seerContinue: [
    'I am the Seer. {target} is a werewolf. I checked them myself.',
  ],
  seerHold: [
    'I have already told you about {target}. Nothing has changed.',
    'My read on {target} stands. I am not going to keep repeating it.',
    'We are spending the day relitigating what I already told you about {target}.',
  ],
  doctorSoft: [
    'Keep your heads. Nobody knows who is who yet.',
    'We have one vote today. Let us spend it on the clearest signal.',
  ],
  generic: [
    'Something feels off about today.',
    'If we mislynch here, the wolves are close to winning.',
    'I want to hear more before I vote.',
    'Two of us are lying. That is the game.',
  ],
  wolfDeflect: [
    'I have been on the right side of every vote so far.',
    'Pointing at me is easy. Pointing at the actual wolf is harder.',
    'Careful — accusations like that are exactly how the wolves win.',
  ],
  contend: [
    'I am the real Seer. {target} is lying.',
    'Do not trust {target}. That claim is a wolf wearing a crown.',
  ],
  agree: [
    'Agreed. {target} is the one.',
    'I see it too. Voting {target}.',
  ],
  none: [
    'Quiet night. That tells us something on its own.',
    'A saved life? Interesting. The doctor is doing work.',
  ],

  /* --- conversation: a table that answers each other ------------- */

  // Answering a direct question. {target} is whoever asked it.
  reply: [
    'Fair question, {target}. My read is still the quiet ones.',
    'I hear you, {target}. I would rather be wrong out loud than silent.',
    'That is a good angle, {target}. Give me until the vote and I will commit.',
    'Not dodging, {target} — I just do not have a clean answer yet.',
    'You want a name? {target}, I think you are pushing too hard. But not today.',
  ],
  // Pressing someone who has said nothing all day.
  pressQuiet: [
    '{target}, you have not said a word. Give us something.',
    'Say something, {target}. Silence is how wolves survive the day.',
    '{target} — one read, that is all I am asking for.',
  ],
  // Agreeing with someone who just made a case.
  support: [
    'That tracks. I was leaning the same way, {target}.',
    'I buy it, {target}. Count my vote with yours.',
    'Good case, {target}. I want to hear the answer before I commit.',
  ],
  // Opening a discussion that has gone quiet.
  opener: [
    'Right. Nobody died to nothing — somebody in this village is lying.',
    'Let us start with the obvious: who has been agreeing with everyone?',
    'I want to hear from the people who have said nothing.',
    'Before we vote, someone explain yesterday to me.',
  ],
  // A wolf steering the room without sticking its neck out.
  stir: [
    'Does nobody else find the silence from the back of the room strange?',
    'We are being led somewhere. I just cannot tell by whom yet.',
    'Two villagers die and we argue about tone? Come on.',
  ],
  // The human has spoken and the wolves need to look busy.
  acknowledge: [
    'Noted, {target}.',
    'I would not put it that way, {target}, but I follow the logic.',
    'Good — somebody is actually thinking, {target}.',
  ],
  // Small stalling noise while the bot "thinks".
  fill: [
    'Hold on. Let me think about that.',
    'Give me a second — I want to get this right.',
    'Hm. That changes the shape of the day.',
  ],
};

function say(ctx, kind, targetName) {
  const options = LINES[kind] || LINES.generic;
  const mine = (ctx.chats || [])
    .filter((m) => m.playerId === ctx.me.id)
    .slice(-4)
    .map((m) => m.text);
  const fresh = options.filter((line) => !mine.includes(line.replace('{target}', targetName || 'that player')));
  const line = pick(fresh.length ? fresh : options, ctx.rng);
  return line.replace('{target}', targetName || 'that player');
}

/* ------------------------- message planning ------------------------ */

/**
 * The vote decision, evaluated at the moment the ballot is cast. Bots can see
 * the tally so far, so the village can rally behind a leading wagon and wolves
 * can either join it or try to split it.
 */
function decideVote(view) {
  const me = view.you;
  if (!me || !me.alive) return [];
  const rng = makeRng(hash(`${me.id}:vote:${view.day}:${Math.floor((view.phaseEndsAt || 0) / 1000)}`));
  const ctx = analyse(view, rng);
  const scores = suspicionTable(ctx);
  ctx.scoresRaw = scores;
  const steps = [];

  // The seer opens up rather than let the table wander into a losing vote.
  if (me.role === 'seer' && me.claim !== 'seer' && ctx.knownWolves.size) {
    const wolf = ctx.livingOthers.find((p) => ctx.knownWolves.has(p.id));
    if (wolf) {
      steps.push({ type: 'claim', role: 'seer' });
      steps.push({ type: 'chat', text: say(ctx, 'seerReveal', wolf.name) });
      steps.push({ type: 'accuse', targetId: wolf.id });
      steps.push({ type: 'vote', targetId: wolf.id });
      return steps;
    }
  }

  // Reveal clears before the vote so the table stops chasing innocents.
  if (me.role === 'seer' && ctx.knownWolves.size === 0 && (me.knowledge || []).length) {
    const cleared = (me.knowledge || []).filter((k) => !k.isWolf);
    const shared = new Set((view.chat || []).filter((m) => m.kind === 'clear' && m.playerId === me.id).map((m) => m.targetId));
    const fresh = cleared.find((k) => !shared.has(k.targetId) && ctx.byId(k.targetId)?.alive);
    if (fresh) {
      if (me.claim !== 'seer') steps.push({ type: 'claim', role: 'seer' });
      steps.push({ type: 'clear', targetId: fresh.targetId });
    }
  }

  // A real seer contests an impostor's claim.
  if (me.role === 'seer' && me.claim !== 'seer' && ctx.seerClaimants.some((c) => c.playerId !== me.id)) {
    const rival = ctx.seerClaimants.find((c) => c.playerId !== me.id);
    steps.push({ type: 'claim', role: 'seer' });
    steps.push({ type: 'chat', text: say(ctx, 'contend', ctx.nameOf(rival.playerId)) });
    steps.push({ type: 'vote', targetId: rival.playerId });
    return steps;
  }

  let desire = me.role === 'werewolf' ? wolfVote(ctx, scores) : villageVote(ctx, scores);

  // Late in the vote, a village bot joins the biggest existing wagon if its own
  // candidate cannot win — a split vote is worse than an imperfect one.
  if (me.role !== 'werewolf' && desire) {
    // Use the server clock from the view, never the host's own clock: a bot
    // reasoning in a simulation has a virtual clock, not a wall clock.
    const remaining = view.phaseEndsAt ? view.phaseEndsAt - (view.serverNow || Date.now()) : 0;
    const urgent = remaining < ((view.phaseDuration || 30) * 1000) / 2;
    const tally = new Map();
    for (const p of ctx.players) if (p.vote && p.vote !== 'skip') tally.set(p.vote, (tally.get(p.vote) || 0) + 1);
    const leaderId = [...tally.entries()].sort((a, b) => b[1] - a[1])[0];
    const mine = tally.get(desire.targetId) || 0;
    if (
      urgent &&
      leaderId &&
      leaderId[0] !== desire.targetId &&
      leaderId[1] > mine &&
      !ctx.knownWolves.has(leaderId[0]) &&
      !ctx.knownNotWolves.has(leaderId[0]) &&
      (scores.get(leaderId[0]) || 0) > -0.5
    ) {
      desire = { targetId: leaderId[0], confidence: Math.max(desire.confidence, 0.5), merged: true };
    }
  }

  if (!desire) {
    steps.push({ type: 'vote', targetId: 'skip' });
    return steps;
  }

  const targetName = ctx.nameOf(desire.targetId);
  const alreadyAccused = (view.accusations || []).some(
    (a) => a.playerId === me.id && a.targetId === desire.targetId
  );
  if (!alreadyAccused && rng() < (me.role === 'werewolf' ? 0.9 : 0.55)) {
    steps.push({ type: 'accuse', targetId: desire.targetId, text: say(ctx, 'accuse', targetName) });
  }
  steps.push({ type: 'vote', targetId: desire.targetId });
  return steps;
}

/**
 * Produces the bot's public actions for whatever phase it is in.
 * Returns an array of steps: { type: 'chat'|'claim'|'vote'|'night', ... }.
 * The controller applies them with human-like delays.
 */
function planFor(view) {
  const me = view.you;
  if (!me) return [];
  const rng = makeRng(hash(`${me.id}:${view.day}:${view.phase}`));
  const ctx = analyse(view, rng);
  const scores = suspicionTable(ctx);
  ctx.scoresRaw = scores;
  const steps = [];

  if (!me.alive) return steps;

  if (view.phase === 'vote') {
    // The vote itself is decided when the bot actually casts it (see
    // decideVote), so it can respond to the wagon forming in real time.
    return [];
  }

  if (view.phase === 'discuss' || view.phase === 'dawn') {
    const hasClaimed = !!me.claim;
    // Dawn is a report, not a conversation: the engine mutes chat until
    // discussion opens, so a bot talking here is talking to itself.
    const talking = view.phase === 'discuss';

    // Seer claims when the moment is right.
    if (me.role === 'seer' && !hasClaimed && me.claim !== 'seer' && ctx.knownWolves.size) {
      const pressure = (ctx.votesAgainst.get(me.id) || 0) > 0;
      const close = ctx.villageAlive <= ctx.knownWolfCount * 2 + 1;
      const accusedWolf = (ctx.view.accusations || []).some((a) => ctx.knownWolves.has(a.targetId));
      if (ctx.knownWolves.size && (close || pressure || accusedWolf || ctx.day >= 1)) {
        const wolf = ctx.livingOthers.find((p) => ctx.knownWolves.has(p.id));
        if (wolf) {
          steps.push({ type: 'claim', role: 'seer' });
          steps.push({ type: 'chat', text: say(ctx, 'seerReveal', wolf.name) });
          return steps;
        }
      }
    }
    if (me.role === 'seer' && hasClaimed && ctx.knownWolves.size) {
      const wolf = ctx.livingOthers.find((p) => ctx.knownWolves.has(p.id));
      if (wolf) {
        const already = (ctx.view.accusations || []).some(
          (a) => a.playerId === me.id && a.targetId === wolf.id
        );
        // Say it once. Repeating the reveal every phase is noise, not pressure.
        if (!already) steps.push({ type: 'accuse', targetId: wolf.id, text: say(ctx, 'seerContinue', wolf.name) });
        else steps.push({ type: 'chat', text: say(ctx, 'seerHold', wolf.name) });
        return steps;
      }
    }

    // With no wolf sighted yet, a seer still builds trust by vouching for
    // people they have cleared — and that shrinks the suspect pool.
    if (me.role === 'seer' && !hasClaimed && me.claim !== 'seer' && ctx.knownWolves.size === 0 && (me.knowledge || []).length) {
      const cleared = (me.knowledge || []).filter((k) => !k.isWolf);
      if (cleared.length && rng() < (ctx.day >= 2 ? 0.98 : 0.85)) {
        steps.push({ type: 'claim', role: 'seer' });
        const pick2 = cleared[cleared.length - 1];
        // Only state a clear the table has not already been told.
        const alreadySaid = (ctx.view.chat || []).some(
          (m) => m.kind === 'clear' && m.playerId === me.id && m.targetId === pick2.targetId
        );
        if (!alreadySaid) steps.push({ type: 'clear', targetId: pick2.targetId });
        return steps;
      }
    }
    if (me.role === 'seer' && hasClaimed && ctx.knownWolves.size === 0) {
      const cleared = (me.knowledge || []).filter((k) => !k.isWolf);
      const shared = new Set((ctx.view.chat || []).filter((m) => m.kind === 'clear' && m.playerId === me.id).map((m) => m.targetId));
      const fresh = cleared.find((k) => !shared.has(k.targetId));
      if (fresh) {
        steps.push({ type: 'clear', targetId: fresh.targetId });
        return steps;
      }
    }

    // Call out a seer whose claims keep coming back to bite them.
    const liar = ctx.seerClaimants.map((c) => c.playerId).find((id) => (ctx.contradictions.get(id) || 0) > 3);
    if (liar && me.role !== 'werewolf') {
      steps.push({ type: 'accuse', targetId: liar, text: say(ctx, 'accuse', ctx.nameOf(liar)) });
      return steps;
    }

    // A wolf caught in a contested claim pushes back.
    if (me.claim) {
      // Once your claim is public, pushing it again only looks desperate.
      const recentClaim = (ctx.view.chat || []).slice(-6).some((m) => m.kind === 'claim' && m.playerId === me.id);
      if (recentClaim) return steps;
    }
    if (me.role === 'werewolf' && me.claim === 'seer' && ctx.seerClaimants.length > 1) {
      const rival = ctx.seerClaimants.find((c) => c.playerId !== me.id);
      if (rival) {
        steps.push({ type: 'chat', text: say(ctx, 'contend', ctx.nameOf(rival.playerId)) });
        return steps;
      }
    }

    // A wolf counter-claims only when the seer has the pack cornered: it is a
    // desperate play, not a routine one. Pick a plausible "clear" as the story,
    // never a packmate, or the claim exposes the whole pack.
    const seerAccusedUs = (ctx.view.accusations || []).some(
      (a) => a.playerId === ctx.trustedSeer && ctx.knownWolves.has(a.targetId)
    );
    const seerNamedWolf = (ctx.seerResults.get(ctx.trustedSeer)?.namedWolf || 0) > 0;
    if (
      me.role === 'werewolf' &&
      !me.claim &&
      ctx.seerClaimants.length === 1 &&
      seerNamedWolf &&
      (seerAccusedUs || (ctx.votesAgainst.get(me.id) || 0) > 0) &&
      rng() < 0.6
    ) {
      const rival = ctx.seerClaimants[0];
      const fallback = ctx.livingOthers.find((p) => p.id !== rival.playerId && !ctx.knownWolves.has(p.id));
      steps.push({ type: 'claim', role: 'seer' });
      steps.push({ type: 'chat', text: say(ctx, 'contend', ctx.nameOf(rival.playerId)) });
      if (fallback) steps.push({ type: 'clear', targetId: fallback.id });
      return steps;
    }

    // A wolf whose packmate is being voted out backs their claim instead — the
    // accusation has to land on someone else, never on the claimant.
    if (me.role === 'werewolf' && !me.claim && ctx.seerClaimants.length === 1) {
      const rival = ctx.seerClaimants[0];
      const packmateUnderFire = (ctx.view.accusations || []).some(
        (a) => a.playerId === rival.playerId && ctx.knownWolves.has(a.targetId)
      );
      const scapegoat = [...ctx.livingOthers]
        .filter((p) => p.id !== rival.playerId && !ctx.knownWolves.has(p.id))
        .sort((a, b) => (scores.get(b.id) || 0) - (scores.get(a.id) || 0))[0];
      if (packmateUnderFire && scapegoat && rng() < 0.6) {
        steps.push({ type: 'chat', text: say(ctx, 'vouch', ctx.nameOf(rival.playerId)) });
        steps.push({ type: 'accuse', targetId: scapegoat.id, text: say(ctx, 'accuse', scapegoat.name) });
        return steps;
      }
    }

    // Answer an accusation aimed at you.
    const accusedMe = (ctx.view.accusations || []).find((a) => a.targetId === me.id);
    const answered = (ctx.view.chat || []).some(
      (m) => m.playerId === me.id && m.kind === 'chat' && ctx.day === m.day && /banishing me|nothing to hide/i.test(m.text)
    );
    if (accusedMe && !answered) {
      const accuser = ctx.byId(accusedMe.playerId);
      const accuserId = accusedMe.playerId;
      steps.push({ type: 'chat', text: say(ctx, me.role === 'werewolf' ? 'wolfDeflect' : 'defend') });
      if (accuser && me.role !== 'werewolf' && (scores.get(accuserId) || 0) > 0.4) {
        steps.push({ type: 'accuse', targetId: accuserId, text: say(ctx, 'accuse', accuser.name) });
      }
      return steps;
    }

    // ---- conversation ------------------------------------------------
    // A table that only ever states positions feels like a machine. Bots read
    // the room: they answer questions, press the quiet, back a decent case,
    // and give the human something to react to. Discussion only — dawn is
    // muted.
    if (!talking) return steps;
    const mineToday = ctx.chats.filter((m) => m.playerId === me.id && m.day === ctx.day).length;
    const lastMine = ctx.chats.filter((m) => m.playerId === me.id).slice(-1)[0] || null;
    const sinceMine = lastMine ? ctx.chats.filter((m) => m.at > lastMine.at).length : 99;
    // Someone else has had the floor since this bot last spoke.
    let canChimeIn = sinceMine > 0;
    // A question still hanging in the air is the one thing worth speaking over
    // anybody for — otherwise a quiet bot never answers anyone.
    const openQuestion = ctx.question && ctx.question.playerId !== me.id ? ctx.question : null;
    if (openQuestion) canChimeIn = true;

    // Answer a question that is still hanging in the air. This is the most
    // human thing a bot can do, so it comes before making its own case.
    if (canChimeIn && openQuestion) {
      const asker = ctx.byId(openQuestion.playerId);
      const wantsMe = asker && new RegExp('\\b' + me.name + '\\b', 'i').test(openQuestion.text);
      // The person named answers. Failing that, the table's most talkative
      // seat picks it up rather than letting the question die.
      if (asker && (wantsMe || rng() < 0.75)) {
        steps.push({ type: 'chat', text: say(ctx, 'reply', asker.name) });
        return steps;
      }
    }

    // A human who has just spoken gets an answer from somebody in the room.
    if (ctx.unansweredHuman) {
      const human = ctx.byId(ctx.unansweredHuman.playerId);
      const asked = /\?/.test(ctx.unansweredHuman.text);
      // Being named is an instruction, not a suggestion: that bot answers.
      const named = new RegExp('\\b' + me.name + '\\b', 'i').test(ctx.unansweredHuman.text);
      if (human && (named || rng() < 0.7)) {
        steps.push({ type: 'chat', text: say(ctx, asked || named ? 'reply' : 'support', human.name) });
        return steps;
      }
    }

    // Press somebody who has been silent all day, once per day per bot.
    if (canChimeIn && ctx.silentToday.length && ctx.saidToday < 3 && rng() < 0.6) {
      const quiet = ctx.silentToday[rng() < 0.5 ? 0 : Math.floor(rng() * ctx.silentToday.length)];
      if (quiet) {
        // Carry the claim with the line: by the time it is spoken the person
        // may have answered, and nothing ages faster than accusing a silent
        // player who has just started talking.
        steps.push({ type: 'chat', text: say(ctx, 'pressQuiet', quiet.name), unlessSpoke: quiet.id });
        return steps;
      }
    }

    // Open the discussion if the room is dead.
    if (ctx.saidToday === 0 && mineToday === 0) {
      steps.push({ type: 'chat', text: say(ctx, me.role === 'werewolf' ? 'stir' : 'opener') });
      return steps;
    }

    // Ordinary chatter: accuse the top suspect, vouch for a friend, or
    // reflect on the night. Limited so the table is not drowned out — but a
    // silent table is worse than a noisy one.
    if (!canChimeIn && rng() < 0.9) return steps;
    if (mineToday >= 3 && rng() < 0.85) return steps;

    const roll = rng();
    const suspects = ctx.livingOthers
      .map((p) => ({ p, score: scores.get(p.id) || 0 }))
      .filter((entry) => !(me.role === 'werewolf' && ctx.knownWolves.has(entry.p.id)))
      .sort((a, b) => b.score - a.score);

    // If a packmate is under fire, shift the story to someone else loudly.
    const packUnderFire = me.role === 'werewolf'
      ? [...ctx.knownWolves].filter((id) => (ctx.votesAgainstWithinDay?.get(id) || 0) > 0)
      : [];

    if (me.role === 'werewolf') {
      if (roll < 0.85 && suspects.length) {
        steps.push({ type: 'accuse', targetId: suspects[0].p.id, text: say(ctx, 'accuse', suspects[0].p.name) });
      } else {
        steps.push({ type: 'chat', text: say(ctx, 'wolfDeflect') });
      }
    } else {
      if (roll < 0.55 && suspects.length && suspects[0].score > 0.65) {
        steps.push({ type: 'accuse', targetId: suspects[0].p.id, text: say(ctx, 'accuse', suspects[0].p.name) });
      } else if (roll < 0.66) {
        steps.push({ type: 'chat', text: say(ctx, 'defend') });
      } else if (roll < 0.78 && ctx.trustedSeer) {
        steps.push({ type: 'chat', text: say(ctx, 'vouch', ctx.nameOf(ctx.trustedSeer)) });
      } else if (roll < 0.9) {
        const report = (ctx.view.history || []).findLast?.((h) => h.type === 'night');
        if (report && !report.deaths?.length) steps.push({ type: 'chat', text: say(ctx, 'none') });
        else steps.push({ type: 'chat', text: say(ctx, 'doctorSoft') });
      } else {
        steps.push({ type: 'chat', text: say(ctx, 'generic') });
      }
    }
    return steps;
  }

  if (view.phase === 'night') {
    const choice = nightChoice(ctx);
    if (me.role === 'witch') {
      // Spend a potion only when it buys something: poison a seat the table
      // already fears, save one it already trusts. Otherwise sit the night out
      // so a potion is not wasted in the first minute of the game.
      const potions = (view.you && view.you.potions) || { save: true, poison: true };
      const danger = choice ? ctx.scoresRaw && ctx.scoresRaw.get(choice.poisonTargetId) : 0;
      if (potions.poison && choice && danger >= 1.5) {
        steps.push({ type: 'night', targetId: choice.poisonTargetId, potion: 'poison' });
      } else if (potions.save && choice && ctx.knownWolves.size === 0 && (view.day || 1) >= 2) {
        steps.push({ type: 'night', targetId: choice.saveTargetId, potion: 'save' });
      } else {
        steps.push({ type: 'night', targetId: null, potion: 'none' });
      }
      return steps;
    }
    if (me.role === 'hunter') {
      // Aim during the night so the shot is ready the moment they die.
      if (choice) steps.push({ type: 'aim', targetId: choice });
      return steps;
    }
    if (me.role === 'jester') {
      steps.push({ type: 'night', targetId: null, potion: 'none' });
      return steps;
    }
    if (choice) steps.push({ type: 'night', targetId: choice });
    return steps;
  }

  return steps;
}

function hash(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/* ---------------------------- controller --------------------------- */

/**
 * Drives bots for one game. The controller is stateless between ticks: it
 * asks the game what each bot can see, plans, and applies the steps with
 * jittered delays so the table feels human.
 */
class BotController {
  constructor(game, { log = () => {} } = {}) {
    this.game = game;
    this.log = log;
    this.queue = []; // { at, playerId, step }
    this.phaseKey = null;
    this.phaseStartedAt = null;
    this.planned = { key: null, ids: new Set() };
    this.lastVisibility = new Map(); // playerId -> seen phase key while alive
    this.seenChat = 0; // how much conversation the controller has reacted to
    this.reaction = null; // { at, playerId } — a line queued in reply to a human
  }

  get key() {
    return `${this.game.phase}:${this.game.day}`;
  }

  /** Notes phase transitions so "thinking time" is measured from the real start. */
  syncPhase(now) {
    const key = this.key;
    if (key !== this.phaseKey) {
      this.phaseKey = key;
      this.phaseStartedAt = now;
      this.planned = { key, ids: new Set() };
      // Anything left over from the previous phase is stale.
      this.queue = this.queue.filter((item) => item.phaseKey === key);
      this.reaction = null;
    }
    if (this.phaseStartedAt === null) this.phaseStartedAt = now;
  }

  /** How long a bot waits before its first move in this phase. */
  thinkDelay() {
    const game = this.game;
    const duration = (game.phaseDuration || 10) * 1000;
    // Never spend more than a small slice of the phase thinking, however fast
    // the table is running: a 2s vote cannot absorb a 300ms pause plus jitter.
    const cap = Math.max(80, duration * 0.3);
    if (game.phase === 'vote') return Math.min(2500, duration * 0.15, cap);
    // Nobody answers a question the instant it is asked. Discussion opens with
    // a genuine pause so the human gets a chance to speak first.
    if (game.phase === 'discuss') return Math.min(4200, duration * 0.1, cap);
    if (game.phase === 'dawn') return Math.min(1500, duration * 0.2, cap);
    return Math.min(1200, duration * 0.1, cap);
  }

  /**
   * Delays between a bot's actions are spread across the phase so that every
   * bot finishes acting (and voting) before the clock runs out.
   */
  schedule(playerId, steps, now) {
    const game = this.game;
    const duration = (game.phaseDuration || 10) * 1000;
    // Start after the thinking time that has already elapsed in this phase.
    const elapsed = now - this.phaseStartedAt;
    const startAt = now + Math.max(200, this.thinkDelay() - elapsed);
    const window = Math.max(300, duration * 0.55);
    // Talk is leaving a pause between lines: a case, a beat, then the
    // conclusion. Actions stay brisk so the phase is not wasted.
    const talking = game.phase === 'discuss' || game.phase === 'dawn';
    const base = talking ? 1600 : 900;
    const spacing = Math.min(base, Math.max(250, window / Math.max(1, steps.length)));
    steps.forEach((step, i) => {
      // A bot that just spoke waits a little longer before speaking again.
      const extra = step.type === 'chat' && i > 0 ? spacing * 0.4 : 0;
      this.queue.push({
        at: startAt + i * spacing + extra + Math.random() * spacing * 0.45,
        playerId,
        step,
        phaseKey: this.phaseKey,
      });
    });
  }

  /**
   * React to fresh conversation. Bots do not interrupt each other — exactly one
   * seat picks up the thread, and only when somebody else has spoken since.
   */
  reactToChat(now) {
    const game = this.game;
    const chat = game.chat || [];
    if (chat.length <= this.seenChat) return;
    const fresh = chat.slice(this.seenChat);
    this.seenChat = chat.length;

    if (game.phase !== 'discuss') return;
    if (this.reaction) return; // one live reply at a time

    const spoken = fresh.filter((m) => m.kind === 'chat');
    if (!spoken.length) return;
    const last = spoken[spoken.length - 1];

    // The room answers the human first; between bots the phase plan can wait.
    const fromHuman = [...game.players.values()].some((p) => p.id === last.playerId && !p.bot);
    if (!fromHuman && Math.random() > 0.35) return;

    // Prefer a seat that has not spoken yet this phase, so the answer feels
    // like a turn taken rather than an interruption.
    const quiet = game.bots.filter(
      (bot) =>
        bot.alive &&
        bot.id !== last.playerId &&
        !this.queue.some((item) => item.playerId === bot.id && item.step.type === 'chat')
    );
    const anyBot = game.bots.filter((bot) => bot.alive && bot.id !== last.playerId);
    let candidates = quiet.length ? quiet : anyBot;
    if (!candidates.length) return;

    // If somebody was named, they answer. That is what being spoken to means.
    const named = candidates.find((bot) =>
      new RegExp('\\b' + bot.name + '\\b', 'i').test(last.text)
    );
    if (!named) {
      const everyoneNamed = game.bots.find(
        (bot) => bot.alive && bot.id !== last.playerId && new RegExp('\\b' + bot.name + '\\b', 'i').test(last.text)
      );
      if (everyoneNamed) {
        candidates = [everyoneNamed];
        // Make room for the answer by dropping what they were about to say.
        this.queue = this.queue.filter(
          (item) => !(item.playerId === everyoneNamed.id && item.step.type === 'chat')
        );
      }
    }
    const responder = named || candidates[Math.floor(Math.random() * candidates.length)];
    // The reply replaces whatever this bot was about to say, and the floor is
    // then held by that one answer — nobody else piles on.
    this.queue = this.queue.filter(
      (item) => !(item.playerId === responder.id && item.step.type === 'chat')
    );
    const delay = 1200 + Math.random() * 2000; // a beat of thought, then an answer
    this.reaction = { at: now + delay, playerId: responder.id };
    this.queue.push({
      at: now + delay,
      playerId: responder.id,
      step: { type: 'react' },
      phaseKey: this.phaseKey,
    });
  }

  tick(now = Date.now()) {
    const game = this.game;
    if (game.phase === 'lobby' || game.phase === 'over') {
      this.queue = [];
      this.phaseKey = null;
      return;
    }
    this.syncPhase(now);
    this.queue.sort((a, b) => a.at - b.at);

    // Dispatch anything due.
    while (this.queue.length && this.queue[0].at <= now) {
      const { playerId, step } = this.queue.shift();
      this.apply(playerId, step);
    }

    // 1. Every bot takes in the current phase the moment it opens. A bot that
    //    joins a phase late (or wakes up already dead) simply has no opening.
    for (const bot of game.bots) {
      if (this.lastVisibility.get(bot.id) === this.phaseKey) continue;
      const view = game.viewFor(bot.id);
      if (view && view.you && view.you.alive) {
        this.lastVisibility.set(bot.id, this.phaseKey);
      } else if (view && view.you) {
        // Dead: nothing to do this phase, and nothing next phase either.
        this.planned.ids.add(bot.id);
        this.lastVisibility.set(bot.id, this.phaseKey);
      }
    }

    // 2. Someone said something. A real table turns its head; bots should not
    //    wait out a stale plan when a human addresses the room. One bot answers
    //    within a couple of seconds, then the queue is left alone again.
    this.reactToChat(now);

    // 3. Deadline guard. Ballots are deliberately held back so bots can react
    //    to the wagon, but a ballot that misses the deadline is a lost vote —
    //    and enough of those turn every day into a tie. Whatever is still
    //    uncast with the clock nearly out gets cast now.
    if (game.phase === 'vote' && typeof game.remainingMs === 'function') {
      const remaining = game.remainingMs();
      // Proportional, not a fixed number of milliseconds: a fast table's vote
      // is only a few seconds long, and a flat 2s window would swallow it.
      const voteLength = (game.phaseDuration || 10) * 1000;
      const late = remaining !== null && remaining < Math.max(400, voteLength * 0.2);
      // Ballots still queued for a moment that will never arrive are pulled
      // forward rather than dropped.
      if (late) {
        const ballots = this.queue.filter((item) => item.step.type === 'ballot' && item.phaseKey === this.phaseKey);
        for (const item of ballots) {
          item.at = now;
        }
        this.queue.sort((a, b) => a.at - b.at);
        while (this.queue.length && this.queue[0].at <= now) {
          const { playerId, step } = this.queue.shift();
          this.apply(playerId, step);
        }
        // Anything still without a ballot votes now. Outside this window the
        // stagger above is left alone, so the wagon can still form.
        for (const bot of game.bots) {
          if (!bot.alive || bot.vote) continue;
          const steps = decideVote(game.viewFor(bot.id));
          const ballot = steps.find((s) => s.type === 'vote');
          const targetId = ballot ? ballot.targetId : 'skip';
          if (targetId === 'skip' || game.players.get(targetId)?.alive) game.castVote(bot.id, targetId);
        }
      }
    }

    // 4. Plan for bots that have had their thinking time and are still undecided.
    if (now - this.phaseStartedAt < this.thinkDelay()) return;

    for (const bot of game.bots) {
      if (this.planned.ids.has(bot.id)) continue;
      if (this.lastVisibility.get(bot.id) !== this.phaseKey) continue; // arrived late
      const view = game.viewFor(bot.id);
      if (!view || !view.you || !view.you.alive) {
        this.planned.ids.add(bot.id);
        continue;
      }
      this.planned.ids.add(bot.id);

      // Night choices are held until the small hours: what was said during the
      // day (a seer claim, an accusation) changes who is worth killing.
      if (game.phase === 'night') {
        const remaining = game.remainingMs ? game.remainingMs() : 0;
        // A beat of deliberation, not a fraction of the night. Chat is muted
        // after dark, so nothing new can be learned by waiting longer — the
        // old "wait 45% of the phase" rule was pure dead air before dawn.
        const think = 1800 + Math.random() * 4200;
        const at = now + Math.max(200, Math.min(think, remaining * 0.5));
        this.queue.push({ at, playerId: bot.id, step: { type: 'decideNight' }, phaseKey: this.phaseKey });
        continue;
      }

      if (game.phase === 'vote') {
        // Plan the opening line now; the ballot itself is decided when cast.
        const views = planFor(view).filter((step) => step.type !== 'vote');
        if (views.length) this.schedule(bot.id, views, now);
        const castAt = now + this.castDelay();
        this.queue.push({ at: castAt, playerId: bot.id, step: { type: 'ballot' }, phaseKey: this.phaseKey });
      } else {
        const steps = planFor(view);
        if (steps.length) this.schedule(bot.id, steps, now);
      }
    }
  }

  /** Bots hold their ballot until a wagon forms, then commit near the deadline. */
  castDelay() {
    const game = this.game;
    const duration = (game.phaseDuration || 10) * 1000;
    const remaining = game.remainingMs ? game.remainingMs() : duration;
    // Land somewhere in the final third of the vote, with jitter so the table
    // does not flip in one silent block.
    // Spread ballots across the window: early voters commit on their read,
    // later voters get to react to the wagon. This is what stops every vote
    // from being a simultaneous tie.
    // Never plan a ballot for the last moments of the phase: the loop that
    // drives the controller may not tick again before the deadline.
    const latest = Math.max(200, remaining * 0.72);
    const wait = Math.max(200, remaining * (0.12 + Math.random() * 0.6));
    return Math.min(wait, latest);
  }

  apply(playerId, step) {
    const game = this.game;
    const player = game.players.get(playerId);
    if (!player || !player.alive) return;

    // A live reply: re-read the room at the moment of speaking, so the answer
    // is to what was actually said rather than to a plan made a phase ago.
    if (step.type === 'react') {
      this.reaction = null;
      if (game.phase !== 'discuss') return;

      // Somebody may have answered already, and this bot may have spoken a
      // moment ago. Either way there is nothing left to add right now.
      const recent = game.chat.slice(-4);
      const mineJustNow = recent.some(
        (m) => m.playerId === playerId && game.now() - m.at < 3000
      );
      if (mineJustNow) return;

      const view = game.viewFor(playerId);
      const line = planFor(view).find((s) => s.type === 'chat');
      if (!line) return;
      // Do not repeat the last thing this bot said, verbatim.
      const lastMine = [...game.chat].reverse().find((m) => m.playerId === playerId);
      if (lastMine && lastMine.text === line.text) return;

      const message = game.addChat(playerId, line.text);
      if (message && !message.error) {
        message.day = game.day;
        this.log(`[bot] ${player.name}: ${line.text}`);
      }
      return;
    }

    if (step.type === 'chat') {
      // A line that only makes sense if someone is still quiet.
      if (step.unlessSpoke) {
        const target = game.players.get(step.unlessSpoke);
        const spoke = game.chat.some((m) => m.playerId === step.unlessSpoke && m.kind === 'chat');
        if (!target || spoke) return;
      }
      const message = game.addChat(playerId, step.text);
      if (message && !message.error) {
        message.day = game.day;
        this.log(`[bot] ${player.name}: ${step.text}`);
      }
      return;
    }
    if (step.type === 'accuse') {
      const message = game.accuse(playerId, step.targetId);
      if (message && !message.error) {
        message.day = game.day;
        this.log(`[bot] ${player.name} accuses ${game.players.get(step.targetId)?.name}`);
        // The structured accusation is what bots reason about; the sentence is
        // what the table reads. Keep both, on the same message.
        if (step.text) {
          message.text = step.text;
          message.spoken = true;
        }
      }
      return;
    }
    if (step.type === 'clear') {
      const message = game.clearPlayer(playerId, step.targetId);
      if (message && !message.error) this.log(`[bot] ${player.name} clears ${game.players.get(step.targetId)?.name}`);
      return;
    }
    if (step.type === 'claim') {
      const message = game.claimRole(playerId, step.role);
      if (message && !message.error) this.log(`[bot] ${player.name} claims ${step.role}`);
      return;
    }
    if (step.type === 'decideNight' && game.phase === 'night') {
      if (player.nightAction) return;
      const fresh = game.viewFor(playerId);
      const steps = planFor(fresh);
      const action = steps.find((s) => s.type === 'night');
      if (action && game.players.get(action.targetId)?.alive) {
        game.nightAct(playerId, action.targetId);
      }
      return;
    }
    if (step.type === 'ballot' && game.phase === 'vote') {
      if (player.vote) return;
      const fresh = game.viewFor(playerId);
      const steps = decideVote(fresh);
      const ballot = steps.find((s) => s.type === 'vote');
      const line = steps.find((s) => s.type === 'accuse' || s.type === 'chat');
      if (line && line.type === 'accuse') game.accuse(playerId, line.targetId);
      else if (line) game.addChat(playerId, line.text);
      if (ballot && game.phase === 'vote' && !player.vote) {
        const targetId = ballot.targetId === 'skip' ? 'skip' : ballot.targetId;
        if (targetId === 'skip' || game.players.get(targetId)?.alive) {
          game.castVote(playerId, targetId);
          this.log(`[bot] ${player.name} votes ${targetId === 'skip' ? 'skip' : game.players.get(targetId)?.name}`);
        }
      }
      return;
    }
    if (step.type === 'vote' && game.phase === 'vote') {
      if (player.vote) return;
      if (step.targetId === 'skip' || game.players.get(step.targetId)?.alive) {
        game.castVote(playerId, step.targetId);
      }
      return;
    }
    if (step.type === 'night' && game.phase === 'night') {
      if (player.nightAction) return;
      if (step.potion) {
        game.nightAct(playerId, step.targetId, { potion: step.potion });
        return;
      }
      if (game.players.get(step.targetId)?.alive) game.nightAct(playerId, step.targetId);
      return;
    }
    if (step.type === 'aim' && player.role === 'hunter' && !player.revengeFired) {
      if (game.players.get(step.targetId)?.alive) game.hunterAim(playerId, step.targetId);
      return;
    }
  }

  /** True while the bots still have something to say this phase. */
  get busy() {
    return this.queue.length > 0;
  }
}

module.exports = {
  BotController,
  planFor,
  decideVote,
  analyse,
  suspicionTable,
  BOT_NAMES,
  ROLE_LABEL,
  makeRng,
};
