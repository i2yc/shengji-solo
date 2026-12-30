// Pure card model and trump ordering for two-deck Sheng Ji (升级 / 拖拉机).

export const REGULAR_SUITS = ["S", "H", "C", "D"];
export const REGULAR_RANKS = ["2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K", "A"];
export const LEVELS = REGULAR_RANKS; // Index 0 ("2") .. 12 ("A")

export const SUIT_SYMBOL = {
  S: "♠",
  H: "♥",
  C: "♣",
  D: "♦",
  JOKER: "★",
  NT: "无主",
};

export const SUIT_NAME = {
  S: { zh: "黑桃", en: "Spades" },
  H: { zh: "红桃", en: "Hearts" },
  C: { zh: "梅花", en: "Clubs" },
  D: { zh: "方片", en: "Diamonds" },
  NT: { zh: "无主", en: "No-Trump" },
  TRUMP: { zh: "主牌", en: "Trump" },
};

export const SUIT_COLOR = {
  S: "black",
  C: "black",
  H: "red",
  D: "red",
  JOKER: "joker",
};

export function makeCard(suit, rank, copy = 0) {
  return { id: `${suit}-${rank}-${copy}`, suit, rank, copy };
}

export function parseCard(code) {
  const t = code.trim().toUpperCase();
  if (t.startsWith("BJ") || t.startsWith("XJ")) {
    const rank = t.startsWith("BJ") ? "BJ" : "SJ";
    const copy = t.length > 2 ? Number(t[2]) : 0;
    return makeCard("JOKER", rank, copy);
  }
  const suit = t[0];
  const rest = t.slice(1);
  const last = rest.slice(-1);
  const init = rest.slice(0, -1);
  if ((last === "0" || last === "1") && REGULAR_RANKS.includes(init)) {
    return makeCard(suit, init, Number(last));
  }
  if (REGULAR_RANKS.includes(rest)) {
    return makeCard(suit, rest, 0);
  }
  throw new Error(`Invalid card code: ${code}`);
}

export function parseCards(codes) {
  return codes.map(parseCard);
}

/** Creates the exact 108-card double deck. */
export function createDoubleDeck() {
  const deck = [];
  for (const copy of [0, 1]) {
    for (const suit of REGULAR_SUITS) {
      for (const rank of REGULAR_RANKS) {
        deck.push(makeCard(suit, rank, copy));
      }
    }
    deck.push(makeCard("JOKER", "SJ", copy));
    deck.push(makeCard("JOKER", "BJ", copy));
  }
  return deck;
}

/** Fisher-Yates shuffle (supports optional seeded rng () => [0,1)). */
export function shuffleDeck(deck, rng = Math.random) {
  const arr = [...deck];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

/** Point value: 5 -> 5, 10 -> 10, K -> 10, all others -> 0. */
export function cardPoints(card) {
  if (card.rank === "5") return 5;
  if (card.rank === "10" || card.rank === "K") return 10;
  return 0;
}

export function totalPoints(cards) {
  let sum = 0;
  for (const c of cards) sum += cardPoints(c);
  return sum;
}

export function isTrump(card, levelRank, trumpSuit) {
  if (card.suit === "JOKER") return true;
  if (card.rank === levelRank) return true;
  if (trumpSuit && trumpSuit !== "NT" && card.suit === trumpSuit) return true;
  return false;
}

export function effectiveSuit(card, levelRank, trumpSuit) {
  return isTrump(card, levelRank, trumpSuit) ? "TRUMP" : card.suit;
}

export function getNonLevelRanks(levelRank) {
  return REGULAR_RANKS.filter((r) => r !== levelRank);
}

/**
 * Strict numeric power within a card's effective suit:
 *  - Side-suit non-level: 0..11
 *  - Trump-suit non-level: 20..31
 *  - Off-suit level card: 70
 *  - Trump-suit level card: 80
 *  - Small Joker: 90
 *  - Big Joker: 100
 */
export function cardPower(card, levelRank, trumpSuit) {
  if (card.rank === "BJ") return 100;
  if (card.rank === "SJ") return 90;
  if (card.rank === levelRank) {
    if (trumpSuit && trumpSuit !== "NT" && card.suit === trumpSuit) return 80;
    return 70;
  }
  const nonLevel = getNonLevelRanks(levelRank);
  const idx = nonLevel.indexOf(card.rank);
  if (isTrump(card, levelRank, trumpSuit)) return 20 + idx;
  return idx;
}

/**
 * Consecutive tractor rank within an effective suit.
 * Two pairs of the same effective suit are adjacent iff |tractorRank(a) - tractorRank(b)| === 1.
 *  - Side suit: 0..11 (non-level ranks; ranks flanking levelRank are adjacent)
 *  - Suited Trump: 0..11 (non-level trump), 12 (off-suit level), 13 (trump-suit level), 14 (SJ), 15 (BJ)
 *  - No-Trump (NT): 12 (off-suit level), 13 (SJ), 14 (BJ)
 * Note: Two different off-suit level pairs share rank 12, so they are NOT adjacent to each other.
 */
export function tractorRank(card, levelRank, trumpSuit) {
  if (card.suit === "JOKER") {
    if (trumpSuit === "NT") return card.rank === "SJ" ? 13 : 14;
    return card.rank === "SJ" ? 14 : 15;
  }
  if (card.rank === levelRank) {
    if (trumpSuit && trumpSuit !== "NT" && card.suit === trumpSuit) return 13;
    return 12;
  }
  return getNonLevelRanks(levelRank).indexOf(card.rank);
}

export function isSameCardIdentity(a, b) {
  return a.suit === b.suit && a.rank === b.rank;
}

const SUIT_ORDER_DEFAULT = { JOKER: 0, S: 1, H: 2, C: 3, D: 4 };

/**
 * Sort hand for display: Trumps grouped on the left (highest to lowest),
 * then side suits alternating black/red for visual clarity, each high to low.
 */
export function sortHand(cards, levelRank, trumpSuit) {
  // Choose side-suit order so colors alternate nicely (black, red, black, red)
  const suitOrder =
    trumpSuit === "S"
      ? { JOKER: 0, S: 1, H: 2, C: 3, D: 4 }
      : trumpSuit === "H"
      ? { JOKER: 0, H: 1, S: 2, D: 3, C: 4 }
      : trumpSuit === "C"
      ? { JOKER: 0, C: 1, H: 2, S: 3, D: 4 }
      : trumpSuit === "D"
      ? { JOKER: 0, D: 1, S: 2, H: 3, C: 4 }
      : SUIT_ORDER_DEFAULT;

  return [...cards].sort((a, b) => {
    const aT = isTrump(a, levelRank, trumpSuit);
    const bT = isTrump(b, levelRank, trumpSuit);
    if (aT !== bT) return aT ? -1 : 1;
    if (!aT && a.suit !== b.suit) {
      return suitOrder[a.suit] - suitOrder[b.suit];
    }
    const pDiff = cardPower(b, levelRank, trumpSuit) - cardPower(a, levelRank, trumpSuit);
    if (pDiff !== 0) return pDiff;
    if (a.suit !== b.suit) return suitOrder[a.suit] - suitOrder[b.suit];
    return a.copy - b.copy;
  });
}

export function formatCardShort(card, lang = "zh") {
  if (card.rank === "BJ") return lang === "zh" ? "大王" : "BJ";
  if (card.rank === "SJ") return lang === "zh" ? "小王" : "SJ";
  return `${SUIT_SYMBOL[card.suit]}${card.rank}`;
}

export function formatCardsInline(cards, lang = "zh") {
  return cards.map((c) => formatCardShort(c, lang)).join(" ");
}
