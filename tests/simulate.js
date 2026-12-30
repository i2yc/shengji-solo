// Large-scale bot-vs-bot simulation verifying zero crashes, zero illegal plays, zero stalls.
import assert from "node:assert/strict";
import { decomposeSuitCards } from "../src/engine/patterns.js";
import {
  applyDeclaration,
  applyKittyBurial,
  createMatchState,
  dealOneCard,
  executePlay,
  finalizeDeclarationAndGiveKitty,
  startNewHand,
} from "../src/engine/rules.js";
import {
  chooseDeclaration,
  chooseKittyBurial,
  choosePlay,
  getSeatDifficulty,
} from "../src/ai/bot.js";

// Fast deterministic PRNG (Mulberry32)
function makeRng(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function playOneHand(matchState, rng, stats) {
  let state = startNewHand(matchState, rng);

  // Deal 100 cards one-by-one with declarations during deal
  for (let i = 0; i < 100; i++) {
    const { seat } = dealOneCard(state);
    const diff = getSeatDifficulty(state.settings, seat);
    const decl = chooseDeclaration(state, seat, diff, rng);
    if (decl) {
      const res = applyDeclaration(state, decl);
      assert.equal(res.ok, true, "Declaration must be valid");
    }
  }

  // Post-deal declaration round
  for (let seat = 0; seat < 4; seat++) {
    const diff = getSeatDifficulty(state.settings, seat);
    const decl = chooseDeclaration(state, seat, diff, rng);
    if (decl) {
      const res = applyDeclaration(state, decl);
      assert.equal(res.ok, true, "Post-deal declaration must be valid");
    }
  }

  if (!state.hand.declaration) stats.fallbackHands++;
  else if (state.hand.trumpSuit === "NT") stats.ntHands++;

  finalizeDeclarationAndGiveKitty(state);
  const dealer = state.hand.dealer;
  const dealerDiff = getSeatDifficulty(state.settings, dealer);
  const buried = chooseKittyBurial(state, dealer, dealerDiff);
  const buryRes = applyKittyBurial(state, buried);
  assert.equal(buryRes.ok, true, "Kitty burial must be valid");

  // Play tricks until hand completes
  let guard = 0;
  while (state.phase === "playing") {
    guard++;
    assert.ok(guard <= 104, "Hand must not stall (max 100 plays)");
    const seat = state.hand.currentTurn;
    const diff = getSeatDifficulty(state.settings, seat);
    const cards = choosePlay(state, seat, diff, rng);
    assert.ok(cards && cards.length > 0, "Bot must pick cards");
    const res = executePlay(state, seat, cards);
    assert.equal(res.ok, true, `Bot play must be legal: ${res.reasonKey}`);
    stats.totalPlays++;
    if (res.throwFailed) stats.failedThrows++;
    if (res.trickComplete) stats.totalTricks++;
  }

  // Verify card conservation (8 kitty + all played tricks === 108)
  const playedCount = state.hand.playedTricks.reduce(
    (s, t) => s + t.plays.reduce((ps, p) => ps + p.cards.length, 0),
    0
  );
  assert.equal(playedCount + state.hand.kitty.length, 108, "All 108 cards must be conserved");
  assert.ok(state.hand.outcome, "Hand must produce an outcome");

  return state;
}

const t0 = Date.now();
const stats = {
  hands: 0,
  matches: 0,
  totalTricks: 0,
  totalPlays: 0,
  fallbackHands: 0,
  ntHands: 0,
  failedThrows: 0,
};

// 1. Run 1,500 single hands across all difficulty combinations
const configs = [
  { difficulty: "easy" },
  { difficulty: "normal" },
  { difficulty: "hard" },
  { perSeatDifficulty: { 0: "hard", 1: "easy", 2: "hard", 3: "easy" } },
  { perSeatDifficulty: { 0: "normal", 1: "hard", 2: "easy", 3: "normal" } },
];

for (let i = 0; i < 1500; i++) {
  const rng = makeRng(10000 + i);
  const cfg = configs[i % configs.length];
  let st = createMatchState(cfg);
  st = playOneHand(st, rng, stats);
  stats.hands++;
}

// 2. Run 100 complete full matches (2 -> A) with Hard (Team 0) vs Easy (Team 1)
let hardWins = 0;
let easyWins = 0;
let totalHandsInMatches = 0;

for (let m = 0; m < 100; m++) {
  const rng = makeRng(50000 + m);
  let st = createMatchState({
    perSeatDifficulty: { 0: "hard", 1: "easy", 2: "hard", 3: "easy" },
  });
  let handGuard = 0;
  while (st.phase !== "match_over") {
    handGuard++;
    assert.ok(handGuard <= 80, "Full match must complete without stalling");
    st = playOneHand(st, rng, stats);
    stats.hands++;
    totalHandsInMatches++;
  }
  stats.matches++;
  if (st.matchWinnerTeam === 0) hardWins++;
  else easyWins++;
}

// Additional full hands and matches with throws disabled at every difficulty.
stats.noThrowHands = 0;
stats.noThrowMatches = 0;
for (let m = 0; m < 12; m++) {
  const rng = makeRng(90000 + m);
  const st0 = createMatchState({ ...configs[m % configs.length], allowThrows: false });
  let st = st0;
  let guard = 0;
  while (st.phase !== "match_over") {
    assert.ok(++guard <= 150, "No-throw match must finish");
    st = playOneHand(st, rng, stats);
    for (const trick of st.hand.playedTricks) {
      const lead = trick.plays[0].cards;
      assert.equal(decomposeSuitCards(lead, st.hand.levelRank, st.hand.trumpSuit).length, 1,
        "Disabled mode must never lead a throw");
    }
    stats.noThrowHands++;
  }
  stats.noThrowMatches++;
}

const elapsedMs = Date.now() - t0;
console.log("Simulation PASSED!");
console.log(JSON.stringify({
  ...stats,
  avgHandsPerMatch: Number((totalHandsInMatches / stats.matches).toFixed(1)),
  hardVsEasyMatches: { hardWins, easyWins },
  elapsedMs,
}, null, 2));
