// Determinized Monte Carlo (PIMC) search engine for Hard bot in Sheng Ji (升级).
// Supports 4-player (2-deck) and 6-player (3-deck), throws on/off, 6P triples,
// synchronous execution, browser async chunking, and Cloudflare Worker alarm time-slicing.

import {
  REGULAR_SUITS,
  cardPoints,
  cardPower,
  effectiveSuit,
  isTrump,
} from "../engine/cards.js";
import {
  buildLegalFollow,
  decomposeSuitCards,
  evaluateTrickWinner,
  extractPairsAndSingles,
  resolveThrow,
  validateFollowSelection,
  validateLeadSelection,
} from "../engine/patterns.js";
import { computeHandOutcome } from "../engine/rules.js";
import { buildTracker } from "./tracker.js";

const SUIT_BIT = { TRUMP: 1, S: 2, H: 4, C: 8, D: 16 };
const ALL_SUITS = ["TRUMP", "S", "H", "C", "D"];

function nowMs() {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function makeSampleRng(rng) {
  let a = ((rng() * 0x100000000) >>> 0) ^ 0x9e3779b9;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleInPlace(arr, rng) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
}

function dedupeMoves(moves) {
  const seen = new Set();
  const out = [];
  for (const m of moves) {
    if (!m || m.length === 0) continue;
    const key = m.map((c) => c.id).sort((a, b) => a - b).join(",");
    if (!seen.has(key)) {
      seen.add(key);
      out.push(m);
    }
  }
  return out;
}

/**
 * Sample one consistent hidden-card determinization respecting:
 *  - played cards (including current trick)
 *  - mySeat's own hand
 *  - dealer's known buried kitty (when mySeat === dealer; otherwise unknown kitty slot)
 *  - known voids per seat from tracker
 */
export function sampleDeterminization(matchState, mySeat, tracker, rng = Math.random, overrideMyHand = null, overrideKitty = null) {
  const h = matchState.hand;
  const numPlayers = h.hands.length;
  const { levelRank, trumpSuit, dealer } = h;
  const hands = h.hands;
  const myHand = overrideMyHand || hands[mySeat];
  const myKitty = overrideKitty !== null ? overrideKitty : h.kitty;
  const targetSizes = hands.map((arr, idx) => (idx === mySeat ? myHand.length : arr.length));

  const amDealer = mySeat === dealer;
  const kittySize = myKitty.length;

  const knownIds = new Set(tracker.playedIds);
  for (const c of myHand) knownIds.add(c.id);
  if (amDealer) {
    for (const c of myKitty) knownIds.add(c.id);
  }

  const unseen = [];
  for (const suit of ALL_SUITS) {
    if (suit === trumpSuit) continue;
    for (const c of tracker.unseenInSuit(suit)) {
      if (!knownIds.has(c.id)) unseen.push(c);
    }
  }

  const otherSeats = [];
  for (let s = 0; s < numPlayers; s++) {
    if (s !== mySeat) otherSeats.push(s);
  }

  const slots = otherSeats.map((s) => ({
    seat: s,
    need: targetSizes[s],
    voids: new Set(ALL_SUITS.filter((su) => tracker.isVoid(s, su))),
  }));
  if (!amDealer && kittySize > 0) {
    slots.push({ seat: -1, need: kittySize, voids: new Set() });
  }

  const cardSuit = new Map();
  for (const c of unseen) cardSuit.set(c.id, effectiveSuit(c, levelRank, trumpSuit));

  const dealt = Array.from({ length: numPlayers }, () => []);
  dealt[mySeat] = myHand.slice();
  let kitty = amDealer ? myKitty.slice() : [];

  for (let attempt = 0; attempt < 6; attempt++) {
    const remaining = slots.map((sl) => ({ ...sl, cards: [] }));
    const pool = unseen.slice();
    shuffleInPlace(pool, rng);

    const eligibleCount = (c) => {
      const es = cardSuit.get(c.id);
      let n = 0;
      for (const sl of remaining) if (!sl.voids.has(es)) n++;
      return n;
    };
    pool.sort((a, b) => eligibleCount(a) - eligibleCount(b));

    let ok = true;
    for (const c of pool) {
      const es = cardSuit.get(c.id);
      let totalCap = 0;
      for (const sl of remaining) {
        if (sl.cards.length < sl.need && !sl.voids.has(es)) {
          totalCap += sl.need - sl.cards.length;
        }
      }
      if (totalCap === 0) {
        ok = false;
        break;
      }
      let r = rng() * totalCap;
      for (const sl of remaining) {
        if (sl.cards.length < sl.need && !sl.voids.has(es)) {
          r -= sl.need - sl.cards.length;
          if (r <= 0) {
            sl.cards.push(c);
            break;
          }
        }
      }
    }

    if (ok) {
      for (const sl of remaining) {
        if (sl.seat === -1) kitty = sl.cards;
        else dealt[sl.seat] = sl.cards;
      }
      return { hands: dealt, kitty };
    }
  }

  // Fallback uniform deal if void constraints dead-ended
  const pool = unseen.slice();
  shuffleInPlace(pool, rng);
  let idx = 0;
  for (const s of otherSeats) {
    dealt[s] = pool.slice(idx, idx + targetSizes[s]);
    idx += targetSizes[s];
  }
  if (!amDealer) kitty = pool.slice(idx, idx + kittySize);
  return { hands: dealt, kitty };
}

function makeFastCtx(levelRank, trumpSuit) {
  const esCache = new Map();
  const powCache = new Map();
  const ptsCache = new Map();
  const trCache = new Map();
  const getES = (c) => {
    let v = esCache.get(c.id);
    if (v === undefined) {
      v = effectiveSuit(c, levelRank, trumpSuit);
      esCache.set(c.id, v);
    }
    return v;
  };
  const getPow = (c) => {
    let v = powCache.get(c.id);
    if (v === undefined) {
      v = cardPower(c, levelRank, trumpSuit);
      powCache.set(c.id, v);
    }
    return v;
  };
  const getPts = (c) => {
    let v = ptsCache.get(c.id);
    if (v === undefined) {
      v = cardPoints(c);
      ptsCache.set(c.id, v);
    }
    return v;
  };
  const getTr = (c) => {
    let v = trCache.get(c.id);
    if (v === undefined) {
      v = isTrump(c, levelRank, trumpSuit);
      trCache.set(c.id, v);
    }
    return v;
  };
  return { levelRank, trumpSuit, getES, getPow, getPts, getTr };
}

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

  // For 6P triple leads, skip pair-only cover builder and rely on legal follow / heuristic
  if (leadComps.some((c) => c.type === "triple" || c.type === "triple_tractor")) {
    return null;
  }

  const { pairs } = extractPairsAndSingles(trumpCards, levelRank, trumpSuit);
  const byTRank = new Map();
  for (const p of pairs) {
    if (!byTRank.has(p.tRank)) byTRank.set(p.tRank, []);
    byTRank.get(p.tRank).push(p);
  }

  const chosen = [];
  const usedIds = new Set();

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

  const rem = trumpCards
    .filter((c) => !usedIds.has(c.id))
    .sort((a, b) => cardPoints(a) - cardPoints(b) || cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit));
  for (const c of rem) {
    if (chosen.length >= N) break;
    chosen.push(c);
  }
  return chosen.length === N ? chosen : null;
}

function fastChooseLead(hand, seat, dealer, numPlayers, voidMasks, ctx) {
  const { levelRank, trumpSuit, getES, getPts } = ctx;
  const bySuit = { TRUMP: [], S: [], H: [], C: [], D: [] };
  for (let i = 0; i < hand.length; i++) bySuit[getES(hand[i])].push(hand[i]);

  const myTeam = seat % 2;
  const amDealerTeam = myTeam === dealer % 2;
  let best = null;
  let bestScore = -1e9;

  for (const s of ALL_SUITS) {
    const arr = bySuit[s];
    if (arr.length === 0) continue;
    const isT = s === "TRUMP";
    const sBit = SUIT_BIT[s];

    let oppVoid = false;
    let partnerVoid = false;
    if (!isT) {
      for (let p = 0; p < numPlayers; p++) {
        if (p === seat) continue;
        if (voidMasks[p] & sBit) {
          if (p % 2 === myTeam) partnerVoid = true;
          else oppVoid = true;
        }
      }
    }

    const comps = decomposeSuitCards(arr, levelRank, trumpSuit);
    for (let i = 0; i < comps.length; i++) {
      const comp = comps[i];
      let sc = 0;
      if (comp.type === "tractor") sc += 92 + comp.length * 10 + comp.topPower * 0.5;
      else if (comp.type === "pair") sc += 62 + comp.topPower * 0.8;
      else if (comp.type === "triple" || comp.type === "triple_tractor") sc += 100 + comp.topPower * 0.5;
      else sc += 20 + comp.topPower * 1.1;

      if (isT) {
        if (arr.length >= 8) sc += amDealerTeam ? 30 : 12;
        else if (hand.length > 4) sc -= 24;
      } else {
        if (comp.topPower >= 11) sc += 36;
        if (arr.length <= 3) sc += 10;
        if (oppVoid) sc -= 45;
        if (partnerVoid && !oppVoid) sc += 32;
      }
      let pts = 0;
      for (const c of comp.cards) pts += getPts(c);
      if (pts > 0 && comp.topPower < 11 && !isT && !partnerVoid) sc -= pts * 2.0;

      if (sc > bestScore) {
        bestScore = sc;
        best = comp.cards;
      }
    }
  }
  return best || [hand[0]];
}

function fastChooseFollow(hand, currentTrick, seat, numPlayers, voidMasks, ctx) {
  const { levelRank, trumpSuit, getES, getPow, getPts, getTr } = ctx;
  const leadCards = currentTrick[0].cards;
  const N = leadCards.length;
  const leadSuit = getES(leadCards[0]);
  const myTeam = seat % 2;
  const isLast = currentTrick.length === numPlayers - 1;

  if (N === 1) {
    const inSuit = [];
    for (let i = 0; i < hand.length; i++) {
      if (getES(hand[i]) === leadSuit) inSuit.push(hand[i]);
    }
    const pool = inSuit.length > 0 ? inSuit : hand;

    let winSeat = currentTrick[0].seat;
    let winCard = currentTrick[0].cards[0];
    let winPow = getPow(winCard);
    let winIsTr = getTr(winCard);
    let trickPts = getPts(winCard);

    for (let i = 1; i < currentTrick.length; i++) {
      const p = currentTrick[i];
      const c = p.cards[0];
      trickPts += getPts(c);
      const cTr = getTr(c);
      const cSuit = getES(c);
      const cPow = getPow(c);
      if (winIsTr) {
        if (cTr && cPow > winPow) {
          winSeat = p.seat;
          winPow = cPow;
          winIsTr = true;
        }
      } else {
        if (cTr) {
          winSeat = p.seat;
          winPow = cPow;
          winIsTr = true;
        } else if (cSuit === leadSuit && cPow > winPow) {
          winSeat = p.seat;
          winPow = cPow;
        }
      }
    }

    const partnerWinning = winSeat % 2 === myTeam;
    let oppBehindVoid = false;
    if (!isLast && !winIsTr) {
      const sBit = SUIT_BIT[leadSuit];
      for (let k = currentTrick.length + 1; k < numPlayers; k++) {
        const s = (currentTrick[0].seat + k) % numPlayers;
        if (s % 2 !== myTeam && (voidMasks[s] & sBit)) oppBehindVoid = true;
      }
    }
    const partnerSecure = partnerWinning && (isLast || (!oppBehindVoid && (winPow >= 11 || winPow >= 70)));

    if (partnerSecure) {
      let best = pool[0], bestSc = -1e9;
      for (let i = 0; i < pool.length; i++) {
        const c = pool[i];
        const sc = getPts(c) * 10 - (getTr(c) ? 45 : 0) - getPow(c) * 0.4;
        if (sc > bestSc) {
          bestSc = sc;
          best = c;
        }
      }
      return [best];
    }

    let lowestWin = null, lowestWinPow = 1e9;
    let bestNonJokerWin = null, bestNonJokerPow = -1;
    let highestWin = null, highestWinPow = -1;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      const cTr = getTr(c);
      const cSuit = getES(c);
      const cPow = getPow(c);
      const beats = winIsTr ? cTr && cPow > winPow : cTr || (cSuit === leadSuit && cPow > winPow);
      if (beats) {
        const effPow = cTr ? 100 + cPow : cPow;
        if (effPow < lowestWinPow) {
          lowestWinPow = effPow;
          lowestWin = c;
        }
        if (effPow > highestWinPow) {
          highestWinPow = effPow;
          highestWin = c;
        }
        if (cPow < 90 && effPow > bestNonJokerPow) {
          bestNonJokerPow = effPow;
          bestNonJokerWin = c;
        }
      }
    }

    if (lowestWin && (!partnerWinning || (!isLast && trickPts >= 10))) {
      if (isLast) return [lowestWin];
      if (trickPts >= 15) return [bestNonJokerWin || highestWin];
      if (trickPts >= 10 && !getTr(lowestWin)) return [bestNonJokerWin || lowestWin];
      return [lowestWin];
    }

    let best = pool[0], bestSc = 1e9;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      const sc = getPts(c) * 15 + (getTr(c) ? 65 : 0) + getPow(c);
      if (sc < bestSc) {
        bestSc = sc;
        best = c;
      }
    }
    return [best];
  }

  const curEval = evaluateTrickWinner(currentTrick, levelRank, trumpSuit);
  const partnerWinning = curEval.winnerSeat % 2 === myTeam;
  if (partnerWinning && isLast) {
    return buildLegalFollow(hand, leadCards, levelRank, trumpSuit, false);
  }
  const inSuitCount = hand.filter((c) => getES(c) === leadSuit).length;
  if (inSuitCount === 0 && leadSuit !== "TRUMP") {
    const trumps = hand.filter((c) => getTr(c));
    if (trumps.length >= N) {
      const leadComps = decomposeSuitCards(leadCards, levelRank, trumpSuit);
      const cover = buildTrumpCover(trumps, leadComps, levelRank, trumpSuit, false);
      if (cover) {
        const simEval = evaluateTrickWinner([...currentTrick, { seat, cards: cover }], levelRank, trumpSuit);
        if (simEval.winnerSeat === seat) return cover;
      }
    }
  }
  const high = buildLegalFollow(hand, leadCards, levelRank, trumpSuit, true);
  const simEval = evaluateTrickWinner([...currentTrick, { seat, cards: high }], levelRank, trumpSuit);
  if (simEval.winnerSeat === seat) return high;
  return buildLegalFollow(hand, leadCards, levelRank, trumpSuit, false);
}

function evalRemainingHands(hands, myTeam, kittyPts, ctx) {
  const { getTr, getPow, getES } = ctx;
  let score = 0;
  let myTeamTrumps = 0;
  let oppTeamTrumps = 0;
  for (let s = 0; s < hands.length; s++) {
    const isMy = s % 2 === myTeam;
    const sign = isMy ? 1 : -1;
    const h = hands[s];
    let val = 0;
    let trumpCount = 0;
    let suitMask = 0;
    const rankCounts = new Map();
    for (let i = 0; i < h.length; i++) {
      const c = h[i];
      const p = getPow(c);
      const es = getES(c);
      if (getTr(c)) {
        trumpCount++;
        val += p >= 100 ? 11.0 : p >= 90 ? 8.5 : p >= 80 ? 6.5 : p >= 70 ? 4.8 : 2.0;
      } else {
        if (es === "S") suitMask |= 1;
        else if (es === "H") suitMask |= 2;
        else if (es === "C") suitMask |= 4;
        else if (es === "D") suitMask |= 8;
        if (p === 11) val += 2.6;
        else if (p === 10) val += 1.0;
      }
      const key = es + ":" + p;
      const cnt = (rankCounts.get(key) || 0) + 1;
      rankCounts.set(key, cnt);
      if (cnt === 2) val += 1.8;
      else if (cnt === 3) val += 4.0;
    }
    if (isMy) myTeamTrumps += trumpCount;
    else oppTeamTrumps += trumpCount;
    const sideSuitsPresent =
      (suitMask & 1 ? 1 : 0) +
      (suitMask & 2 ? 1 : 0) +
      (suitMask & 4 ? 1 : 0) +
      (suitMask & 8 ? 1 : 0);
    const maxSide = ctx.trumpSuit === "NT" ? 4 : 3;
    const voids = Math.max(0, maxSide - sideSuitsPresent);
    if (voids > 0 && trumpCount > 0) {
      val += voids * Math.min(trumpCount, 4) * 0.75;
    }
    score += sign * val;
  }
  if (kittyPts > 0) {
    score += (myTeamTrumps - oppTeamTrumps) * Math.min(kittyPts, 40) * 0.04;
  }
  return score;
}

function simulateRollout(matchState, det, mySeat, firstMove, initVoidMasks, ctx, maxTricks = 99) {
  const origH = matchState.hand;
  const numPlayers = origH.hands.length;
  const { levelRank, trumpSuit, dealer } = origH;
  const allowThrows = !matchState.settings || matchState.settings.allowThrows !== false;
  const numDecks = matchState.numDecks || (numPlayers === 6 ? 3 : 2);
  const bankThreshold = numDecks === 3 ? 120 : 80;

  const hands = det.hands.map((arr) => arr.slice());
  const voidMasks = initVoidMasks.slice();
  let currentTrick = origH.currentTrick.map((p) => ({ seat: p.seat, cards: p.cards }));
  let currentTurn = origH.currentTurn;
  let defenderPoints = origH.defenderPoints;
  let lastTrick = null;
  let tricksDone = 0;

  const removeCards = (seat, cards) => {
    const h = hands[seat];
    if (cards.length === 1) {
      const id = cards[0].id;
      const idx = h.findIndex((c) => c.id === id);
      if (idx >= 0) h.splice(idx, 1);
      return;
    }
    const ids = new Set(cards.map((c) => c.id));
    hands[seat] = h.filter((c) => !ids.has(c.id));
  };

  let isFirst = firstMove !== null;
  while (hands[currentTurn].length > 0 && tricksDone < maxTricks) {
    let cards;
    if (isFirst) {
      cards = firstMove;
      isFirst = false;
    } else if (currentTrick.length === 0) {
      cards = fastChooseLead(hands[currentTurn], currentTurn, dealer, numPlayers, voidMasks, ctx);
    } else {
      cards = fastChooseFollow(hands[currentTurn], currentTrick, currentTurn, numPlayers, voidMasks, ctx);
    }

    if (currentTrick.length === 0 && cards.length > 1 && allowThrows) {
      const leadInfo = validateLeadSelection(cards, hands[currentTurn], levelRank, trumpSuit);
      if (leadInfo.isThrow) {
        const res = resolveThrow(cards, currentTurn, hands, levelRank, trumpSuit);
        if (res.failed) {
          cards = res.finalCards;
          if (currentTurn % 2 === dealer % 2) defenderPoints += 10;
        }
      }
    }

    if (currentTrick.length > 0) {
      const ledSuit = ctx.getES(currentTrick[0].cards[0]);
      for (let i = 0; i < cards.length; i++) {
        if (ctx.getES(cards[i]) !== ledSuit) {
          voidMasks[currentTurn] |= SUIT_BIT[ledSuit];
          break;
        }
      }
    }

    removeCards(currentTurn, cards);
    currentTrick.push({ seat: currentTurn, cards });

    if (currentTrick.length < numPlayers) {
      currentTurn = (currentTurn + 1) % numPlayers;
    } else {
      let winnerSeat;
      let pts = 0;
      if (currentTrick[0].cards.length === 1) {
        const leadSuit = ctx.getES(currentTrick[0].cards[0]);
        let winSeat = currentTrick[0].seat;
        let winCard = currentTrick[0].cards[0];
        let winPow = ctx.getPow(winCard);
        let winTr = ctx.getTr(winCard);
        pts = ctx.getPts(winCard);
        for (let i = 1; i < numPlayers; i++) {
          const p = currentTrick[i];
          const c = p.cards[0];
          pts += ctx.getPts(c);
          const cTr = ctx.getTr(c);
          const cPow = ctx.getPow(c);
          const cSuit = ctx.getES(c);
          if (winTr) {
            if (cTr && cPow > winPow) {
              winSeat = p.seat;
              winPow = cPow;
            }
          } else {
            if (cTr) {
              winSeat = p.seat;
              winPow = cPow;
              winTr = true;
            } else if (cSuit === leadSuit && cPow > winPow) {
              winSeat = p.seat;
              winPow = cPow;
            }
          }
        }
        winnerSeat = winSeat;
      } else {
        const ev = evaluateTrickWinner(currentTrick, levelRank, trumpSuit);
        winnerSeat = ev.winnerSeat;
        for (let i = 0; i < numPlayers; i++) {
          for (const c of currentTrick[i].cards) pts += ctx.getPts(c);
        }
      }

      if (winnerSeat % 2 !== dealer % 2) defenderPoints += pts;
      lastTrick = { plays: currentTrick, winnerSeat };
      currentTrick = [];
      currentTurn = winnerSeat;
      tricksDone++;
    }
  }

  const myTeam = mySeat % 2;
  const dealerTeam = dealer % 2;
  const amDealerTeam = myTeam === dealerTeam;

  if (hands[0].length === 0 && currentTrick.length === 0 && lastTrick) {
    const winPlay = lastTrick.plays.find((p) => p.seat === lastTrick.winnerSeat) || lastTrick.plays[0];
    const outcome = computeHandOutcome({
      teamLevels: matchState.teamLevels || [0, 0],
      dealer,
      defenderTrickPoints: defenderPoints,
      kitty: det.kitty,
      lastTrickWinnerSeat: lastTrick.winnerSeat,
      lastTrickWinningCards: winPlay.cards,
      levelRank,
      trumpSuit,
      numPlayers,
      numDecks,
    });
    const defPts = outcome.totalDefenderPoints;
    const ptDelta = amDealerTeam ? -defPts : defPts;
    const winSign = outcome.winningTeam === myTeam ? 1 : -1;
    const smoothWin = 35 * Math.tanh((defPts - bankThreshold) / 25) * (amDealerTeam ? -1 : 1);
    return ptDelta + smoothWin + winSign * outcome.levelsGained * 12;
  }

  const ptDelta = amDealerTeam ? -defenderPoints : defenderPoints;
  const leadBonus = currentTurn % 2 === myTeam ? 9 : -9;
  let kittyPts = 0;
  for (let i = 0; i < det.kitty.length; i++) kittyPts += ctx.getPts(det.kitty[i]);
  const handVal = evalRemainingHands(hands, myTeam, kittyPts, ctx);
  return ptDelta + leadBonus + handVal;
}

function getPlayCandidates(matchState, seat, tracker, basePick, maxCandidates = 5) {
  const h = matchState.hand;
  const hand = h.hands[seat];
  const numPlayers = h.hands.length;
  const { levelRank, trumpSuit, currentTrick } = h;
  const allowThrows = !matchState.settings || matchState.settings.allowThrows !== false;
  const myTeam = seat % 2;

  const raw = [];
  if (basePick && basePick.length > 0) raw.push(basePick);

  if (currentTrick.length === 0) {
    const bySuit = { TRUMP: [], S: [], H: [], C: [], D: [] };
    for (const c of hand) bySuit[effectiveSuit(c, levelRank, trumpSuit)].push(c);

    const scored = [];
    for (const s of ALL_SUITS) {
      const cards = bySuit[s];
      if (cards.length === 0) continue;
      const isT = s === "TRUMP";
      let partnerVoid = false, oppVoid = false;
      if (!isT) {
        for (let p = 0; p < numPlayers; p++) {
          if (p === seat) continue;
          if (tracker.isVoid(p, s)) {
            if (p % 2 === myTeam) partnerVoid = true;
            else oppVoid = true;
          }
        }
      }
      const comps = decomposeSuitCards(cards, levelRank, trumpSuit);
      if (allowThrows && cards.length >= 2 && (!oppVoid || isT)) {
        const topComps = comps.filter((c) => tracker.isComponentTopInSuit(c, s));
        if (topComps.length >= 2) {
          scored.push({ cards: topComps.slice(0, 3).flatMap((c) => c.cards), sc: 170 });
        }
      }
      let bestC = null, bestSc = -1e9;
      let lowSingle = null, lowPow = 1e9;
      for (const comp of comps) {
        const isTop = tracker.isComponentTopInSuit(comp, s);
        let sc =
          (comp.type === "tractor"
            ? 95
            : comp.type === "pair"
              ? 68
              : comp.type === "triple" || comp.type === "triple_tractor"
                ? 100
                : 30) +
          (isTop ? 55 : 0) +
          comp.topPower * 0.5;
        if (isT && cards.length < 7) sc -= 18;
        if (!isT && oppVoid) sc -= 40;
        if (!isT && partnerVoid && !oppVoid) sc += 35;
        if (sc > bestSc) {
          bestSc = sc;
          bestC = comp;
        }
        if (comp.type === "single" && cardPoints(comp.cards[0]) === 0 && comp.topPower < lowPow) {
          lowPow = comp.topPower;
          lowSingle = comp;
        }
      }
      if (bestC) scored.push({ cards: bestC.cards, sc: bestSc });
      if (lowSingle && (!bestC || lowSingle !== bestC)) {
        if (!isT && partnerVoid && !oppVoid) scored.push({ cards: lowSingle.cards, sc: 90 });
        else if (isT && cards.length >= 6) scored.push({ cards: lowSingle.cards, sc: 50 });
        else if (!isT && cards.length <= 2) scored.push({ cards: lowSingle.cards, sc: 44 });
      }
    }
    scored.sort((a, b) => b.sc - a.sc);
    for (const item of scored) raw.push(item.cards);
  } else {
    const leadCards = currentTrick[0].cards;
    const N = leadCards.length;
    const leadSuit = effectiveSuit(leadCards[0], levelRank, trumpSuit);
    const inSuit = hand.filter((c) => effectiveSuit(c, levelRank, trumpSuit) === leadSuit);
    const isLast = currentTrick.length === numPlayers - 1;
    const curEval = evaluateTrickWinner(currentTrick, levelRank, trumpSuit);
    const partnerWinning = curEval.winnerSeat % 2 === myTeam;

    if (N === 1) {
      const pool = inSuit.length > 0 ? inSuit : hand;
      const winning = [];
      const losing = [];
      for (const c of pool) {
        const ev = evaluateTrickWinner([...currentTrick, { seat, cards: [c] }], levelRank, trumpSuit);
        if (ev.winnerSeat === seat) winning.push(c);
        else losing.push(c);
      }
      winning.sort(
        (a, b) =>
          (isTrump(a, levelRank, trumpSuit) ? 100 : 0) +
          cardPower(a, levelRank, trumpSuit) -
          ((isTrump(b, levelRank, trumpSuit) ? 100 : 0) + cardPower(b, levelRank, trumpSuit))
      );

      const byFeed = [...losing].sort(
        (a, b) =>
          (isTrump(a, levelRank, trumpSuit) ? 1 : 0) - (isTrump(b, levelRank, trumpSuit) ? 1 : 0) ||
          cardPoints(b) - cardPoints(a) ||
          cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit)
      );
      const byDump = [...losing].sort(
        (a, b) =>
          (isTrump(a, levelRank, trumpSuit) ? 1 : 0) - (isTrump(b, levelRank, trumpSuit) ? 1 : 0) ||
          cardPoints(a) - cardPoints(b) ||
          cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit)
      );

      if (isLast) {
        if (partnerWinning) {
          if (byFeed.length > 0) raw.push([byFeed[0]]);
          if (byDump.length > 0) raw.push([byDump[0]]);
        } else {
          if (winning.length > 0) raw.push([winning[0]]);
          if (byDump.length > 0) raw.push([byDump[0]]);
        }
      } else {
        if (winning.length > 0) {
          raw.push([winning[0]]);
          const nonJoker = winning.filter((c) => cardPower(c, levelRank, trumpSuit) < 90);
          if (nonJoker.length > 0) raw.push([nonJoker[nonJoker.length - 1]]);
          if (winning.length > 1) raw.push([winning[winning.length - 1]]);
        }
        if (partnerWinning && byFeed.length > 0) raw.push([byFeed[0]]);
        if (byDump.length > 0) raw.push([byDump[0]]);
      }
    } else {
      raw.push(buildLegalFollow(hand, leadCards, levelRank, trumpSuit, false));
      raw.push(buildLegalFollow(hand, leadCards, levelRank, trumpSuit, true));
      if (inSuit.length === 0) {
        if (leadSuit !== "TRUMP") {
          const trumps = hand.filter((c) => isTrump(c, levelRank, trumpSuit));
          if (trumps.length >= N) {
            const leadComps = decomposeSuitCards(leadCards, levelRank, trumpSuit);
            const covLow = buildTrumpCover(trumps, leadComps, levelRank, trumpSuit, false);
            const covHigh = buildTrumpCover(trumps, leadComps, levelRank, trumpSuit, true);
            if (covLow) raw.push(covLow);
            if (covHigh) raw.push(covHigh);
          }
        }
        const byPtsDesc = [...hand].sort(
          (a, b) =>
            (isTrump(a, levelRank, trumpSuit) ? 1 : 0) - (isTrump(b, levelRank, trumpSuit) ? 1 : 0) ||
            cardPoints(b) - cardPoints(a)
        );
        const byPtsAsc = [...hand].sort(
          (a, b) =>
            (isTrump(a, levelRank, trumpSuit) ? 1 : 0) - (isTrump(b, levelRank, trumpSuit) ? 1 : 0) ||
            cardPoints(a) - cardPoints(b) ||
            cardPower(a, levelRank, trumpSuit) - cardPower(b, levelRank, trumpSuit)
        );
        if (partnerWinning) raw.push(byPtsDesc.slice(0, N));
        raw.push(byPtsAsc.slice(0, N));
      }
    }
  }

  // Filter strictly to legal moves (guarantees 100% legality in all rule modes)
  const legalMoves = [];
  for (const cand of dedupeMoves(raw)) {
    if (currentTrick.length === 0) {
      const v = validateLeadSelection(cand, hand, levelRank, trumpSuit);
      if (v.legal && (!v.isThrow || allowThrows)) legalMoves.push(cand);
    } else {
      const v = validateFollowSelection(cand, hand, currentTrick[0].cards, levelRank, trumpSuit);
      if (v.legal) legalMoves.push(cand);
    }
    if (legalMoves.length >= maxCandidates) break;
  }
  return legalMoves;
}

// ---------------------------------------------------------------------------
// Incremental / resumable PIMC search (works for sync, async chunking, and DO alarm slicing)
// ---------------------------------------------------------------------------

export function createPlaySearch(matchState, seat, basePick, rng = Math.random, opts = {}) {
  const h = matchState.hand;
  const hand = h ? h.hands[seat] : null;
  if (!h || h.currentTurn !== seat || !hand || hand.length === 0) {
    return { done: true, result: basePick || null };
  }

  // Forced play on last trick
  if (h.currentTrick.length > 0 && hand.length === h.currentTrick[0].cards.length) {
    return { done: true, result: hand.slice() };
  }

  const numPlayers = h.hands.length;
  const {
    maxSamples = numPlayers === 6 ? 20 : 22,
    maxCandidates = 5,
    horizon = 1,
    endgameCards = 6,
    basePrior = 2.0,
  } = opts;

  const tracker = buildTracker(h, seat);
  const cands = getPlayCandidates(matchState, seat, tracker, basePick, maxCandidates);
  if (cands.length <= 1) {
    return { done: true, result: cands[0] || basePick };
  }

  const effectiveHorizon = hand.length <= endgameCards ? 99 : horizon;
  const initVoidMasks = new Int32Array(numPlayers);
  for (let s = 0; s < numPlayers; s++) {
    let m = 0;
    for (const su of ALL_SUITS) {
      if (tracker.isVoid(s, su)) m |= SUIT_BIT[su];
    }
    initVoidMasks[s] = m;
  }

  return {
    kind: "play",
    done: false,
    matchState,
    seat,
    rng: makeSampleRng(rng),
    tracker,
    cands,
    ctx: makeFastCtx(h.levelRank, h.trumpSuit),
    initVoidMasks,
    effectiveHorizon,
    maxSamples,
    basePrior,
    totals: new Float64Array(cands.length),
    completedSamples: 0,
    result: cands[0],
  };
}

function generateBurialCandidates(matchState, seat, baseBurial) {
  const h = matchState.hand;
  const hand = h.hands[seat];
  const { levelRank, trumpSuit } = h;
  const kittySize = matchState.kittySize || (h.hands.length === 6 ? 6 : 8);

  const bySuit = { TRUMP: [], S: [], H: [], C: [], D: [] };
  for (const c of hand) bySuit[effectiveSuit(c, levelRank, trumpSuit)].push(c);
  const sideSuits = REGULAR_SUITS.filter((s) => s !== trumpSuit && bySuit[s].length > 0);

  const pairIds = new Set();
  for (const s of Object.keys(bySuit)) {
    const { pairs } = extractPairsAndSingles(bySuit[s], levelRank, trumpSuit);
    for (const p of pairs) for (const c of p.cards) pairIds.add(c.id);
  }

  const fillRest = (baseBuried, preferBuryPoints = false) => {
    const used = new Set(baseBuried.map((c) => c.id));
    const rem = hand.filter((c) => !used.has(c.id));
    rem.sort((a, b) => {
      const sc = (c) => {
        const tr = isTrump(c, levelRank, trumpSuit);
        let v = tr ? 250 + cardPower(c, levelRank, trumpSuit) : cardPower(c, levelRank, trumpSuit) * 2;
        v += cardPoints(c) * (preferBuryPoints ? -2.0 : 4.5);
        if (pairIds.has(c.id)) v += 28;
        if (!tr && c.rank === "A") v += 45;
        if (!tr && c.rank === "K") v += 15;
        return v;
      };
      return sc(a) - sc(b);
    });
    return [...baseBuried, ...rem.slice(0, kittySize - baseBuried.length)].slice(0, kittySize);
  };

  const cands = [];
  if (baseBurial && baseBurial.length === kittySize) cands.push(baseBurial);
  cands.push(fillRest([], false));

  const shortSuits = [...sideSuits]
    .filter((s) => bySuit[s].length <= kittySize)
    .sort((a, b) => bySuit[a].length - bySuit[b].length);
  for (const s of shortSuits.slice(0, 3)) {
    cands.push(fillRest(bySuit[s].slice(), false));
  }

  if (bySuit.TRUMP.length >= 9) {
    cands.push(fillRest([], true));
  }

  return dedupeMoves(cands).filter((c) => c.length === kittySize).slice(0, 5);
}

export function createBurialSearch(matchState, seat, baseBurial, rng = Math.random, opts = {}) {
  const h = matchState.hand;
  const hand = h ? h.hands[seat] : null;
  if (!h || !hand) return { done: true, result: baseBurial };

  const numPlayers = h.hands.length;
  const { maxSamples = numPlayers === 6 ? 10 : 12, basePrior = 1.5 } = opts;
  const cands = generateBurialCandidates(matchState, seat, baseBurial);
  if (cands.length <= 1) return { done: true, result: cands[0] || baseBurial };

  return {
    kind: "burial",
    done: false,
    matchState,
    seat,
    hand,
    rng: makeSampleRng(rng),
    tracker: buildTracker(h, seat),
    cands,
    ctx: makeFastCtx(h.levelRank, h.trumpSuit),
    initVoidMasks: new Int32Array(numPlayers),
    maxSamples,
    basePrior,
    totals: new Float64Array(cands.length),
    completedSamples: 0,
    result: cands[0],
  };
}

/**
 * Advance a search by up to stepBudgetMs (always completing full paired CRN determinizations).
 * Returns true if the search has finished its target samples.
 */
export function stepSearch(search, stepBudgetMs = 6) {
  if (!search || search.done) return true;
  const t0 = nowMs();

  while (search.completedSamples < search.maxSamples) {
    if (search.completedSamples > 0 && nowMs() - t0 >= stepBudgetMs) {
      break;
    }
    if (search.kind === "play") {
      const det = sampleDeterminization(search.matchState, search.seat, search.tracker, search.rng);
      const scores = new Float64Array(search.cands.length);
      for (let k = 0; k < search.cands.length; k++) {
        scores[k] = simulateRollout(
          search.matchState,
          det,
          search.seat,
          search.cands[k],
          search.initVoidMasks,
          search.ctx,
          search.effectiveHorizon
        );
      }
      for (let k = 0; k < search.cands.length; k++) search.totals[k] += scores[k];
      search.completedSamples++;
    } else if (search.kind === "burial") {
      const h = search.matchState.hand;
      const detBase = sampleDeterminization(search.matchState, search.seat, search.tracker, search.rng, search.hand, []);
      const scores = new Float64Array(search.cands.length);
      const fakeMatch = {
        ...search.matchState,
        hand: { ...h, currentTurn: search.seat, currentTrick: [], defenderPoints: 0 },
      };
      for (let k = 0; k < search.cands.length; k++) {
        const buried = search.cands[k];
        const buriedIds = new Set(buried.map((c) => c.id));
        const keptHand = search.hand.filter((c) => !buriedIds.has(c.id));
        const detK = {
          hands: detBase.hands.map((arr, idx) => (idx === search.seat ? keptHand : arr)),
          kitty: buried,
        };
        scores[k] = simulateRollout(fakeMatch, detK, search.seat, null, search.initVoidMasks, search.ctx, 99);
      }
      for (let k = 0; k < search.cands.length; k++) search.totals[k] += scores[k];
      search.completedSamples++;
    }
  }

  if (search.completedSamples >= search.maxSamples) {
    search.done = true;
  }
  return search.done;
}

export function finishSearch(search) {
  if (!search) return null;
  if (!search.cands || search.completedSamples === 0) return search.result;
  let bestIdx = 0;
  let bestVal = search.totals[0] / search.completedSamples + search.basePrior;
  for (let k = 1; k < search.cands.length; k++) {
    const v = search.totals[k] / search.completedSamples;
    if (v > bestVal) {
      bestVal = v;
      bestIdx = k;
    }
  }
  search.result = search.cands[bestIdx];
  search.done = true;
  return search.result;
}

export function choosePlayPIMC(matchState, seat, basePick, rng = Math.random, opts = {}) {
  const budgetMs = opts.budgetMs != null ? opts.budgetMs : 8;
  const search = createPlaySearch(matchState, seat, basePick, rng, opts);
  if (!search.done) stepSearch(search, budgetMs);
  return finishSearch(search);
}

export function chooseKittyBurialPIMC(matchState, seat, baseBurial, rng = Math.random, opts = {}) {
  const budgetMs = opts.budgetMs != null ? opts.budgetMs : 12;
  const search = createBurialSearch(matchState, seat, baseBurial, rng, opts);
  if (!search.done) stepSearch(search, budgetMs);
  return finishSearch(search);
}

/**
 * Browser-friendly async chunked PIMC play/burial (yields to event loop via setTimeout
 * every chunkMs so mobile UI stays responsive while keeping total time <= budgetMs).
 */
export async function runSearchAsync(search, { budgetMs = 25, chunkMs = 8 } = {}) {
  if (search.done) return finishSearch(search);
  const start = nowMs();
  while (!search.done && nowMs() - start < budgetMs) {
    const rem = Math.min(chunkMs, Math.max(1, budgetMs - (nowMs() - start)));
    stepSearch(search, rem);
    if (!search.done && nowMs() - start < budgetMs) {
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  return finishSearch(search);
}
