import test from "node:test";
import assert from "node:assert/strict";
import { createMatchState, startNewHand, executePlay } from "../src/engine/rules.js";
import { parseCards } from "../src/engine/cards.js";
import { decomposeSuitCards } from "../src/engine/patterns.js";
import { choosePlay } from "../src/ai/bot.js";

test("throw setting defaults to allowed and disabled mode rejects human and bot throws", () => {
  assert.equal(createMatchState().settings.allowThrows, true);
  for (const seat of [0, 1, 2, 3]) {
    for (const allowThrows of [true, false]) {
      const next = startNewHand(createMatchState({ allowThrows }));
      const h = next.hand;
      next.phase = "playing";
      h.levelRank = "2";
      h.trumpSuit = "H";
      h.dealer = seat;
      h.currentTurn = seat;
      h.currentTrick = [];
      const thrown = parseCards(["SA0", "SK0"]);
      h.hands = [[], [], [], []];
      h.hands[seat] = [...thrown, ...parseCards(["D30"])];

      if (!allowThrows) {
        const bot = choosePlay(next, seat, "hard");
        assert.equal(decomposeSuitCards(bot, h.levelRank, h.trumpSuit).length, 1);
      }
      const before = JSON.stringify(next);
      const result = executePlay(next, seat, thrown);
      if (allowThrows) {
        assert.equal(result.ok, true);
        assert.equal(result.playEntry.cards.length, 2);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.reasonKey, "err_throws_disabled");
        assert.equal(JSON.stringify(next), before);

        // Pairs and tractors remain legal when throws are disabled.
        h.hands[seat] = parseCards(["S30", "S31", "S40", "S41"]);
        assert.equal(executePlay(next, seat, [...h.hands[seat]]).ok, true);
        h.currentTrick = [];
        h.currentTurn = seat;
        h.hands[seat] = parseCards(["D50", "D51"]);
        assert.equal(executePlay(next, seat, [...h.hands[seat]]).ok, true);
      }
    }
  }
});
