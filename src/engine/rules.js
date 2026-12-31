// Full Sheng Ji (升级) game rules: declaring (亮主/反主), kitty (扣底),
// trick execution, scoring, level progression, and serializable game state machine.

import {
  LEVELS,
  REGULAR_SUITS,
  createDoubleDeck,
  shuffleDeck,
  totalPoints,
} from "./cards.js";
import {
  evaluateTrickWinner,
  lastTrickKittyMultiplier,
  resolveThrow,
  validateFollowSelection,
  validateLeadSelection,
} from "./patterns.js";

/**
 * Declaration strengths:
 *  1 = single level card of a regular suit
 *  2 = pair of level cards of a regular suit
 *  3 = pair of Small Jokers (NT)
 *  4 = pair of Big Jokers (NT)
 */
export function getAvailableDeclarations(hand, levelRank, currentDecl, seat) {
  const options = [];
  const curStrength = currentDecl ? currentDecl.strength : 0;

  // Check regular suits
  for (const suit of REGULAR_SUITS) {
    const levelCards = hand.filter((c) => c.suit === suit && c.rank === levelRank);
    if (levelCards.length >= 1 && curStrength < 1) {
      options.push({
        seat,
        suit,
        strength: 1,
        cards: [levelCards[0]],
        kind: "single",
      });
    }
    if (levelCards.length === 2) {
      // Can declare pair initially (curStrength === 0), overcall single (curStrength === 1),
      // or self-reinforce own single declaration (curStrength === 1)
      if (curStrength < 2) {
        options.push({
          seat,
          suit,
          strength: 2,
          cards: levelCards,
          kind: "pair",
        });
      }
    }
  }

  // Check Small Joker pair (NT, strength 3)
  const sjs = hand.filter((c) => c.suit === "JOKER" && c.rank === "SJ");
  if (sjs.length === 2 && curStrength < 3) {
    options.push({
      seat,
      suit: "NT",
      strength: 3,
      cards: sjs,
      kind: "sj_pair",
    });
  }

  // Check Big Joker pair (NT, strength 4)
  const bjs = hand.filter((c) => c.suit === "JOKER" && c.rank === "BJ");
  if (bjs.length === 2 && curStrength < 4) {
    options.push({
      seat,
      suit: "NT",
      strength: 4,
      cards: bjs,
      kind: "bj_pair",
    });
  }

  return options;
}

/**
 * Fallback when nobody declared during dealing:
 * Flip kitty cards from index 0; the first non-joker card's suit becomes trump.
 * (Since a double deck has only 4 jokers and the kitty has 8 cards, a regular suit is guaranteed.)
 */
export function resolveNoDeclarationFallback(kitty, roundNumber, currentDealer) {
  let flippedCard = kitty[0];
  let trumpSuit = "S";
  for (const c of kitty) {
    if (c.suit !== "JOKER") {
      flippedCard = c;
      trumpSuit = c.suit;
      break;
    }
  }
  const dealer = currentDealer != null ? currentDealer : 0; // Round 1 default: South (0)
  return {
    trumpSuit,
    flippedCard,
    dealer,
  };
}

/**
 * Compute end-of-hand scoring, kitty bonus, level changes, next dealer, and match victory.
 *
 * Standard two-deck thresholds:
 *  - defenderPoints === 0          -> Dealer team +3 (大光)
 *  - 1 <= defenderPoints < 40      -> Dealer team +2 (小光)
 *  - 40 <= defenderPoints < 80     -> Dealer team +1
 *  - 80 <= defenderPoints < 120    -> Defenders take bank (+0)
 *  - defenderPoints >= 120         -> Defenders take bank + floor((defenderPoints - 80) / 40)
 *
 * Level A rule:
 *  - Max level index is 12 ("A").
 *  - A team must PLAY level A AS DEALER and retain the bank (defenderPoints < 80) to win the match.
 *  - Upgrades that would exceed index 12 cap at 12 ("A").
 */
export function computeHandOutcome({
  teamLevels,
  dealer,
  defenderTrickPoints,
  kitty,
  lastTrickWinnerSeat,
  lastTrickWinningCards,
  levelRank,
  trumpSuit,
}) {
  const dealerTeam = dealer % 2;
  const defenderTeam = 1 - dealerTeam;

  const kittyRawPoints = totalPoints(kitty);
  const defendersWonLast = lastTrickWinnerSeat % 2 === defenderTeam;
  const kittyMultiplier = defendersWonLast
    ? lastTrickKittyMultiplier(lastTrickWinningCards, levelRank, trumpSuit)
    : 0;
  const kittyBonusPoints = defendersWonLast ? kittyRawPoints * kittyMultiplier : 0;
  const totalDefenderPoints = defenderTrickPoints + kittyBonusPoints;

  const newLevels = [...teamLevels];
  let dealerRetains = false;
  let levelsGained = 0;
  let winningTeam = dealerTeam;
  let nextDealer = dealer;
  let matchWinnerTeam = null;

  if (totalDefenderPoints < 80) {
    dealerRetains = true;
    winningTeam = dealerTeam;
    if (totalDefenderPoints === 0) levelsGained = 3;
    else if (totalDefenderPoints < 40) levelsGained = 2;
    else levelsGained = 1;

    if (teamLevels[dealerTeam] === 12) {
      // Dealer team was already on A and held the bank -> Match victory!
      matchWinnerTeam = dealerTeam;
      newLevels[dealerTeam] = 12;
    } else {
      newLevels[dealerTeam] = Math.min(12, teamLevels[dealerTeam] + levelsGained);
    }
    // Dealer rotates to partner
    nextDealer = (dealer + 2) % 4;
  } else {
    dealerRetains = false;
    winningTeam = defenderTeam;
    levelsGained = Math.floor((totalDefenderPoints - 80) / 40);
    // Defenders cannot win match by jumping past A; they cap at A and must play A as dealer
    newLevels[defenderTeam] = Math.min(12, teamLevels[defenderTeam] + levelsGained);
    // Dealer passes counter-clockwise to next player (an opponent)
    nextDealer = (dealer + 1) % 4;
  }

  return {
    dealerTeam,
    defenderTeam,
    defenderTrickPoints,
    kittyRawPoints,
    defendersWonLast,
    kittyMultiplier,
    kittyBonusPoints,
    totalDefenderPoints,
    dealerRetains,
    winningTeam,
    levelsGained,
    oldLevels: [...teamLevels],
    newLevels,
    nextDealer,
    matchWinnerTeam,
  };
}

/**
 * Create a fresh match state (levels start at index 0 = "2" for both teams).
 */
export function createMatchState(options = {}) {
  return {
    version: 1,
    teamLevels: [0, 0], // Team 0 (South/North), Team 1 (East/West)
    roundNumber: 0,
    dealer: null, // Determined by first declaration on round 1
    matchWinnerTeam: null,
    phase: "idle", // idle | dealing | declare_wait | bury | playing | hand_summary | match_over
    hand: null,
    history: [], // Brief log of completed hands
    settings: {
      difficulty: options.difficulty || "normal",
      perSeatDifficulty: options.perSeatDifficulty || null, // e.g. { 1: "easy", 2: "hard", 3: "normal" }
      dealSpeed: options.dealSpeed || "slow", // slow | medium | fast
      allowThrows: options.allowThrows !== false,
      sound: options.sound !== false,
      preferencesVersion: 3,
    },
  };
}

/**
 * Start a new hand: shuffle deck, set up 100 cards to deal + 8 kitty cards.
 */
export function startNewHand(matchState, rng = Math.random) {
  const roundNumber = matchState.roundNumber + 1;
  const dealer = matchState.dealer;
  const levelIndex = dealer != null ? matchState.teamLevels[dealer % 2] : matchState.teamLevels[0];
  const levelRank = LEVELS[levelIndex];
  const deck = shuffleDeck(createDoubleDeck(), rng);
  const dealOrder = deck.slice(0, 100);
  const kitty = deck.slice(100, 108);

  const handState = {
    roundNumber,
    levelIndex,
    levelRank,
    dealer, // null on round 1 until someone declares or fallback triggers
    trumpSuit: null,
    declaration: null, // { seat, suit, strength, cards, kind }
    fallbackFlip: null, // { flippedCard, trumpSuit } if nobody declared
    dealDeck: dealOrder,
    dealStartSeat: dealer != null ? dealer : 0,
    dealIndex: 0,
    hands: [[], [], [], []],
    kitty,
    originalKitty: [...kitty],
    defenderPoints: 0,
    currentLeader: null,
    currentTurn: null,
    currentTrick: [], // [{ seat, cards, throwFailed?, originalCards? }]
    lastTrick: null, // { plays, winnerSeat, points, trumped }
    trickNumber: 0,
    playedTricks: [],
    outcome: null,
  };

  return {
    ...matchState,
    roundNumber,
    phase: "dealing",
    hand: handState,
  };
}

/**
 * Deal one card to the next seat in counter-clockwise order starting from dealer (or South on round 1).
 */
export function dealOneCard(matchState) {
  const h = matchState.hand;
  if (!h || h.dealIndex >= 100) return matchState;
  const startSeat = h.dealStartSeat;
  const seat = (startSeat + h.dealIndex) % 4;
  const card = h.dealDeck[h.dealIndex];
  h.hands[seat].push(card);
  h.dealIndex += 1;
  if (h.dealIndex >= 100) {
    matchState.phase = "declare_wait";
  }
  return { seat, card, done: h.dealIndex >= 100 };
}

/**
 * Apply a declaration (亮主 / 反主) during dealing or declare_wait.
 */
export function applyDeclaration(matchState, decl) {
  const h = matchState.hand;
  if (!h) return { ok: false, reason: "no_hand" };
  const avail = getAvailableDeclarations(h.hands[decl.seat], h.levelRank, h.declaration, decl.seat);
  const match = avail.find((o) => o.suit === decl.suit && o.strength === decl.strength);
  if (!match) return { ok: false, reason: "invalid_declaration" };

  const previous = h.declaration;
  match.overcall = !!previous && previous.seat !== match.seat;
  h.declarationHistory = [...(h.declarationHistory || (previous ? [previous] : [])), match];
  h.declaration = match;
  h.trumpSuit = match.suit;
  // On round 1, whoever holds the winning declaration becomes dealer
  if (matchState.dealer == null) {
    h.dealer = match.seat;
  }
  return { ok: true, declaration: match };
}

/**
 * Finalize declaring phase, apply fallback if nobody declared, and give kitty to dealer.
 */
export function finalizeDeclarationAndGiveKitty(matchState) {
  const h = matchState.hand;
  if (!h) return matchState;
  if (!h.declaration) {
    const fb = resolveNoDeclarationFallback(h.kitty, h.roundNumber, matchState.dealer);
    h.trumpSuit = fb.trumpSuit;
    h.dealer = fb.dealer;
    h.fallbackFlip = fb;
  } else if (h.dealer == null) {
    h.dealer = h.declaration.seat;
  }

  // Give kitty to dealer (dealer now holds 33 cards)
  h.hands[h.dealer].push(...h.kitty);
  h.kitty = [];
  matchState.phase = "bury";
  return matchState;
}

/**
 * Dealer buries 8 cards into the kitty and begins trick play.
 */
export function applyKittyBurial(matchState, buriedCards) {
  const h = matchState.hand;
  if (!h || matchState.phase !== "bury") return { ok: false, reason: "wrong_phase" };
  if (!buriedCards || buriedCards.length !== 8) {
    return { ok: false, reason: "must_bury_8" };
  }
  const dealerHand = h.hands[h.dealer];
  const buryIds = new Set(buriedCards.map((c) => c.id));
  if (buryIds.size !== 8) return { ok: false, reason: "duplicate_cards" };
  for (const id of buryIds) {
    if (!dealerHand.some((c) => c.id === id)) return { ok: false, reason: "card_not_in_hand" };
  }

  h.hands[h.dealer] = dealerHand.filter((c) => !buryIds.has(c.id));
  h.kitty = [...buriedCards];
  h.currentLeader = h.dealer;
  h.currentTurn = h.dealer;
  h.trickNumber = 1;
  matchState.phase = "playing";
  return { ok: true };
}

/**
 * Execute a player's card play in the current trick.
 * Handles lead validation, throw resolution (and forced penalty play), follow validation,
 * trick completion, point tallying, and end-of-hand scoring.
 */
export function executePlay(matchState, seat, selectedCards) {
  const h = matchState.hand;
  if (!h || matchState.phase !== "playing") {
    return { ok: false, reasonKey: "err_wrong_phase" };
  }
  if (h.currentTurn !== seat) {
    return { ok: false, reasonKey: "err_not_your_turn" };
  }

  const playerHand = h.hands[seat];
  let finalCards = selectedCards;
  let throwResult = null;

  if (h.currentTrick.length === 0) {
    // Leading
    const v = validateLeadSelection(selectedCards, playerHand, h.levelRank, h.trumpSuit);
    if (!v.legal) return { ok: false, reasonKey: v.reasonKey, reasonParams: v.reasonParams };

    if (v.isThrow) {
      if (matchState.settings && matchState.settings.allowThrows === false) {
        return { ok: false, reasonKey: "err_throws_disabled" };
      }
      throwResult = resolveThrow(selectedCards, seat, h.hands, h.levelRank, h.trumpSuit);
      finalCards = throwResult.finalCards;
    }
  } else {
    // Following
    const leadCards = h.currentTrick[0].cards;
    const v = validateFollowSelection(selectedCards, playerHand, leadCards, h.levelRank, h.trumpSuit);
    if (!v.legal) return { ok: false, reasonKey: v.reasonKey, reasonParams: v.reasonParams };
  }

  // Remove finalCards from player's hand
  const playedIds = new Set(finalCards.map((c) => c.id));
  h.hands[seat] = playerHand.filter((c) => !playedIds.has(c.id));

  const playEntry = {
    seat,
    cards: finalCards,
    throwFailed: !!(throwResult && throwResult.failed),
    originalThrowCards: throwResult && throwResult.failed ? selectedCards : null,
  };
  h.currentTrick.push(playEntry);

  if (h.currentTrick.length < 4) {
    h.currentTurn = (seat + 1) % 4;
    return {
      ok: true,
      playEntry,
      trickComplete: false,
      handComplete: false,
      throwFailed: playEntry.throwFailed,
    };
  }

  // Trick complete!
  const evalRes = evaluateTrickWinner(h.currentTrick, h.levelRank, h.trumpSuit);
  const trickCards = h.currentTrick.flatMap((p) => p.cards);
  const trickPoints = totalPoints(trickCards);
  const defenderTeam = 1 - (h.dealer % 2);
  if (evalRes.winnerSeat % 2 === defenderTeam) {
    h.defenderPoints += trickPoints;
  }

  const completedTrick = {
    trickNumber: h.trickNumber,
    plays: [...h.currentTrick],
    winnerSeat: evalRes.winnerSeat,
    winningCards: evalRes.winningPlay.cards,
    points: trickPoints,
    trumped: evalRes.trumped,
  };
  h.lastTrick = completedTrick;
  h.playedTricks.push(completedTrick);
  h.currentTrick = [];

  // Check if hand is over (all hands empty)
  const handOver = h.hands.every((hand) => hand.length === 0);
  if (!handOver) {
    h.currentLeader = evalRes.winnerSeat;
    h.currentTurn = evalRes.winnerSeat;
    h.trickNumber += 1;
    return {
      ok: true,
      playEntry,
      trickComplete: true,
      completedTrick,
      handComplete: false,
      throwFailed: playEntry.throwFailed,
    };
  }

  // Hand over -> score & advance levels
  const outcome = computeHandOutcome({
    teamLevels: matchState.teamLevels,
    dealer: h.dealer,
    defenderTrickPoints: h.defenderPoints,
    kitty: h.kitty,
    lastTrickWinnerSeat: completedTrick.winnerSeat,
    lastTrickWinningCards: completedTrick.winningCards,
    levelRank: h.levelRank,
    trumpSuit: h.trumpSuit,
  });

  h.outcome = outcome;
  matchState.teamLevels = outcome.newLevels;
  matchState.dealer = outcome.nextDealer;
  matchState.matchWinnerTeam = outcome.matchWinnerTeam;
  matchState.phase = outcome.matchWinnerTeam != null ? "match_over" : "hand_summary";
  matchState.history.push({
    roundNumber: h.roundNumber,
    levelRank: h.levelRank,
    trumpSuit: h.trumpSuit,
    dealer: h.dealer,
    totalDefenderPoints: outcome.totalDefenderPoints,
    dealerRetains: outcome.dealerRetains,
    levelsGained: outcome.levelsGained,
    newLevels: [...outcome.newLevels],
  });

  return {
    ok: true,
    playEntry,
    trickComplete: true,
    completedTrick,
    handComplete: true,
    outcome,
    throwFailed: playEntry.throwFailed,
  };
}
