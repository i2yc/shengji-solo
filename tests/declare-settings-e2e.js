// Focused iPhone browser tests for declaration windows, throw settings, and sound.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createMatchState, startNewHand } from "../src/engine/rules.js";
import { decomposeSuitCards } from "../src/engine/patterns.js";

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_PATH || "/tmp/pp/node_modules/puppeteer-core");
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = process.argv[2] || "/workspace/shengji-solo-declare.png";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mime = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  const u = (req.url || "/").split("?")[0];
  const file = path.join(ROOT, u === "/" ? "index.html" : u);
  try {
    const data = fs.readFileSync(file);
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = process.env.BASE_URL || ("http://127.0.0.1:" + server.address().port + "/");
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"],
});
const errors = [];

function placeCard(st, id, index) {
  const deck = st.hand.dealDeck;
  const i = deck.findIndex((c) => c.id === id);
  if (i >= 0) {
    [deck[i], deck[index]] = [deck[index], deck[i]];
    return;
  }
  const k = st.hand.kitty.findIndex((c) => c.id === id);
  assert.ok(k >= 0, "Missing fixture card " + id);
  [st.hand.kitty[k], deck[index]] = [deck[index], st.hand.kitty[k]];
  st.hand.originalKitty = [...st.hand.kitty];
}

function fixture() {
  // North starts the match as dealer, so South can bury or play depending on declaration.
  const m = createMatchState({ difficulty: "hard" });
  const st = startNewHand(m);
  st.dealer = 2;
  st.hand.dealer = 2;
  // South receives index 0 with the default start; restart with South as start
  // while keeping North as the existing dealer is unnecessary. Use South start.
  st.hand.dealStartSeat = 0;
  const deck = st.hand.dealDeck;
  const move = (id, index) => placeCard(st, id, index);
  // Keep the opening cards free of level cards for a more typical screenshot.
  for (let index = 0; index < 8; index++) {
    const card = deck[index];
    if (card.rank === "2") {
      const swap = deck.findIndex((c, j) => j >= 24 && c.rank !== "2");
      [deck[index], deck[swap]] = [deck[swap], deck[index]];
    }
  }
  move("H-2-0", 12);
  move("H-2-1", 20);
  // Big Jokers guarantee that South still has a final decision.
  move("JOKER-BJ-0", 44);
  move("JOKER-BJ-1", 60);
  // Give East another level card later so bots can respond.
  move("S-2-0", 41);
  return st;
}

async function openSaved(page, saved, fast = true) {
  await page.goto(base + (fast ? "?fast=1" : ""), { waitUntil: "networkidle0" });
  await page.evaluate((saved) => {
    localStorage.clear();
    localStorage.setItem("shengji_solo_save_v1", JSON.stringify(saved));
  }, saved);
  await page.reload({ waitUntil: "networkidle0" });
  await page.click("#btnResumeMatch");
}

async function setChoice(page, key, value) {
  await page.click("#btnSettings");
  await page.click('[data-setting="' + key + '"][data-value="' + value + '"]');
  const checked = await page.$eval('[data-setting="' + key + '"][data-value="' + value + '"]', (e) => e.getAttribute("aria-checked"));
  assert.equal(checked, "true");
  await page.click("#modalClose");
}

async function playRest(page, allowThrows, finalAction) {
  let finalSeen = false;
  let throwChecked = false;
  let celebration = false;
  for (let i = 0; i < 1600; i++) {
    const v = await page.evaluate(() => {
      const s = window.ShengJiSolo.getState();
      return {
        phase: s.phase, index: s.hand?.dealIndex, prompt: window.ShengJiSolo.isDeclareWindowOpen(),
        dealer: s.hand?.dealer, turn: s.hand?.currentTurn, reviewing: window.ShengJiSolo.isReviewingTrick(),
      };
    });
    if (v.prompt) {
      if (v.index === 100) {
        finalSeen = true;
        await page.click(finalAction === "declare" ? "#btnDeclareConfirm" : "#btnSkipDeclare");
      } else {
        await page.click("#btnDeclarePass");
      }
    } else if (v.phase === "bury" && v.dealer === 0) {
      await page.evaluate(() => {
        const cards = [...document.querySelectorAll(".pcard")].slice(-8).map((e) => e.dataset.cardId);
        for (const id of cards) document.querySelector('.pcard[data-card-id="' + id + '"]').click();
      });
      await page.click("#btnBuryConfirm");
    } else if (v.reviewing) {
      if (await page.$(".score-celebration")) celebration = true;
      await page.click("#btnContinue");
    } else if (v.phase === "hand_summary" || v.phase === "match_over") {
      assert.equal(finalSeen, true, "Final declaration window must appear");
      return { v, throwChecked, celebration };
    } else if (v.phase === "playing" && v.turn === 0 && await page.$("#btnPlayCards")) {
      if (!allowThrows && !throwChecked) {
        const attempted = await page.evaluate(async () => {
          const s = window.ShengJiSolo.getState();
          const h = s.hand;
          if (h.currentTrick.length) return null;
          const cards = (await import("./src/engine/cards.js"));
          const patterns = (await import("./src/engine/patterns.js"));
          const hand = h.hands[0];
          for (let a = 0; a < hand.length; a++) for (let b = a + 1; b < hand.length; b++) {
            const pair = [hand[a], hand[b]];
            const valid = patterns.validateLeadSelection(pair, hand, h.levelRank, h.trumpSuit);
            if (valid.legal && valid.isThrow && cards.effectiveSuit(pair[0], h.levelRank, h.trumpSuit) === cards.effectiveSuit(pair[1], h.levelRank, h.trumpSuit)) {
              for (const c of pair) document.querySelector('.pcard[data-card-id="' + c.id + '"]').click();
              document.getElementById("btnPlayCards").click();
              return {
                message: document.getElementById("errorToast").textContent,
                hand: s.hand.hands[0].length,
                trick: s.hand.currentTrick.length,
              };
            }
          }
          return null;
        });
        if (attempted) {
          assert.ok(attempted.message.includes("不允许甩牌"), attempted.message);
          assert.equal(attempted.trick, 0);
          throwChecked = true;
        }
      }
      await page.click("#btnHint");
      await page.click("#btnPlayCards");
    }
    await sleep(20);
  }
  throw new Error("Hand did not finish");
}

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error" && !m.location()?.url?.endsWith("/favicon.ico")) errors.push(m.text() + " " + (m.location()?.url || "")); });

  await page.goto(base, { waitUntil: "networkidle0" });
  let defaults = await page.evaluate(() => window.ShengJiSolo.getState().settings);
  // Clear any settings left by a previous run.
  await page.evaluate(() => localStorage.clear());
  await page.reload({ waitUntil: "networkidle0" });
  defaults = await page.evaluate(() => window.ShengJiSolo.getState().settings);
  assert.equal(defaults.dealSpeed, "slow");
  assert.equal(defaults.allowThrows, true);
  assert.equal(defaults.sound, true);
  assert.equal((await page.evaluate(() => window.ShengJiSolo.getAudio())).state, "none");

  // Real-time declaration: declaring resumes the deal immediately.
  await openSaved(page, fixture(), false);
  await page.waitForSelector("#declarePanel");
  let first = await page.evaluate(() => ({
    index: window.ShengJiSolo.getState().hand.dealIndex,
    declaration: window.ShengJiSolo.getState().hand.declaration,
    text: document.getElementById("declarePanel").innerText,
    audio: window.ShengJiSolo.getAudio(),
  }));
  assert.equal(first.index, 13);
  assert.equal(first.declaration, null);
  assert.ok(first.text.includes("亮主") && first.text.includes("不亮"));
  assert.equal(first.audio.state, "running");
  await sleep(700);
  assert.equal(await page.evaluate(() => window.ShengJiSolo.getState().hand.dealIndex), 13);
  await page.screenshot({ path: OUT });

  for (const [width, height] of [[375, 667], [375, 553]]) {
    await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    await sleep(100);
    const fits = await page.evaluate(() => {
      const buttons = ["btnDeclareConfirm", "btnDeclarePass"].map((id) => document.getElementById(id));
      return buttons.every((b) => {
        const r = b.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return b.contains(hit) && r.top >= 0 && r.bottom <= innerHeight;
      }) && document.documentElement.scrollWidth <= innerWidth;
    });
    assert.equal(fits, true, "Declaration buttons must fit at " + width + "x" + height);
    await page.screenshot({ path: path.join(ROOT, "tests/shot-declare-" + width + "x" + height + ".png") });
  }
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

  await page.click("#btnDeclareConfirm");
  let after = await page.evaluate(() => window.ShengJiSolo.getState());
  assert.equal(after.hand.declaration.seat, 0);
  assert.equal(after.hand.declaration.suit, "H");
  await sleep(650);
  const progressed = await page.evaluate(() => window.ShengJiSolo.getState().hand.dealIndex);
  assert.ok(progressed > 13 && progressed <= 20, "Slow deal resumes at a readable pace: " + progressed);

  // Resume an interrupted window, then pass it.
  await page.reload({ waitUntil: "networkidle0" });
  await page.click("#btnResumeMatch");
  await page.waitForFunction(() => window.ShengJiSolo.isDeclareWindowOpen(), { timeout: 6000 });
  const beforePass = await page.evaluate(() => window.ShengJiSolo.getState().hand.dealIndex);
  assert.ok(beforePass < 100);
  await page.evaluate(() => {
    // Use fast speed only after checking default slow behavior.
    document.getElementById("btnSettings").click();
    [...document.querySelectorAll(".seg-btn")].find((b) => b.textContent === "快").click();
    document.getElementById("modalClose").click();
  });
  await page.click("#btnDeclarePass");
  await sleep(100);
  assert.ok(await page.evaluate(() => window.ShengJiSolo.getState().hand.dealIndex) > beforePass, "Pass resumes immediately");

  // Reach the final decision, passing any intermediate windows.
  let finalOpened = false;
  for (let i = 0; i < 300; i++) {
    const v = await page.evaluate(() => ({
      open: window.ShengJiSolo.isDeclareWindowOpen(),
      index: window.ShengJiSolo.getState().hand.dealIndex,
    }));
    if (v.open && v.index === 100) { finalOpened = true; break; }
    if (v.open) await page.click("#btnDeclarePass");
    await sleep(50);
  }
  assert.equal(finalOpened, true);
  const finalBefore = await page.evaluate(() => JSON.stringify(window.ShengJiSolo.getState().hand.declaration));
  await sleep(5300);
  const finalAfter = await page.evaluate(() => ({
    phase: window.ShengJiSolo.getState().phase,
    declaration: JSON.stringify(window.ShengJiSolo.getState().hand.declaration),
    text: document.getElementById("declarePanel")?.innerText || "",
  }));
  assert.equal(finalAfter.phase, "declare_wait");
  assert.equal(finalAfter.declaration, finalBefore, "Bots must wait for Judy's final decision");
  assert.ok(finalAfter.text.includes("不限时"));

  // English labels in the same window.
  await page.evaluate(() => document.getElementById("btnLang").click());
  assert.equal(await page.$eval("#btnDeclareConfirm", (e) => e.textContent), "Declare");
  assert.equal(await page.$eval("#btnSkipDeclare", (e) => e.textContent), "Pass");
  await page.evaluate(() => document.getElementById("btnLang").click());
  console.log("Real-time declaration, pass, resume, and final window passed.");

  // Check that the mid-deal countdown expires and resumes automatically.
  await openSaved(page, fixture(), false);
  await page.waitForSelector("#declarePanel");
  await sleep(5400);
  assert.ok(await page.evaluate(() => window.ShengJiSolo.getState().hand.dealIndex) > 1);

  // Full hands with both throwing rules.
  for (const allow of [true, false]) {
    const saved = fixture();
    if (!allow) {
      // South leads first, allowing the UI rejection of a disabled throw to be tested.
      saved.dealer = 0;
      saved.hand.dealer = 0;
      for (const [id, index] of [["C-8-0", 64], ["C-10-0", 68], ["C-J-0", 72]]) {
        placeCard(saved, id, index);
      }
    }
    await openSaved(page, saved, true);
    await page.waitForSelector("#declarePanel");
    await setChoice(page, "allowThrows", allow);
    await setChoice(page, "sound", true);
    await page.reload({ waitUntil: "networkidle0" });
    await page.click("#btnResumeMatch");
    const restored = await page.evaluate(() => ({
      s: window.ShengJiSolo.getState().settings,
      saved: JSON.parse(localStorage.getItem("shengji_solo_save_v1")).settings,
      open: window.ShengJiSolo.isDeclareWindowOpen(),
    }));
    assert.equal(restored.s.allowThrows, allow);
    assert.equal(restored.saved.allowThrows, allow);
    assert.equal(restored.open, true);

    const result = await playRest(page, allow, allow ? "pass" : "declare");
    const end = await page.evaluate(() => ({
      state: window.ShengJiSolo.getState(),
      audio: window.ShengJiSolo.getAudio(),
    }));
    let leadsWithThrows = 0;
    for (const trick of end.state.hand.playedTricks) {
      if (decomposeSuitCards(trick.plays[0].cards, end.state.hand.levelRank, end.state.hand.trumpSuit).length > 1) leadsWithThrows++;
    }
    if (!allow) {
      assert.equal(leadsWithThrows, 0);
      assert.equal(result.throwChecked, true, "Must test rejecting a human throw");
    }
    const plays = end.state.hand.playedTricks.length * 4;
    assert.equal(end.audio.counts.card, plays, "Every played turn makes a card sound");
    const ourPointTricks = end.state.hand.playedTricks.filter((t) => t.winnerSeat % 2 === 0 && t.points > 0).length;
    assert.ok(end.audio.counts.points >= ourPointTricks);
    if (!end.state.hand.outcome.kittyBonusPoints) assert.equal(end.audio.counts.points, ourPointTricks);
    assert.equal(end.audio.counts.fanfare, end.state.hand.outcome.winningTeam === 0 ? 1 : 0);
    if (ourPointTricks > 0) assert.equal(result.celebration, true);
    console.log({ allowThrows: allow, leadsWithThrows, plays, audio: end.audio, celebration: result.celebration });
  }

  // Muted hand should produce no sounds, and muting persists.
  await openSaved(page, fixture(), true);
  await page.waitForSelector("#declarePanel");
  await setChoice(page, "sound", false);
  await page.reload({ waitUntil: "networkidle0" });
  await page.click("#btnResumeMatch");
  assert.equal(await page.evaluate(() => window.ShengJiSolo.getState().settings.sound), false);
  await playRest(page, true, "pass");
  assert.deepEqual((await page.evaluate(() => window.ShengJiSolo.getAudio())).counts, { card: 0, points: 0, fanfare: 0 });

  assert.deepEqual(errors, []);
  console.log("Declaration, throws, and sound browser tests PASSED.");
} finally {
  await browser.close();
  server.close();
}
