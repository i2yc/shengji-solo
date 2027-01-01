import test from "node:test";
import assert from "node:assert/strict";
import {
  createMatchState,
  startNewHand,
  dealOneCard,
  finalizeDeclarationAndGiveKitty,
  applyKittyBurial,
} from "../src/engine/rules.js";
import { parseCards } from "../src/engine/cards.js";
import { choosePlay } from "../src/ai/bot.js";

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

function baseHand() {
  const rng = makeRng(1);
  let m = createMatchState({ numPlayers: 4, difficulty: "hard" });
  m = startNewHand(m, rng);
  for (let d = 0; d < 100; d++) dealOneCard(m);
  finalizeDeclarationAndGiveKitty(m);
  applyKittyBurial(m, m.hand.hands[m.hand.dealer].slice(0, 8));
  m.hand.dealer = 0;
  m.hand.trumpSuit = "H";
  m.hand.levelRank = "2";
  m.hand.trickNumber = 1;
  return m;
}

const label = (cards) => cards.map((c) => c.rank + c.suit).sort().join(" ");

test("declarer cashes side aces early instead of leading a big joker", () => {
  for (const diff of ["normal", "hard"]) {
    const m = baseHand();
    m.hand.hands[0] = parseCards(["BJ", "SJ", "HA", "HK", "SA", "SA1", "SK", "S9", "C8", "C7", "D6", "D5", "H3", "H4", "S3", "C3"]);
    m.hand.currentTurn = 0;
    m.hand.currentLeader = 0;
    m.hand.currentTrick = [];
    const play = choosePlay(m, 0, diff, () => 0.3);
    assert.ok(play.some((c) => c.rank === "A" && c.suit === "S"), diff + " should lead side ace, got " + label(play));
    assert.equal(play.some((c) => c.rank === "BJ" || c.rank === "SJ"), false, diff + " led a joker: " + label(play));
  }
});

test("bot beats an opponent's point trick when it can", () => {
  for (const diff of ["normal", "hard"]) {
    const m = baseHand();
    m.hand.currentTrick = [{ seat: 1, cards: parseCards(["SK"]) }];
    m.hand.currentTurn = 2;
    m.hand.hands[2] = parseCards(["SA", "S9", "S8", "C7", "D6", "H3", "BJ"]);
    const play = choosePlay(m, 2, diff, () => 0.2);
    assert.equal(label(play), "AS", diff + " should beat SK with SA, got " + label(play));
  }
});

test("bot does not overtake partner's winning joker", () => {
  for (const diff of ["normal", "hard"]) {
    const m = baseHand();
    m.hand.currentTrick = [{ seat: 0, cards: parseCards(["SJ"]) }];
    m.hand.currentTurn = 2;
    m.hand.hands[2] = parseCards(["BJ", "H4", "H5", "S8", "C7"]);
    const play = choosePlay(m, 2, diff, () => 0.2);
    assert.equal(play.some((c) => c.rank === "BJ"), false, diff + " overtook partner with BJ: " + label(play));
  }
});

test("easy bot does not lead a single big joker while other cards remain", () => {
  const m = baseHand();
  m.hand.hands[0] = parseCards(["BJ", "S9", "C8", "D6", "H3", "S3", "C3", "D8", "S7", "C9"]);
  m.hand.currentTurn = 0;
  m.hand.currentTrick = [];
  for (let i = 0; i < 12; i++) {
    const play = choosePlay(m, 0, "easy", () => (i + 0.5) / 12);
    assert.equal(play.length === 1 && play[0].rank === "BJ", false, "easy led BJ");
  }
});
