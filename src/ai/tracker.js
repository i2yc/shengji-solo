// Card memory and void inference derived directly from hand state
// (works seamlessly after save/resume).

import {
  cardPower,
  createDoubleDeck,
  effectiveSuit,
  tractorRank,
} from "../engine/cards.js";
import { extractPairsAndSingles } from "../engine/patterns.js";

const FULL_DECK = createDoubleDeck();

export function buildTracker(handState, mySeat) {
  const { levelRank, trumpSuit, playedTricks, currentTrick, hands } = handState;
  const myHand = hands[mySeat] || [];

  const playedIds = new Set();
  const voids = [new Set(), new Set(), new Set(), new Set()];

  function recordTrick(plays) {
    if (!plays || plays.length === 0) return;
    const ledSuit = effectiveSuit(plays[0].cards[0], levelRank, trumpSuit);
    for (let i = 0; i < plays.length; i++) {
      const p = plays[i];
      for (const c of p.cards) playedIds.add(c.id);
      if (i > 0) {
        const hasOffSuit = p.cards.some(
          (c) => effectiveSuit(c, levelRank, trumpSuit) !== ledSuit
        );
        if (hasOffSuit) {
          voids[p.seat].add(ledSuit);
        }
      }
    }
  }

  for (const t of playedTricks) recordTrick(t.plays);
  if (currentTrick && currentTrick.length > 0) recordTrick(currentTrick);

  const myIds = new Set(myHand.map((c) => c.id));
  const unseenBySuit = { TRUMP: [], S: [], H: [], C: [], D: [] };
  for (const c of FULL_DECK) {
    if (playedIds.has(c.id) || myIds.has(c.id)) continue;
    const es = effectiveSuit(c, levelRank, trumpSuit);
    unseenBySuit[es].push(c);
  }

  function isVoid(seat, suit) {
    return voids[seat].has(suit);
  }

  function unseenInSuit(suit) {
    return unseenBySuit[suit] || [];
  }

  function hasHigherUnseenSingle(suit, power) {
    return unseenInSuit(suit).some((c) => cardPower(c, levelRank, trumpSuit) > power);
  }

  function hasHigherUnseenPair(suit, power) {
    const { pairs } = extractPairsAndSingles(unseenInSuit(suit), levelRank, trumpSuit);
    return pairs.some((p) => p.power > power);
  }

  function hasHigherUnseenTractor(suit, length, topPower) {
    const { pairs } = extractPairsAndSingles(unseenInSuit(suit), levelRank, trumpSuit);
    const rankPower = new Map();
    for (const p of pairs) {
      if (!rankPower.has(p.tRank) || p.power > rankPower.get(p.tRank)) {
        rankPower.set(p.tRank, p.power);
      }
    }
    for (const [topR, topP] of rankPower.entries()) {
      if (topP <= topPower) continue;
      let ok = true;
      for (let d = 0; d < length; d++) {
        if (!rankPower.has(topR - d)) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
    return false;
  }

  /**
   * Check whether a component is guaranteed unbeatable in its suit among all unseen cards.
   */
  function isComponentTopInSuit(comp, suit) {
    if (comp.type === "single") return !hasHigherUnseenSingle(suit, comp.topPower);
    if (comp.type === "pair") return !hasHigherUnseenPair(suit, comp.topPower);
    if (comp.type === "tractor") return !hasHigherUnseenTractor(suit, comp.length, comp.topPower);
    return false;
  }

  return {
    playedIds,
    voids,
    isVoid,
    unseenInSuit,
    hasHigherUnseenSingle,
    hasHigherUnseenPair,
    hasHigherUnseenTractor,
    isComponentTopInSuit,
  };
}
