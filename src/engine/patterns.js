// Pattern decomposition (singles, pairs, tractors), follow-suit legality,
// throw (甩牌) validation & penalty, trumping, and trick-winner resolution.

import {
  cardPower,
  effectiveSuit,
  isSameCardIdentity,
  tractorRank,
} from "./cards.js";

/**
 * Group identical (suit, rank) cards in a same-effective-suit list into pairs and singles.
 * Returns { pairs: [{ suit, rank, cards: [c0, c1], power, tRank }], singles: [card] }
 */
export function extractPairsAndSingles(cards, levelRank, trumpSuit) {
  const buckets = new Map();
  for (const c of cards) {
    const key = `${c.suit}-${c.rank}`;
    if (!buckets.has(key)) buckets.set(key, []);
    buckets.get(key).push(c);
  }
  const pairs = [];
  const singles = [];
  for (const list of buckets.values()) {
    if (list.length === 2) {
      const sample = list[0];
      pairs.push({
        suit: sample.suit,
        rank: sample.rank,
        cards: list,
        power: cardPower(sample, levelRank, trumpSuit),
        tRank: tractorRank(sample, levelRank, trumpSuit),
      });
    } else if (list.length === 1) {
      singles.push(list[0]);
    } else if (list.length > 2) {
      // Impossible in standard 2-deck, but handle gracefully
      for (let i = 0; i + 1 < list.length; i += 2) {
        const sample = list[i];
        pairs.push({
          suit: sample.suit,
          rank: sample.rank,
          cards: [list[i], list[i + 1]],
          power: cardPower(sample, levelRank, trumpSuit),
          tRank: tractorRank(sample, levelRank, trumpSuit),
        });
      }
      if (list.length % 2 === 1) singles.push(list[list.length - 1]);
    }
  }
  pairs.sort((a, b) => b.tRank - a.tRank || b.power - a.power);
  singles.sort((a, b) => cardPower(b, levelRank, trumpSuit) - cardPower(a, levelRank, trumpSuit));
  return { pairs, singles };
}

/**
 * Find all maximal disjoint tractors from a list of pairs in the SAME effective suit.
 * Note: multiple off-suit level pairs share tRank === 12; only ONE of them can participate
 * in a chain passing through 12, while any other off-suit level pair stays as a standalone pair
 * (or can join another chain if one existed, which can't happen since other tRanks are unique).
 */
export function decomposeSuitCards(cards, levelRank, trumpSuit) {
  const { pairs, singles } = extractPairsAndSingles(cards, levelRank, trumpSuit);

  // Bucket pairs by tRank (usually 1 pair per tRank; tRank 12 can have up to 3-4 off-suit level pairs)
  const byTRank = new Map();
  for (const p of pairs) {
    if (!byTRank.has(p.tRank)) byTRank.set(p.tRank, []);
    byTRank.get(p.tRank).push(p);
  }

  const tractors = [];
  // Greedily extract the longest consecutive chain of tRanks repeatedly
  while (true) {
    const activeRanks = [...byTRank.entries()]
      .filter(([, arr]) => arr.length > 0)
      .map(([r]) => r)
      .sort((a, b) => a - b);

    let bestStart = -1;
    let bestLen = 0;
    let i = 0;
    while (i < activeRanks.length) {
      let j = i;
      while (j + 1 < activeRanks.length && activeRanks[j + 1] === activeRanks[j] + 1) {
        j++;
      }
      const len = j - i + 1;
      if (len >= 2 && (len > bestLen || (len === bestLen && activeRanks[j] > activeRanks[bestStart + bestLen - 1]))) {
        bestStart = i;
        bestLen = len;
      }
      i = j + 1;
    }

    if (bestLen < 2) break;

    const chosenPairs = [];
    for (let k = bestStart; k < bestStart + bestLen; k++) {
      const r = activeRanks[k];
      chosenPairs.push(byTRank.get(r).shift());
    }
    // Sort pairs high-to-low
    chosenPairs.sort((a, b) => b.tRank - a.tRank);
    tractors.push({
      type: "tractor",
      length: chosenPairs.length, // number of pairs (>= 2)
      cardCount: chosenPairs.length * 2,
      topPower: chosenPairs[0].power,
      topTRank: chosenPairs[0].tRank,
      pairs: chosenPairs,
      cards: chosenPairs.flatMap((p) => p.cards),
    });
  }

  // Remaining unused pairs
  const remPairs = [];
  for (const arr of byTRank.values()) {
    for (const p of arr) {
      remPairs.push({
        type: "pair",
        length: 1,
        cardCount: 2,
        topPower: p.power,
        topTRank: p.tRank,
        cards: p.cards,
      });
    }
  }
  remPairs.sort((a, b) => b.topPower - a.topPower);

  const singleComps = singles.map((c) => ({
    type: "single",
    length: 1,
    cardCount: 1,
    topPower: cardPower(c, levelRank, trumpSuit),
    topTRank: tractorRank(c, levelRank, trumpSuit),
    cards: [c],
  }));

  // Order: tractors (longest first, then highest), pairs (highest first), singles (highest first)
  tractors.sort((a, b) => b.length - a.length || b.topPower - a.topPower);
  return [...tractors, ...remPairs, ...singleComps];
}

/**
 * Checks whether a single-suit card set can cover a required structure of
 * tractor lengths (sorted desc) and extra pair count using disjoint pairs.
 */
export function canCoverStructure(cards, requiredTractorLengths, requiredTotalPairs, levelRank, trumpSuit) {
  const { pairs } = extractPairsAndSingles(cards, levelRank, trumpSuit);
  if (pairs.length < requiredTotalPairs) return false;
  if (requiredTractorLengths.length === 0) return true;

  // Backtracking search to assign disjoint tractors of the required lengths
  const byTRank = new Map();
  for (const p of pairs) {
    byTRank.set(p.tRank, (byTRank.get(p.tRank) || 0) + 1);
  }
  const allRanks = [...byTRank.keys()].sort((a, b) => a - b);

  function backtrack(idx) {
    if (idx === requiredTractorLengths.length) return true;
    const len = requiredTractorLengths[idx];
    for (let s = 0; s < allRanks.length; s++) {
      const startR = allRanks[s];
      let ok = true;
      for (let d = 0; d < len; d++) {
        if ((byTRank.get(startR + d) || 0) <= 0) {
          ok = false;
          break;
        }
      }
      if (ok) {
        for (let d = 0; d < len; d++) byTRank.set(startR + d, byTRank.get(startR + d) - 1);
        if (backtrack(idx + 1)) return true;
        for (let d = 0; d < len; d++) byTRank.set(startR + d, byTRank.get(startR + d) + 1);
      }
    }
    return false;
  }

  return backtrack(0);
}

/**
 * Given a player's cards in the led suit (handSuitCards) and the lead's decomposed components,
 * determine the required tractor lengths and required total pair count a legal follow must satisfy.
 */
export function getFollowRequirements(handSuitCards, leadComponents, levelRank, trumpSuit) {
  const { pairs: handPairs } = extractPairsAndSingles(handSuitCards, levelRank, trumpSuit);
  const leadTotalPairs = leadComponents.reduce(
    (sum, c) => sum + (c.type === "tractor" ? c.length : c.type === "pair" ? 1 : 0),
    0
  );
  const requiredPairs = Math.min(leadTotalPairs, handPairs.length);

  const leadTractors = leadComponents
    .filter((c) => c.type === "tractor")
    .map((c) => c.length)
    .sort((a, b) => b - a);

  if (leadTractors.length === 0 || handPairs.length < 2) {
    return { requiredTractors: [], requiredPairs };
  }

  // Greedily determine the strongest matchable tractor lengths from handSuitCards
  // For each led tractor length L, find the largest m <= L that can be matched alongside already matched ones.
  const requiredTractors = [];
  for (const L of leadTractors) {
    let matched = 0;
    for (let m = L; m >= 2; m--) {
      const candidate = [...requiredTractors, m].sort((a, b) => b - a);
      const pairSum = candidate.reduce((s, x) => s + x, 0);
      if (pairSum <= requiredPairs && canCoverStructure(handSuitCards, candidate, pairSum, levelRank, trumpSuit)) {
        matched = m;
        break;
      }
    }
    if (matched >= 2) {
      requiredTractors.push(matched);
      requiredTractors.sort((a, b) => b - a);
    }
  }

  return { requiredTractors, requiredPairs };
}

/**
 * Validate a leading play (syntax only: non-empty, all in hand, all same effective suit).
 * Throw (甩牌) opponent-check is handled separately by validateThrow().
 */
export function validateLeadSelection(selected, hand, levelRank, trumpSuit) {
  if (!selected || selected.length === 0) {
    return { legal: false, reasonKey: "err_empty" };
  }
  const handIds = new Set(hand.map((c) => c.id));
  const seen = new Set();
  for (const c of selected) {
    if (!handIds.has(c.id) || seen.has(c.id)) {
      return { legal: false, reasonKey: "err_not_in_hand" };
    }
    seen.add(c.id);
  }
  const firstSuit = effectiveSuit(selected[0], levelRank, trumpSuit);
  for (let i = 1; i < selected.length; i++) {
    if (effectiveSuit(selected[i], levelRank, trumpSuit) !== firstSuit) {
      return { legal: false, reasonKey: "err_mixed_suit" };
    }
  }
  const components = decomposeSuitCards(selected, levelRank, trumpSuit);
  return {
    legal: true,
    ledSuit: firstSuit,
    components,
    isThrow: components.length > 1,
  };
}

/**
 * Check if a throw (multi-component lead) is valid against opponents' hands.
 * If ANY opponent holds a strictly higher component of the same type & length in ledSuit,
 * the throw fails and the leader is forced to play the SMALLEST failed component.
 */
export function resolveThrow(selected, leaderSeat, allHands, levelRank, trumpSuit) {
  const ledSuit = effectiveSuit(selected[0], levelRank, trumpSuit);
  const components = decomposeSuitCards(selected, levelRank, trumpSuit);
  if (components.length <= 1) {
    return { valid: true, finalCards: selected, finalComponents: components, failed: false };
  }

  const failedComponents = [];
  for (const comp of components) {
    let beaten = false;
    for (let seat = 0; seat < 4; seat++) {
      if (seat % 2 === leaderSeat % 2) continue; // Only opponents can block a throw
      const oppSuitCards = allHands[seat].filter(
        (c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit
      );
      if (oppSuitCards.length < comp.cardCount) continue;

      if (comp.type === "single") {
        if (oppSuitCards.some((c) => cardPower(c, levelRank, trumpSuit) > comp.topPower)) {
          beaten = true;
          break;
        }
      } else if (comp.type === "pair") {
        const { pairs } = extractPairsAndSingles(oppSuitCards, levelRank, trumpSuit);
        if (pairs.some((p) => p.power > comp.topPower)) {
          beaten = true;
          break;
        }
      } else if (comp.type === "tractor") {
        // Check if opponent has ANY tractor of length >= comp.length with topPower > comp.topPower
        const { pairs } = extractPairsAndSingles(oppSuitCards, levelRank, trumpSuit);
        const rankSet = new Map();
        for (const p of pairs) {
          if (!rankSet.has(p.tRank) || p.power > rankSet.get(p.tRank)) {
            rankSet.set(p.tRank, p.power);
          }
        }
        for (const [topR, topP] of rankSet.entries()) {
          if (topP <= comp.topPower) continue;
          let ok = true;
          for (let d = 0; d < comp.length; d++) {
            if (!rankSet.has(topR - d)) {
              ok = false;
              break;
            }
          }
          if (ok) {
            beaten = true;
            break;
          }
        }
        if (beaten) break;
      }
    }
    if (beaten) failedComponents.push(comp);
  }

  if (failedComponents.length === 0) {
    return { valid: true, finalCards: selected, finalComponents: components, failed: false };
  }

  // Standard penalty: force leader to play the smallest failed component
  // Order smallest by: single < pair < shorter tractor < longer tractor, then lowest topPower
  const typeWeight = { single: 0, pair: 1, tractor: 2 };
  failedComponents.sort((a, b) => {
    if (typeWeight[a.type] !== typeWeight[b.type]) return typeWeight[a.type] - typeWeight[b.type];
    if (a.length !== b.length) return a.length - b.length;
    return a.topPower - b.topPower;
  });
  const forced = failedComponents[0];
  return {
    valid: false,
    failed: true,
    forcedComponent: forced,
    finalCards: forced.cards,
    finalComponents: [forced],
  };
}

/**
 * Validate a follower's card selection against the led play.
 */
export function validateFollowSelection(selected, hand, leadCards, levelRank, trumpSuit) {
  const N = leadCards.length;
  if (!selected || selected.length !== N) {
    return { legal: false, reasonKey: "err_wrong_count", reasonParams: { expected: N, actual: selected ? selected.length : 0 } };
  }
  const handIds = new Set(hand.map((c) => c.id));
  const seen = new Set();
  for (const c of selected) {
    if (!handIds.has(c.id) || seen.has(c.id)) {
      return { legal: false, reasonKey: "err_not_in_hand" };
    }
    seen.add(c.id);
  }

  const ledSuit = effectiveSuit(leadCards[0], levelRank, trumpSuit);
  const handSuitCards = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);
  const selSuitCards = selected.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);

  if (handSuitCards.length <= N) {
    // Must play ALL cards of ledSuit
    if (selSuitCards.length !== handSuitCards.length) {
      return {
        legal: false,
        reasonKey: "err_must_play_all_suit",
        reasonParams: { suit: ledSuit, count: handSuitCards.length },
      };
    }
    return { legal: true };
  }

  // Player has MORE than N cards of ledSuit: must play all N from ledSuit
  if (selSuitCards.length !== N) {
    return { legal: false, reasonKey: "err_must_follow_suit", reasonParams: { suit: ledSuit } };
  }

  const leadComponents = decomposeSuitCards(leadCards, levelRank, trumpSuit);
  const { requiredTractors, requiredPairs } = getFollowRequirements(
    handSuitCards,
    leadComponents,
    levelRank,
    trumpSuit
  );

  const { pairs: selPairs } = extractPairsAndSingles(selected, levelRank, trumpSuit);
  if (selPairs.length < requiredPairs) {
    return {
      legal: false,
      reasonKey: "err_must_follow_pair",
      reasonParams: { requiredPairs },
    };
  }
  if (requiredTractors.length > 0 && !canCoverStructure(selected, requiredTractors, requiredPairs, levelRank, trumpSuit)) {
    return {
      legal: false,
      reasonKey: "err_must_follow_tractor",
      reasonParams: { lengths: requiredTractors },
    };
  }

  return { legal: true };
}

/**
 * Determine the highest-order component power of a play that covers the lead's structure.
 * Used to compare two plays of the same winning suit (either both ledSuit or both TRUMP).
 */
function structureComparisonPower(cards, leadComponents, levelRank, trumpSuit) {
  const leadTractors = leadComponents
    .filter((c) => c.type === "tractor")
    .map((c) => c.length)
    .sort((a, b) => b - a);
  const leadTotalPairs = leadComponents.reduce(
    (s, c) => s + (c.type === "tractor" ? c.length : c.type === "pair" ? 1 : 0),
    0
  );

  if (!canCoverStructure(cards, leadTractors, leadTotalPairs, levelRank, trumpSuit)) {
    return -1;
  }

  if (leadTractors.length > 0) {
    // Compare by the highest topPower of a tractor of length leadTractors[0] in cards
    const maxLen = leadTractors[0];
    const { pairs } = extractPairsAndSingles(cards, levelRank, trumpSuit);
    const rankPower = new Map();
    for (const p of pairs) {
      if (!rankPower.has(p.tRank) || p.power > rankPower.get(p.tRank)) {
        rankPower.set(p.tRank, p.power);
      }
    }
    let best = -1;
    for (const [topR, topP] of rankPower.entries()) {
      let ok = true;
      for (let d = 0; d < maxLen; d++) {
        if (!rankPower.has(topR - d)) {
          ok = false;
          break;
        }
      }
      if (ok && topP > best) best = topP;
    }
    return best;
  }

  if (leadTotalPairs > 0) {
    const { pairs } = extractPairsAndSingles(cards, levelRank, trumpSuit);
    return pairs.length > 0 ? pairs[0].power : -1;
  }

  // Single(s) only
  let best = -1;
  for (const c of cards) {
    const p = cardPower(c, levelRank, trumpSuit);
    if (p > best) best = p;
  }
  return best;
}

/**
 * Determine the winner of a trick (partial or complete).
 * plays: Array of { seat, cards } in play order (plays[0] is the leader).
 * Returns { winnerSeat, winningPlay, trumped, winningIndex }.
 */
export function evaluateTrickWinner(plays, levelRank, trumpSuit) {
  if (!plays || plays.length === 0) return null;
  const lead = plays[0];
  const ledSuit = effectiveSuit(lead.cards[0], levelRank, trumpSuit);
  const leadComponents = decomposeSuitCards(lead.cards, levelRank, trumpSuit);
  const isThrowLead = leadComponents.length > 1;

  let winnerIdx = 0;
  let winnerIsTrump = ledSuit === "TRUMP";
  let winnerPower = structureComparisonPower(lead.cards, leadComponents, levelRank, trumpSuit);

  for (let i = 1; i < plays.length; i++) {
    const cards = plays[i].cards;
    const allLedSuit = cards.every((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);
    const allTrump = cards.every((c) => effectiveSuit(c, levelRank, trumpSuit) === "TRUMP");

    if (ledSuit !== "TRUMP" && allTrump) {
      // Potential trump (杀/毙)
      const p = structureComparisonPower(cards, leadComponents, levelRank, trumpSuit);
      if (p >= 0) {
        if (!winnerIsTrump || p > winnerPower) {
          winnerIdx = i;
          winnerIsTrump = true;
          winnerPower = p;
        }
      }
    } else if (allLedSuit && !winnerIsTrump) {
      // Same suit follow (note: a valid throw cannot be beaten in the same suit)
      if (!isThrowLead) {
        const p = structureComparisonPower(cards, leadComponents, levelRank, trumpSuit);
        if (p > winnerPower) {
          winnerIdx = i;
          winnerPower = p;
        }
      }
    } else if (ledSuit === "TRUMP" && allTrump) {
      // Both led and followed trump
      if (!isThrowLead) {
        const p = structureComparisonPower(cards, leadComponents, levelRank, trumpSuit);
        if (p > winnerPower) {
          winnerIdx = i;
          winnerPower = p;
        }
      }
    }
  }

  return {
    winnerSeat: plays[winnerIdx].seat,
    winningPlay: plays[winnerIdx],
    winningIndex: winnerIdx,
    trumped: ledSuit !== "TRUMP" && winnerIsTrump,
  };
}

/**
 * Kitty multiplier when defenders win the last trick:
 *  - Single: x2
 *  - Pair: x4
 *  - Tractor of length k: x(2^(k+1)) (2-pair = x8, 3-pair = x16)
 *  - Throw: based on the largest component in the winning play
 */
export function lastTrickKittyMultiplier(winningCards, levelRank, trumpSuit) {
  const comps = decomposeSuitCards(winningCards, levelRank, trumpSuit);
  let maxMult = 2;
  for (const c of comps) {
    if (c.type === "tractor") {
      const m = Math.pow(2, c.length + 1);
      if (m > maxMult) maxMult = m;
    } else if (c.type === "pair") {
      if (4 > maxMult) maxMult = 4;
    }
  }
  return maxMult;
}

/**
 * Generate a guaranteed-legal follow play from hand (useful as fallback & for AI candidate building).
 */
export function buildLegalFollow(hand, leadCards, levelRank, trumpSuit, preferHigh = false) {
  const N = leadCards.length;
  const ledSuit = effectiveSuit(leadCards[0], levelRank, trumpSuit);
  const handSuitCards = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === ledSuit);

  if (handSuitCards.length <= N) {
    const chosen = [...handSuitCards];
    const others = hand
      .filter((c) => effectiveSuit(c, levelRank, trumpSuit) !== ledSuit)
      .sort((a, b) => {
        const pA = cardPower(a, levelRank, trumpSuit);
        const pB = cardPower(b, levelRank, trumpSuit);
        return preferHigh ? pB - pA : pA - pB;
      });
    while (chosen.length < N && others.length > 0) {
      chosen.push(others.shift());
    }
    return chosen;
  }

  const leadComponents = decomposeSuitCards(leadCards, levelRank, trumpSuit);
  const { requiredTractors, requiredPairs } = getFollowRequirements(
    handSuitCards,
    leadComponents,
    levelRank,
    trumpSuit
  );

  const chosen = [];
  const usedIds = new Set();

  // 1. Satisfy required tractors
  const { pairs } = extractPairsAndSingles(handSuitCards, levelRank, trumpSuit);
  const byTRank = new Map();
  for (const p of pairs) {
    if (!byTRank.has(p.tRank)) byTRank.set(p.tRank, []);
    byTRank.get(p.tRank).push(p);
  }

  const pickTractors = (idx, acc) => {
    if (idx === requiredTractors.length) return acc;
    const len = requiredTractors[idx];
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
        for (let d = 0; d < len; d++) {
          taken.push(byTRank.get(startR + d).shift());
        }
        const res = pickTractors(idx + 1, [...acc, ...taken]);
        if (res) return res;
        for (let d = 0; d < len; d++) {
          byTRank.get(startR + d).unshift(taken[d]);
        }
      }
    }
    return null;
  };

  const tractorPairs = pickTractors(0, []) || [];
  for (const p of tractorPairs) {
    for (const c of p.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
  }

  // 2. Satisfy remaining required pairs
  let pairsSoFar = tractorPairs.length;
  const remPairs = [];
  for (const arr of byTRank.values()) {
    for (const p of arr) remPairs.push(p);
  }
  remPairs.sort((a, b) => (preferHigh ? b.power - a.power : a.power - b.power));
  for (const p of remPairs) {
    if (pairsSoFar >= requiredPairs) break;
    for (const c of p.cards) {
      chosen.push(c);
      usedIds.add(c.id);
    }
    pairsSoFar++;
  }

  // 3. Fill remaining cards from unused handSuitCards
  const remSuit = handSuitCards
    .filter((c) => !usedIds.has(c.id))
    .sort((a, b) => {
      const pA = cardPower(a, levelRank, trumpSuit);
      const pB = cardPower(b, levelRank, trumpSuit);
      return preferHigh ? pB - pA : pA - pB;
    });
  for (const c of remSuit) {
    if (chosen.length >= N) break;
    chosen.push(c);
    usedIds.add(c.id);
  }

  return chosen;
}
