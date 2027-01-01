// PIMC Hard bot: legality across rule modes, difficulty tiers, determinism, and time-sliced search.
import test from "node:test";
import assert from "node:assert/strict";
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
  chooseKittyBurialHeuristic,
  choosePlay,
  choosePlayHeuristic,
  createHardBurialSearch,
  createHardPlaySearch,
} from "../src/ai/bot.js";
import { finishSearch, stepSearch } from "../src/ai/pimc.js";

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

function dealHand(numPlayers, allowThrows, rng) {
  let m = createMatchState({ numPlayers, difficulty: "hard", allowThrows });
  m = startNewHand(m, rng);
  for (let d = 0; d < (m.dealTotal || 100); d++) {
    const { seat } = dealOneCard(m);
    const c = chooseDeclaration(m, seat, "hard", rng);
    if (c) applyDeclaration(m, c);
  }
  for (let s = 0; s < numPlayers; s++) {
    const c = chooseDeclaration(m, s, "hard", rng);
    if (c) applyDeclaration(m, c);
  }
  finalizeDeclarationAndGiveKitty(m);
  return m;
}

const key = (cards) => cards.map((c) => c.id).sort().join(",");

for (const numPlayers of [4]) {
  for (const allowThrows of [true, false]) {
    test(`Hard PIMC plays only legal cards: ${numPlayers}P, throws ${allowThrows ? "on" : "off"}`, () => {
      let plays = 0;
      for (let i = 0; i < 6; i++) {
        const rng = makeRng(1000 + i * 13 + numPlayers);
        const m = dealHand(numPlayers, allowThrows, rng);
        const dealer = m.hand.dealer;
        const buried = chooseKittyBurial(m, dealer, "hard", rng);
        const kittySize = m.kittySize || (numPlayers === 6 ? 6 : 8);
        assert.equal(buried.length, kittySize);
        assert.equal(new Set(buried.map((c) => c.id)).size, kittySize);
        const handIds = new Set(m.hand.hands[dealer].map((c) => c.id));
        assert.ok(buried.every((c) => handIds.has(c.id)), "burial cards come from dealer hand");
        assert.equal(applyKittyBurial(m, buried).ok, true);
        while (m.phase === "playing") {
          const seat = m.hand.currentTurn;
          const diff = seat % 2 === 0 ? "hard" : "normal";
          const cards = choosePlay(m, seat, diff, rng);
          if (!allowThrows && m.hand.currentTrick.length === 0) {
            assert.ok(cards.length >= 1);
          }
          const res = executePlay(m, seat, cards);
          assert.equal(res.ok, true, `illegal ${diff} play: ${res.reason}`);
          plays++;
        }
      }
      assert.ok(plays > 100);
    });
  }
}

test("Normal keeps the previous heuristic; Easy is unchanged", () => {
  for (let i = 0; i < 3; i++) {
    const rng = makeRng(77 + i);
    const m = dealHand(4, true, rng);
    const dealer = m.hand.dealer;
    assert.equal(key(chooseKittyBurial(m, dealer, "normal", rng)), key(chooseKittyBurialHeuristic(m, dealer, "hard")));
    assert.equal(key(chooseKittyBurial(m, dealer, "easy", rng)), key(chooseKittyBurialHeuristic(m, dealer, "easy")));
    applyKittyBurial(m, chooseKittyBurial(m, dealer, "normal", rng));
    while (m.phase === "playing") {
      const seat = m.hand.currentTurn;
      const normal = choosePlay(m, seat, "normal", rng);
      const prevHard = choosePlayHeuristic(m, seat, "hard", rng);
      assert.equal(key(normal), key(prevHard));
      executePlay(m, seat, normal);
    }
  }
});

test("time-sliced Hard search matches a single-step search with the same samples", () => {
  const rngA = makeRng(4242);
  const m = dealHand(4, true, rngA);
  applyKittyBurial(m, chooseKittyBurialHeuristic(m, m.hand.dealer, "hard"));
  for (let k = 0; k < 12 && m.phase === "playing"; k++) {
    const seat = m.hand.currentTurn;
    const full = createHardPlaySearch(m, seat, makeRng(9), { maxSamples: 6 });
    stepSearch(full, 1e9);
    const sliced = createHardPlaySearch(m, seat, makeRng(9), { maxSamples: 6 });
    let guard = 0;
    while (!sliced.done && guard++ < 50) stepSearch(sliced, 0.0001);
    // Finish the sliced search's remaining samples regardless of per-step timing.
    while (!sliced.done && guard++ < 100) stepSearch(sliced, 1e9);
    if (full.cands) assert.equal(sliced.completedSamples, full.completedSamples);
    const a = finishSearch(sliced);
    const b = finishSearch(full);
    if (a && b) assert.equal(key(a), key(b));
    executePlay(m, seat, choosePlayHeuristic(m, seat, "hard", rngA));
  }
  const b1 = createHardBurialSearch(m, m.hand.dealer, makeRng(3), { maxSamples: 4 });
});
