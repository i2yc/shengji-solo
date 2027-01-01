// Three-tier AI for Sheng Ji (升级): Easy (简单), Normal (普通), Hard (困难).
// Guaranteed legal plays, fast execution, partnership & card-tracking intelligence.

import {
  REGULAR_SUITS,
  cardPoints,
  cardPower,
  effectiveSuit,
  isTrump,
  totalPoints,
} from "../engine/cards.js";
import {
  buildLegalFollow,
  canCoverStructure,
  decomposeSuitCards,
  evaluateTrickWinner,
  extractPairsAndSingles,
  getFollowRequirements,
  validateFollowSelection,
  validateLeadSelection,
} from "../engine/patterns.js";
import { getAvailableDeclarations } from "../engine/rules.js";
import { buildTracker } from "./tracker.js";
import {
  chooseKittyBurialPIMC,
  choosePlayPIMC,
  createBurialSearch,
  createPlaySearch,
  runSearchAsync,
} from "./pimc.js";

export function getSeatDifficulty(settings, seat) {
  if (settings && settings.perSeatDifficulty && settings.perSeatDifficulty[seat]) {
    return settings.perSeatDifficulty[seat];
  }
  return (settings && settings.difficulty) || "normal";
}

// ---------------------------------------------------------------------------
// 1. Declaring (亮主 / 反主)
// ---------------------------------------------------------------------------

function scoreSuitForDeclare(hand, suit, levelRank) {
  if (suit === "NT") {
    const jokers = hand.filter((c) => c.suit === "JOKER").length;
    const levels = hand.filter((c) => c.rank === levelRank).length;
    const aces = hand.filter((c) => c.rank === "A").length;
    return jokers * 4 + levels * 2.5 + aces * 2;
  }
  const suitCards = hand.filter((c) => c.suit === suit && c.rank !== levelRank);
  const levelInSuit = hand.filter((c) => c.suit === suit && c.rank === levelRank).length;
  const { pairs } = extractPairsAndSingles(suitCards, levelRank, suit);
  const highCards = suitCards.filter((c) => c.rank === "A" || c.rank === "K").length;
  return suitCards.length * 1.5 + levelInSuit * 4 + pairs.length * 2 + highCards * 1.2;
}

export function chooseDeclaration(matchState, seat, difficulty = "normal", rng = Math.random) {
  const h = matchState.hand;
  if (!h) return null;
  const hand = h.hands[seat];
  const options = getAvailableDeclarations(hand, h.levelRank, h.declaration, seat);
  if (options.length === 0) return null;

  const isPostDeal = h.dealIndex >= 100;
  const partnerSeat = (seat + 2) % 4;
  const partnerDeclared = h.declaration && h.declaration.seat === partnerSeat;

  // Easy: only declares a pair, or single late with decent length
  if (difficulty === "easy") {
    const pairOpts = options.filter((o) => o.strength === 2);
    if (pairOpts.length > 0 && !partnerDeclared && (isPostDeal || rng() < 0.35)) {
      return pairOpts[0];
    }
    if (isPostDeal && !h.declaration) {
      const singleOpts = options.filter((o) => o.strength === 1);
      if (singleOpts.length > 0) return singleOpts[0];
    }
    return null;
  }

  // Normal & Hard: evaluate suit strength
  let bestOpt = null;
  let bestScore = -Infinity;
  for (const opt of options) {
    // Don't overcall partner unless self-reinforcing or massive NT
    if (partnerDeclared && opt.strength < 3) continue;
    // Don't overcall our own pair with anything weaker
    if (h.declaration && h.declaration.seat === seat && opt.strength === 2 && h.declaration.suit === opt.suit) {
      // Self-reinforcing single -> pair is great!
      return opt;
    }

    const score = scoreSuitForDeclare(hand, opt.suit, h.levelRank);
    if (opt.suit === "NT") {
      // Only declare NT with strong hand (especially in Hard)
      const threshold = difficulty === "hard" ? 18 : 16;
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        bestOpt = opt;
      }
    } else if (opt.strength === 2) {
      const threshold = isPostDeal ? 9 : difficulty === "hard" ? 13 : 11;
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        bestOpt = opt;
      }
    } else if (opt.strength === 1) {
      const threshold = isPostDeal ? 7 : difficulty === "hard" ? 12.5 : 10.5;
      if (score >= threshold && score > bestScore) {
        bestScore = score;
        bestOpt = opt;
      }
    }
  }

  // During dealing, wait a bit before declaring single unless strong
  if (bestOpt && !isPostDeal && bestOpt.strength === 1 && h.dealIndex < 48) {
    if (bestScore < 14) return null;
  }

  return bestOpt;
}

// ---------------------------------------------------------------------------
// 2. Kitty Burial (扣底)
// ---------------------------------------------------------------------------

export function chooseKittyBurialHeuristic(matchState, seat, difficulty = "normal") {
  const h = matchState.hand;
  const hand = [...h.hands[seat]];
  const { levelRank, trumpSuit } = h;

  if (difficulty === "easy") {
    // Simply bury the 8 lowest non-trump cards (or lowest cards overall)
    const sorted = [...hand].sort((a, b) => {
      const aT = isTrump(a, levelRank, trumpSuit) ? 1 : 0;
      const bT = isTrump(b, levelRank, trumpSuit) ? 1 : 0;
      if (aT !== bT) return aT - bT;
      return cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit);
    });
    return sorted.slice(0, 8);
  }

  // Normal & Hard: try to void short side suits, protect Aces/pairs/tractors/trumps, avoid burying points
  const bySuit = { TRUMP: [], S: [], H: [], C: [], D: [] };
  for (const c of hand) {
    bySuit[effectiveSuit(c, levelRank, trumpSuit)].push(c);
  }

  const sideSuits = REGULAR_SUITS.filter((s) => s !== trumpSuit);
  const buried = [];
  const usedIds = new Set();

  // First, check if we can cleanly void a short side suit (<= 5 cards, no A pair)
  const voidCandidates = sideSuits
    .map((s) => {
      const cards = bySuit[s];
      const pts = totalPoints(cards);
      const aces = cards.filter((c) => c.rank === "A").length;
      const { pairs } = extractPairsAndSingles(cards, levelRank, trumpSuit);
      const cost = cards.length * 10 + pts * 1.4 + aces * 18 + pairs.length * 8;
      return { suit: s, cards, cost };
    })
    .filter((x) => x.cards.length > 0 && x.cards.length <= 5)
    .sort((a, b) => a.cost - b.cost);

  if (difficulty === "hard" || difficulty === "normal") {
    for (const vc of voidCandidates) {
      if (buried.length + vc.cards.length <= 8 && vc.cards.filter((c) => c.rank === "A").length === 0) {
        // Voiding a short suit with <= 15 pts is usually strong
        if (totalPoints(vc.cards) <= (difficulty !== "easy" ? 20 : 10)) {
          for (const c of vc.cards) {
            buried.push(c);
            usedIds.add(c.id);
          }
        }
      }
    }
  }

  // Score remaining cards for burial (LOWER score = MORE desirable to bury)
  const remaining = hand.filter((c) => !usedIds.has(c.id));
  const pairIds = new Set();
  for (const s of Object.keys(bySuit)) {
    const remS = bySuit[s].filter((c) => !usedIds.has(c.id));
    const { pairs } = extractPairsAndSingles(remS, levelRank, trumpSuit);
    for (const p of pairs) {
      for (const c of p.cards) pairIds.add(c.id);
    }
  }

  remaining.sort((a, b) => {
    const scoreCard = (c) => {
      let sc = 0;
      const trump = isTrump(c, levelRank, trumpSuit);
      if (trump) sc += 200 + cardPower(c, levelRank, trumpSuit);
      else sc += cardPower(c, levelRank, trumpSuit) * 2;
      // Avoid burying points (unless forced)
      sc += cardPoints(c) * (difficulty !== "easy" ? 4.5 : 3.5);
      // Avoid breaking pairs in non-voided suits
      if (pairIds.has(c.id)) sc += 25;
      // Keep Aces and Kings
      if (!trump && c.rank === "A") sc += 40;
      if (!trump && c.rank === "K") sc += 15;
      // Slightly prefer burying from shorter remaining side suits
      if (!trump) {
        const len = bySuit[c.suit].filter((x) => !usedIds.has(x.id)).length;
        sc += len * 1.5;
      }
      return sc;
    };
    return scoreCard(a) - scoreCard(b);
  });

  while (buried.length < 8 && remaining.length > 0) {
    buried.push(remaining.shift());
  }
  return buried.slice(0, 8);
}

export function createHardBurialSearch(matchState, seat, rng = Math.random, opts = {}) {
  const base = chooseKittyBurialHeuristic(matchState, seat, "hard");
  return createBurialSearch(matchState, seat, base, rng, opts);
}

export function chooseKittyBurial(matchState, seat, difficulty = "normal", rng = Math.random, opts = {}) {
  const base = chooseKittyBurialHeuristic(matchState, seat, difficulty);
  if (difficulty === "hard") {
    return chooseKittyBurialPIMC(matchState, seat, base, rng, opts);
  }
  return base;
}

export async function chooseKittyBurialAsync(matchState, seat, difficulty = "normal", rng = Math.random, opts = {}) {
  const base = chooseKittyBurialHeuristic(matchState, seat, difficulty);
  if (difficulty === "hard") {
    const search = createBurialSearch(matchState, seat, base, rng, opts);
    return runSearchAsync(search, { budgetMs: opts.budgetMs != null ? opts.budgetMs : 30, chunkMs: opts.chunkMs || 8 });
  }
  return base;
}

// ---------------------------------------------------------------------------
// 3. Leading a Trick
// ---------------------------------------------------------------------------

function chooseLead(matchState, seat, difficulty, rng) {
  const h = matchState.hand;
  const hand = h.hands[seat];
  const { levelRank, trumpSuit, dealer } = h;
  const myTeam = seat % 2;
  const partnerSeat = (seat + 2) % 4;
  const oppSeats = [(seat + 1) % 4, (seat + 3) % 4];
  const amDealerTeam = myTeam === dealer % 2;

  // Group hand by effective suit
  const bySuit = { TRUMP: [], S: [], H: [], C: [], D: [] };
  for (const c of hand) bySuit[effectiveSuit(c, levelRank, trumpSuit)].push(c);

  const nonEmptySuits = Object.keys(bySuit).filter((s) => bySuit[s].length > 0);

  if (difficulty === "easy") {
    // Random, but do not throw away a single joker or top trump while other leads exist.
    const pool = [];
    for (const s of nonEmptySuits) {
      const comps = decomposeSuitCards(bySuit[s], levelRank, trumpSuit);
      for (const c of comps) {
        if (c.type === "single" || c.type === "pair") pool.push({ s, c });
      }
    }
    const safe = pool.filter(({ s, c }) => {
      if (hand.length <= 4) return true;
      const joker = c.cards.every((card) => card.rank === "BJ" || card.rank === "SJ");
      const topTrump = s === "TRUMP" && c.type === "single" && c.topPower >= 70;
      return !joker && !topTrump;
    });
    const choices = safe.length > 0 ? safe : pool;
    if (choices.length === 0) return [hand[0]];
    return choices[Math.floor(rng() * choices.length)].c.cards;
  }



  const tracker = difficulty !== "easy" ? buildTracker(h, seat) : null;
  const sideSuits = REGULAR_SUITS.filter((s) => s !== trumpSuit && bySuit[s].length > 0);

  // Hard: check for guaranteed-safe high throws (甩牌) in side suits or trump!
  if (difficulty !== "easy" && tracker && (!matchState.settings || matchState.settings.allowThrows !== false)) {
    for (const s of [...sideSuits, "TRUMP"]) {
      const cards = bySuit[s];
      if (cards.length < 2) continue;
      // Avoid throwing a side suit if an opponent is known void in it and trumps remain
      if (s !== "TRUMP") {
        const oppVoid = oppSeats.some((o) => tracker.isVoid(o, s));
        const unseenTrumps = tracker.unseenInSuit("TRUMP").length;
        if (oppVoid && unseenTrumps > 0) continue;
      }
      const comps = decomposeSuitCards(cards, levelRank, trumpSuit);
      const topComps = comps.filter((c) => tracker.isComponentTopInSuit(c, s));
      if (topComps.length >= 2) {
        // Combine up to 3 guaranteed top components into a clean throw
        const throwCards = topComps.slice(0, 3).flatMap((c) => c.cards);
        if (throwCards.length <= hand.length) {
          return throwCards;
        }
      }
    }
  }

  // Evaluate candidate single-component leads (tractors, pairs, singles)
  const candidates = [];
  for (const s of nonEmptySuits) {
    const comps = decomposeSuitCards(bySuit[s], levelRank, trumpSuit);
    for (const comp of comps) {
      let score = 0;
      const isT = s === "TRUMP";
      const pts = totalPoints(comp.cards);

      if (difficulty !== "easy" && tracker) {
        const isTop = tracker.isComponentTopInSuit(comp, s);
        const oppVoid = !isT && oppSeats.some((o) => tracker.isVoid(o, s));
        const partnerVoid = !isT && tracker.isVoid(partnerSeat, s);
        const unseenTrumps = tracker.unseenInSuit("TRUMP").length;

        if (comp.type === "tractor") {
          score += isTop ? 95 : 50;
          score += comp.length * 10;
        } else if (comp.type === "pair") {
          score += isTop ? 80 : 30;
        } else {
          score += isTop ? 70 : 15;
        }

        // Drawing trumps when we have trump control (especially dealer team)
        if (isT) {
          const myTrumpLen = bySuit.TRUMP.length;
          if (myTrumpLen >= 7 && unseenTrumps > 0) {
            score += amDealerTeam ? 25 : 12;
          } else if (hand.length > 4) {
            // Save trumps if we're short or near end for kitty
            score -= 18;
          }
          // Near the very end (<= 4 cards left), save top trumps for the last trick if possible
          if (hand.length <= 4 && isTop && comp.cardCount < hand.length) {
            score -= 25;
          }
        } else {
          if (oppVoid && unseenTrumps > 0) {
            score -= 45; // Don't walk into opponent's trump!
          }
          if (partnerVoid && !oppVoid && unseenTrumps > 0) {
            score += 35; // Feed partner a suit to trump!
          }
          if (!isTop && pts > 0) {
            score -= pts * 2.5; // Don't lead vulnerable points
          }
        }
      } else {
        // Normal difficulty heuristic
        const highPower = isT ? comp.topPower >= 70 : comp.topPower >= 10;
        if (comp.type === "tractor") score += highPower ? 85 : 55;
        else if (comp.type === "pair") score += highPower ? 75 : 35;
        else score += highPower ? 65 : 20;

        if (isT) {
          score += bySuit.TRUMP.length >= 8 ? 15 : -12;
        } else if (!highPower && pts > 0) {
          score -= pts * 2;
        }
      }

      const earlyLead = hand.length > 6;
      const singleJokerLead = comp.type === "single" && (comp.cards[0].rank === "BJ" || comp.cards[0].rank === "SJ");
      const jokerGroup = comp.cards.every((c) => c.rank === "BJ" || c.rank === "SJ");
      if (earlyLead && singleJokerLead) score -= 120;
      else if (earlyLead && jokerGroup) score -= 70;
      else if (earlyLead && isT && comp.type === "single" && comp.topPower >= 70) score -= 45;
      if (!isT && comp.cards.every((c) => c.rank === "A")) score += earlyLead ? 48 : 16;
      if (!isT && amDealerTeam && earlyLead && (comp.cards.every((c) => c.rank === "A") || (difficulty !== "easy" && tracker && tracker.isComponentTopInSuit(comp, s)))) score += 22;
      if (isT && !amDealerTeam && earlyLead && !singleJokerLead) score -= 8;
      if (isT && amDealerTeam && earlyLead && comp.type !== "single" && !jokerGroup) score += 12;
      candidates.push({ comp, score });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  return candidates[0].comp.cards;
}

// ---------------------------------------------------------------------------
// 4. Following a Trick
// ---------------------------------------------------------------------------

/**
 * Generate a diverse set of legal follow candidates for Normal/Hard AI to score.
 */
function generateFollowCandidates(hand, leadCards, levelRank, trumpSuit) {
  const N = leadCards.length;
  const ledSuit = effectiveSuit(leadCards[0], levelRank, trumpSuit);
  const handSuit = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);
  const leadComps = decomposeSuitCards(leadCards, levelRank, trumpSuit);

  const candidates = [];
  const seenKey = new Set();
  const add = (cards) => {
    if (!cards || cards.length !== N) return;
    const key = cards.map((c) => c.id).sort().join("|");
    if (seenKey.has(key)) return;
    const v = validateFollowSelection(cards, hand, leadCards, levelRank, trumpSuit);
    if (v.legal) {
      seenKey.add(key);
      candidates.push(cards);
    }
  };

  // Single-card fast path: every legal card is a candidate
  if (N === 1) {
    const pool = handSuit.length > 0 ? handSuit : hand;
    for (const c of pool) add([c]);
    return candidates;
  }

  // Always include baseline low & high legal follows
  add(buildLegalFollow(hand, leadCards, levelRank, trumpSuit, false));
  add(buildLegalFollow(hand, leadCards, levelRank, trumpSuit, true));

  // Case A: Void or short in ledSuit (handSuit.length <= N)
  if (handSuit.length <= N) {
    const need = N - handSuit.length;
    const otherCards = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) !== ledSuit);
    const trumpCards = otherCards.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === "TRUMP");
    const nonTrumpOthers = otherCards.filter((c) => effectiveSuit(c, levelRank, trumpSuit) !== "TRUMP");

    // 1. If completely void in ledSuit and ledSuit !== TRUMP, consider trumping with structure match!
    if (handSuit.length === 0 && ledSuit !== "TRUMP" && trumpCards.length >= N) {
      const leadTractors = leadComps.filter((c) => c.type === "tractor").map((c) => c.length);
      const leadPairs = leadComps.reduce(
        (s, c) => s + (c.type === "tractor" ? c.length : c.type === "pair" ? 1 : 0),
        0
      );
      if (canCoverStructure(trumpCards, leadTractors, leadPairs, levelRank, trumpSuit)) {
        // Low trump cover and high trump cover
        add(buildLegalFollow(trumpCards, leadCards.map((c) => c), levelRank, trumpSuit, false));
        // Build explicit trump covers by treating trumpCards as the suit
        const lowTrumpCover = buildTrumpCover(trumpCards, leadComps, levelRank, trumpSuit, false);
        const highTrumpCover = buildTrumpCover(trumpCards, leadComps, levelRank, trumpSuit, true);
        add(lowTrumpCover);
        add(highTrumpCover);
      }
    }

    // 2. Discard strategies for the remaining `need` cards:
    //    - Dump max points (to feed partner)
    const maxPts = [...otherCards].sort((a, b) => {
      const aT = isTrump(a, levelRank, trumpSuit) ? 1 : 0;
      const bT = isTrump(b, levelRank, trumpSuit) ? 1 : 0;
      if (aT !== bT) return aT - bT;
      const ptDiff = cardPoints(b) - cardPoints(a);
      if (ptDiff !== 0) return ptDiff;
      return cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit);
    });
    add([...handSuit, ...maxPts.slice(0, need)]);

    //    - Dump min points & lowest non-trumps (avoid feeding opponents)
    const minPts = [...otherCards].sort((a, b) => {
      const aT = isTrump(a, levelRank, trumpSuit) ? 1 : 0;
      const bT = isTrump(b, levelRank, trumpSuit) ? 1 : 0;
      if (aT !== bT) return aT - bT;
      const ptDiff = cardPoints(a) - cardPoints(b);
      if (ptDiff !== 0) return ptDiff;
      return cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit);
    });
    add([...handSuit, ...minPts.slice(0, need)]);

    //    - Pure non-trump low discard if available
    if (nonTrumpOthers.length >= need) {
      const lowSide = [...nonTrumpOthers].sort(
        (a, b) => cardPoints(a) - cardPoints(b) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit)
      );
      add([...handSuit, ...lowSide.slice(0, need)]);
    }

    return candidates;
  }

  // Case B: Has > N cards in ledSuit
  const { requiredTractors, requiredPairs } = getFollowRequirements(handSuit, leadComps, levelRank, trumpSuit);
  const { pairs, singles } = extractPairsAndSingles(handSuit, levelRank, trumpSuit);

  // If N === 2 (pair lead)
  if (N === 2) {
    if (requiredPairs >= 1) {
      for (const p of pairs) add(p.cards);
    } else {
      // No pairs in handSuit: pick lowest, highest, max-point, min-point combos
      const byLow = [...handSuit].sort((a, b) => cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
      const byPtsDesc = [...handSuit].sort((a, b) => cardPoints(b) - cardPoints(a) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
      const byPtsAsc = [...handSuit].sort((a, b) => cardPoints(a) - cardPoints(b) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
      add(byLow.slice(0, 2));
      add(byPtsDesc.slice(0, 2));
      add(byPtsAsc.slice(0, 2));
    }
    return candidates;
  }

  // Larger N (tractor or throw): add point-maximizing and point-minimizing legal fills
  if (requiredTractors.length === 0 && requiredPairs === 0) {
    const byPtsDesc = [...handSuit].sort((a, b) => cardPoints(b) - cardPoints(a) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
    const byPtsAsc = [...handSuit].sort((a, b) => cardPoints(a) - cardPoints(b) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
    add(byPtsDesc.slice(0, N));
    add(byPtsAsc.slice(0, N));
  } else {
    // Also try pairing required structure with high-point or low-point filler singles
    const baseLow = buildLegalFollow(hand, leadCards, levelRank, trumpSuit, false);
    add(baseLow);
    const baseHigh = buildLegalFollow(hand, leadCards, levelRank, trumpSuit, true);
    add(baseHigh);
    // Try swapping non-pair fillers if any
    if (singles.length > 0 && N > requiredPairs * 2) {
      const fillerNeed = N - requiredPairs * 2;
      const basePairs = extractPairsAndSingles(baseLow, levelRank, trumpSuit).pairs.slice(0, requiredPairs);
      const pairCards = basePairs.flatMap((p) => p.cards);
      const pairIds = new Set(pairCards.map((c) => c.id));
      const rem = handSuit.filter((c) => !pairIds.has(c.id));
      const remPtsDesc = [...rem].sort((a, b) => cardPoints(b) - cardPoints(a) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
      const remPtsAsc = [...rem].sort((a, b) => cardPoints(a) - cardPoints(b) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
      if (pairCards.length + fillerNeed === N) {
        add([...pairCards, ...remPtsDesc.slice(0, fillerNeed)]);
        add([...pairCards, ...remPtsAsc.slice(0, fillerNeed)]);
      }
    }
  }

  return candidates;
}

/**
 * Build a trump play covering leadComps (for trumping when void in led suit).
 */
function buildTrumpCover(trumpCards, leadComps, levelRank, trumpSuit, preferHigh) {
  const N = leadComps.reduce((s, c) => s + c.cardCount, 0);
  if (trumpCards.length < N) return null;

  const leadTractors = leadComps
    .filter((c) => c.type === "tractor")
    .map((c) => c.length)
    .sort((a, b) => b - a);
  const leadTotalPairs = leadComps.reduce(
    (s, c) => s + (c.type === "tractor" ? c.length : c.type === "pair" ? 1 : 0),
    0
  );

  const { pairs } = extractPairsAndSingles(trumpCards, levelRank, trumpSuit);
  const byTRank = new Map();
  for (const p of pairs) {
    if (!byTRank.has(p.tRank)) byTRank.set(p.tRank, []);
    byTRank.get(p.tRank).push(p);
  }

  const chosen = [];
  const usedIds = new Set();

  // Pick tractors
  const pickTractors = (idx, acc) => {
    if (idx === leadTractors.length) return acc;
    const len = leadTractors[idx];
    const ranks = [...byTRank.keys()].sort((a, b) => (preferHigh ? b - a : a - b));
    for (const r of ranks) {
      const startR = preferHigh ? r - len + 1 : r;
      let ok = true;
      for (let d = 0; d < len; d++) {
        const arr = byTRank.get(startR + d);
        if (!arr || arr.length === 0) {
          ok = false;
          break;
        }
      }
      if (ok) {
        const taken = [];
        for (let d = 0; d < len; d++) taken.push(byTRank.get(startR + d).shift());
        const res = pickTractors(idx + 1, [...acc, ...taken]);
        if (res) return res;
        for (let d = 0; d < len; d++) byTRank.get(startR + d).unshift(taken[d]);
      }
    }
    return null;
  };

  const tPairs = pickTractors(0, []);
  if (!tPairs) return null;
  for (const p of tPairs) {
    for (const c of p.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
  }

  // Remaining pairs
  let pairsSoFar = tPairs.length;
  const remPairs = [];
  for (const arr of byTRank.values()) for (const p of arr) remPairs.push(p);
  remPairs.sort((a, b) => (preferHigh ? b.power - a.power : a.power - b.power));
  for (const p of remPairs) {
    if (pairsSoFar >= leadTotalPairs) break;
    for (const c of p.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
    pairsSoFar++;
  }
  if (pairsSoFar < leadTotalPairs) return null;

  // Fill singles with lowest non-point trumps
  const rem = trumpCards
    .filter((c) => !usedIds.has(c.id))
    .sort((a, b) => cardPoints(a) - cardPoints(b) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
  for (const c of rem) {
    if (chosen.length >= N) break;
    chosen.push(c);
  }
  return chosen.length === N ? chosen : null;
}

function chooseFollow(matchState, seat, difficulty, rng) {
  const h = matchState.hand;
  const hand = h.hands[seat];
  const { levelRank, trumpSuit, currentTrick, dealer } = h;
  const leadCards = currentTrick[0].cards;

  const candidates = generateFollowCandidates(hand, leadCards, levelRank, trumpSuit);
  if (candidates.length === 0) {
    return buildLegalFollow(hand, leadCards, levelRank, trumpSuit, false);
  }

  if (difficulty === "easy") {
    return candidates[Math.floor(rng() * candidates.length)];
  }

  const myTeam = seat % 2;
  const isLastToAct = currentTrick.length === h.hands.length - 1;
  const isLastTrick = hand.length === leadCards.length;
  const curEval = evaluateTrickWinner(currentTrick, levelRank, trumpSuit);
  const partnerCurrentlyWinning = curEval.winnerSeat % 2 === myTeam;
  const pointsOnTable = currentTrick.reduce((s, p) => s + totalPoints(p.cards), 0);
  const tracker = difficulty !== "easy" ? buildTracker(h, seat) : null;

  // Check if partner's current win is likely secure against remaining players behind
  let partnerSecure = partnerCurrentlyWinning && isLastToAct;
  if (partnerCurrentlyWinning && !isLastToAct && difficulty !== "easy" && tracker) {
    const winPlay = curEval.winningPlay;
    const winSuit = effectiveSuit(winPlay.cards[0], levelRank, trumpSuit);
    const winComps = decomposeSuitCards(winPlay.cards, levelRank, trumpSuit);
    if (winComps.length === 1 && tracker.isComponentTopInSuit(winComps[0], winSuit)) {
      // Check if remaining opponent behind could trump
      const remainingSeats = [];
      for (let k = currentTrick.length + 1; k < 4; k++) {
        remainingSeats.push((currentTrick[0].seat + k) % 4);
      }
      const oppBehindVoid =
        winSuit !== "TRUMP" &&
        remainingSeats.some((s) => s % 2 !== myTeam && tracker.isVoid(s, winSuit)) &&
        tracker.unseenInSuit("TRUMP").length > 0;
      if (!oppBehindVoid) partnerSecure = true;
    }
  } else if (partnerCurrentlyWinning && !isLastToAct && difficulty === "normal") {
    // Simple heuristic: if partner played a very high card (A or Joker/level)
    const maxP = Math.max(...curEval.winningPlay.cards.map((c) => cardPower(c, levelRank, trumpSuit)));
    if (maxP >= 11 || maxP >= 70) partnerSecure = true;
  }

  let bestCards = candidates[0];
  let bestScore = -Infinity;

  for (const cand of candidates) {
    const simTrick = [...currentTrick, { seat, cards: cand }];
    const simEval = evaluateTrickWinner(simTrick, levelRank, trumpSuit);
    const myTeamWinsNow = simEval.winnerSeat % 2 === myTeam;
    const iWin = simEval.winnerSeat === seat;
    const candPts = totalPoints(cand);
    const totalTrickPts = pointsOnTable + candPts;
    const candTrumps = cand.filter((c) => isTrump(c, levelRank, trumpSuit)).length;
    const avgPower = cand.reduce((s, c) => s + cardPower(c, levelRank, trumpSuit), 0) / cand.length;

    let score = 0;

    if (partnerSecure) {
      // Partner has this trick locked up -> feed points and don't overtake partner!
      if (iWin) score -= 40;
      score += candPts * 6;
      score -= candTrumps * 20;
      score -= avgPower * 0.5;
    } else if (myTeamWinsNow) {
      // Winning the trick for our team
      if (isLastTrick) {
        // Last trick is HUGE because of kitty multiplier!
        score += 150;
      }
      score += 45 + totalTrickPts * (difficulty !== "easy" ? 3.5 : 2.5);
      // Prefer winning with the MINIMUM necessary power (don't waste Big Joker on a 5)
      score -= avgPower * 0.8;
      // If we are trumping a 0-point trick early, be conservative
      if (iWin && simEval.trumped && totalTrickPts === 0 && !isLastTrick) {
        score -= difficulty !== "easy" ? 35 : 20;
      }
      // If partner was already winning and we overtook, mild penalty unless necessary
      if (partnerCurrentlyWinning && iWin) {
        score -= 12;
      }
      // Feeding points to ourselves when we win is good!
      if (iWin) score += candPts * 2.5;
    } else {
      // Opponent is winning -> dump lowest non-point, non-trump cards!
      score -= candPts * (difficulty !== "easy" ? 8 : 6);
      score -= candTrumps * 25;
      score -= avgPower * 0.9;
    }

    // Slight bonus for not breaking pairs when discarding/following low
    if (!iWin && cand.length === 1) {
      const es = effectiveSuit(cand[0], levelRank, trumpSuit);
      const sameIdCount = hand.filter((c) => c.suit === cand[0].suit && c.rank === cand[0].rank).length;
      if (sameIdCount === 2) score -= 8;
      if (es === "TRUMP") score -= 12;
    }

    if (score > bestScore) {
      bestScore = score;
      bestCards = cand;
    }
  }

  return bestCards;
}

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

export function choosePlayHeuristic(matchState, seat, difficulty = "normal", rng = Math.random) {
  const h = matchState.hand;
  if (!h || h.currentTurn !== seat) return null;
  const hand = h.hands[seat];
  if (!hand || hand.length === 0) return null;

  if (h.currentTrick.length === 0) {
    const pick = chooseLead(matchState, seat, difficulty, rng);
    const v = validateLeadSelection(pick, hand, h.levelRank, h.trumpSuit);
    if (v.legal) {
      if (v.isThrow && matchState.settings && matchState.settings.allowThrows === false) {
        return v.components[0].cards;
      }
      return pick;
    }
    return [hand[0]];
  } else {
    const leadCards = h.currentTrick[0].cards;
    const pick = chooseFollow(matchState, seat, difficulty, rng);
    const v = validateFollowSelection(pick, hand, leadCards, h.levelRank, h.trumpSuit);
    if (v.legal) return pick;
    return buildLegalFollow(hand, leadCards, h.levelRank, h.trumpSuit, false);
  }
}

export function createHardPlaySearch(matchState, seat, rng = Math.random, opts = {}) {
  const base = choosePlayHeuristic(matchState, seat, "hard", rng);
  return createPlaySearch(matchState, seat, base, rng, opts);
}

export function choosePlay(matchState, seat, difficulty = "normal", rng = Math.random, opts = {}) {
  const base = choosePlayHeuristic(matchState, seat, difficulty, rng);
  if (difficulty === "hard") {
    return choosePlayPIMC(matchState, seat, base, rng, opts);
  }
  return base;
}

export async function choosePlayAsync(matchState, seat, difficulty = "normal", rng = Math.random, opts = {}) {
  const base = choosePlayHeuristic(matchState, seat, difficulty, rng);
  if (difficulty === "hard") {
    const search = createPlaySearch(matchState, seat, base, rng, opts);
    return runSearchAsync(search, { budgetMs: opts.budgetMs != null ? opts.budgetMs : 25, chunkMs: opts.chunkMs || 8 });
  }
  return base;
}
