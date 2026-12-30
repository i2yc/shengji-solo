import test from "node:test";
import assert from "node:assert/strict";
import {
  LEVELS,
  cardPoints,
  cardPower,
  createDoubleDeck,
  effectiveSuit,
  isTrump,
  parseCards,
  totalPoints,
  tractorRank,
} from "../src/engine/cards.js";
import {
  decomposeSuitCards,
  evaluateTrickWinner,
  lastTrickKittyMultiplier,
  resolveThrow,
  validateFollowSelection,
  validateLeadSelection,
} from "../src/engine/patterns.js";
import {
  applyDeclaration,
  computeHandOutcome,
  createMatchState,
  dealOneCard,
  finalizeDeclarationAndGiveKitty,
  getAvailableDeclarations,
  resolveNoDeclarationFallback,
  startNewHand,
} from "../src/engine/rules.js";

test("double deck has 108 cards and 200 total points", () => {
  const deck = createDoubleDeck();
  assert.equal(deck.length, 108);
  assert.equal(totalPoints(deck), 200);
  const ids = new Set(deck.map((c) => c.id));
  assert.equal(ids.size, 108);
});

test("full trump ordering: BJ > SJ > trump level > off-suit level > trump suit > side suit", () => {
  const [bj, sj, h5, s5, c5, ha, h6, h4, sa] = parseCards([
    "BJ0", "XJ0", "H50", "S50", "C50", "HA0", "H60", "H40", "SA0",
  ]);
  const level = "5";
  const trump = "H";

  assert.ok(cardPower(bj, level, trump) > cardPower(sj, level, trump));
  assert.ok(cardPower(sj, level, trump) > cardPower(h5, level, trump));
  assert.ok(cardPower(h5, level, trump) > cardPower(s5, level, trump));
  assert.equal(cardPower(s5, level, trump), cardPower(c5, level, trump));
  assert.ok(cardPower(s5, level, trump) > cardPower(ha, level, trump));
  assert.ok(cardPower(ha, level, trump) > cardPower(h6, level, trump));
  assert.ok(cardPower(h6, level, trump) > cardPower(h4, level, trump));
  assert.equal(isTrump(sa, level, trump), false);
  assert.equal(isTrump(s5, level, trump), true);
  assert.equal(effectiveSuit(s5, level, trump), "TRUMP");
});

test("tractor adjacency across level rank, trump level, and jokers", () => {
  // Side suit across level rank 5: S44 + S66 is a 2-pair tractor
  const sideAcross = parseCards(["S40", "S41", "S60", "S61"]);
  const c1 = decomposeSuitCards(sideAcross, "5", "H");
  assert.equal(c1.length, 1);
  assert.equal(c1[0].type, "tractor");
  assert.equal(c1[0].length, 2);

  // Trump A + off-suit level + trump level + SJ + BJ -> 5-pair mega tractor!
  const megaTrump = parseCards([
    "HA0", "HA1", "S50", "S51", "H50", "H51", "XJ0", "XJ1", "BJ0", "BJ1",
  ]);
  const c2 = decomposeSuitCards(megaTrump, "5", "H");
  assert.equal(c2.length, 1);
  assert.equal(c2[0].type, "tractor");
  assert.equal(c2[0].length, 5);

  // Two different off-suit level pairs (S55 + C55) are NOT a tractor
  const twoOff = parseCards(["S50", "S51", "C50", "C51"]);
  const c3 = decomposeSuitCards(twoOff, "5", "H");
  assert.equal(c3.length, 2);
  assert.equal(c3[0].type, "pair");
  assert.equal(c3[1].type, "pair");

  // In No-Trump (NT), off-suit level pair + SJ pair IS a tractor
  const ntTractor = parseCards(["S50", "S51", "XJ0", "XJ1"]);
  const c4 = decomposeSuitCards(ntTractor, "5", "NT");
  assert.equal(c4.length, 1);
  assert.equal(c4[0].type, "tractor");
  assert.equal(c4[0].length, 2);
});

test("follow-suit legality for singles, pairs, and tractors", () => {
  const level = "2";
  const trump = "H";

  // Pair lead: player holding a pair in led suit MUST play a pair
  const leadPair = parseCards(["SA0", "SA1"]);
  const handWithPair = parseCards(["S30", "S31", "S70", "S90", "D40"]);
  assert.equal(
    validateFollowSelection(parseCards(["S70", "S90"]), handWithPair, leadPair, level, trump).legal,
    false
  );
  assert.equal(
    validateFollowSelection(parseCards(["S30", "S31"]), handWithPair, leadPair, level, trump).legal,
    true
  );

  // Tractor lead: player holding a tractor MUST play a tractor
  const leadTractor = parseCards(["SK0", "SK1", "SA0", "SA1"]);
  const handWithTractor = parseCards(["S40", "S41", "S50", "S51", "S80", "S81", "S100"]);
  assert.equal(
    validateFollowSelection(parseCards(["S40", "S41", "S80", "S81"]), handWithTractor, leadTractor, level, trump).legal,
    false
  );
  assert.equal(
    validateFollowSelection(parseCards(["S40", "S41", "S50", "S51"]), handWithTractor, leadTractor, level, trump).legal,
    true
  );

  // Short in led suit: must play all cards of led suit + any discards
  const shortHand = parseCards(["S60", "D30", "D90", "H40"]);
  assert.equal(
    validateFollowSelection(parseCards(["D30", "D90"]), shortHand, leadPair, level, trump).legal,
    false
  );
  assert.equal(
    validateFollowSelection(parseCards(["S60", "D30"]), shortHand, leadPair, level, trump).legal,
    true
  );
});

test("throw (甩牌) validation and smallest-failed-component penalty", () => {
  const level = "2";
  const trump = "H";

  // Seat 0 leads SA + SK pair + S9 single (throw). Seat 1 (opponent) holds SJ -> beats S9!
  const throwCards = parseCards(["SA0", "SK0", "SK1", "S90"]);
  const hands = [
    [...throwCards, ...parseCards(["D30"])],
    parseCards(["SJ0", "D40"]), // Opponent beats S9
    parseCards(["SQ0", "SQ1"]), // Partner
    parseCards(["S30", "D50"]),
  ];
  const res = resolveThrow(throwCards, 0, hands, level, trump);
  assert.equal(res.failed, true);
  assert.equal(res.finalCards.length, 1);
  assert.equal(res.finalCards[0].rank, "9");

  // Valid throw when opponents have no higher cards in spades (even if partner has SQ)
  const validThrow = parseCards(["SA0", "SA1", "SK0"]);
  const hands2 = [
    [...validThrow],
    parseCards(["S100", "S80"]),
    parseCards(["SK1"]), // Partner holds SK1, equal not higher, and partner doesn't block anyway
    parseCards(["D40", "D50"]),
  ];
  const res2 = resolveThrow(validThrow, 0, hands2, level, trump);
  assert.equal(res2.failed, false);
  assert.equal(res2.finalCards.length, 3);
});

test("trick winner: earlier wins ties, trumping requires matching structure", () => {
  const level = "5";
  const trump = "H";

  // Equal off-suit level cards: earlier player wins
  const tiePlays = [
    { seat: 0, cards: parseCards(["S50"]) },
    { seat: 1, cards: parseCards(["C50"]) },
    { seat: 2, cards: parseCards(["D50"]) },
    { seat: 3, cards: parseCards(["H40"]) },
  ];
  assert.equal(evaluateTrickWinner(tiePlays, level, trump).winnerSeat, 0);

  // Side pair led: two non-pair trumps do NOT trump a pair; a trump pair DOES!
  const pairPlays = [
    { seat: 0, cards: parseCards(["SA0", "SA1"]) },
    { seat: 1, cards: parseCards(["H30", "H90"]) }, // Not a pair -> fails to trump
    { seat: 2, cards: parseCards(["H40", "H41"]) }, // Trump pair -> wins!
    { seat: 3, cards: parseCards(["H70", "H71"]) }, // Higher trump pair -> over-trumps!
  ];
  const ev = evaluateTrickWinner(pairPlays, level, trump);
  assert.equal(ev.winnerSeat, 3);
  assert.equal(ev.trumped, true);
});

test("declaring hierarchy and no-declaration kitty flip fallback", () => {
  const hand = parseCards(["H20", "H21", "S20", "XJ0", "XJ1", "BJ0", "BJ1"]);
  const opts0 = getAvailableDeclarations(hand, "2", null, 0);
  assert.ok(opts0.some((o) => o.suit === "H" && o.strength === 1));
  assert.ok(opts0.some((o) => o.suit === "H" && o.strength === 2));
  assert.ok(opts0.some((o) => o.suit === "NT" && o.strength === 3));
  assert.ok(opts0.some((o) => o.suit === "NT" && o.strength === 4));

  // After a pair declaration (strength 2), another suited pair cannot overcall; only NT (3/4) can
  const curPair = { seat: 1, suit: "C", strength: 2 };
  const optsAfterPair = getAvailableDeclarations(hand, "2", curPair, 0);
  assert.equal(optsAfterPair.every((o) => o.suit === "NT"), true);

  // Fallback flips first non-joker card in kitty
  const kitty = parseCards(["BJ0", "XJ0", "D70", "C30", "H80", "S40", "S90", "D20"]);
  const fb = resolveNoDeclarationFallback(kitty, 1, null);
  assert.equal(fb.trumpSuit, "D");
  assert.equal(fb.flippedCard.id, "D-7-0");
  assert.equal(fb.dealer, 0);
});

test("scoring thresholds, kitty multiplier, and level A win condition", () => {
  const kittyWith25 = parseCards(["S50", "S100", "SK0", "D20", "D30", "D40", "C60", "C70"]); // 25 pts

  // Dealer wins last trick with 0 defender pts -> +3 levels (2 -> 5)
  const o1 = computeHandOutcome({
    teamLevels: [0, 0],
    dealer: 0,
    defenderTrickPoints: 0,
    kitty: kittyWith25,
    lastTrickWinnerSeat: 2, // Dealer's partner
    lastTrickWinningCards: parseCards(["HA0"]),
    levelRank: "2",
    trumpSuit: "H",
  });
  assert.equal(o1.dealerRetains, true);
  assert.equal(o1.levelsGained, 3);
  assert.deepEqual(o1.newLevels, [3, 0]);
  assert.equal(o1.nextDealer, 2);
  assert.equal(o1.kittyBonusPoints, 0);

  // Defenders win last trick with a pair -> 25 * 4 = 100 bonus + 60 trick pts = 160 -> defenders take bank +2!
  const o2 = computeHandOutcome({
    teamLevels: [0, 0],
    dealer: 0,
    defenderTrickPoints: 60,
    kitty: kittyWith25,
    lastTrickWinnerSeat: 1,
    lastTrickWinningCards: parseCards(["HA0", "HA1"]),
    levelRank: "2",
    trumpSuit: "H",
  });
  assert.equal(o2.kittyMultiplier, 4);
  assert.equal(o2.kittyBonusPoints, 100);
  assert.equal(o2.totalDefenderPoints, 160);
  assert.equal(o2.dealerRetains, false);
  assert.equal(o2.levelsGained, 2);
  assert.deepEqual(o2.newLevels, [0, 2]);
  assert.equal(o2.nextDealer, 1);

  // 2-pair tractor last trick -> x8 multiplier
  assert.equal(
    lastTrickKittyMultiplier(parseCards(["S70", "S71", "S80", "S81"]), "2", "H"),
    8
  );

  // Defenders at K (index 11) scoring 160 (+2) cap at A (12) and do NOT win match yet
  const o3 = computeHandOutcome({
    teamLevels: [5, 11],
    dealer: 0,
    defenderTrickPoints: 160,
    kitty: parseCards(["D30", "D40", "D60", "D70", "C30", "C40", "C60", "C70"]),
    lastTrickWinnerSeat: 1,
    lastTrickWinningCards: parseCards(["HA0"]),
    levelRank: "7",
    trumpSuit: "H",
  });
  assert.equal(o3.newLevels[1], 12);
  assert.equal(o3.matchWinnerTeam, null);

  // Dealer team already at A (12) holds defenders to 65 pts -> WINS MATCH!
  const o4 = computeHandOutcome({
    teamLevels: [12, 10],
    dealer: 2,
    defenderTrickPoints: 65,
    kitty: parseCards(["D30", "D40", "D60", "D70", "C30", "C40", "C60", "C70"]),
    lastTrickWinnerSeat: 0,
    lastTrickWinningCards: parseCards(["HA0"]),
    levelRank: "A",
    trumpSuit: "H",
  });
  assert.equal(o4.matchWinnerTeam, 0);
});
