import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  createMatchState, startNewHand, dealOneCard, getAvailableDeclarations,
  applyDeclaration, finalizeDeclarationAndGiveKitty, applyKittyBurial, executePlay,
} from "../src/engine/rules.js";
import { createDoubleDeck } from "../src/engine/cards.js";
import { buildLegalFollow } from "../src/engine/patterns.js";

const require = createRequire(import.meta.url);
const puppeteer = require(process.env.PUPPETEER_PATH || "/tmp/pp/node_modules/puppeteer-core");
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = process.argv[2] || "/workspace/shengji-solo-table.png";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mime = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".webmanifest": "application/manifest+json" };
const server = http.createServer((req, res) => {
  const u = (req.url || "/").split("?")[0];
  const file = path.join(ROOT, u === "/" ? "index.html" : u);
  try {
    fs.accessSync(file);
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
    res.end(fs.readFileSync(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = process.env.BASE_URL || ("http://127.0.0.1:" + server.address().port + "/");
const browser = await puppeteer.launch({
  executablePath: process.env.CHROME_PATH || "/usr/bin/google-chrome",
  headless: "new", args: ["--no-sandbox", "--disable-setuid-sandbox"],
});
const errors = [];
const deck = createDoubleDeck();
const cid = (s, r, c = 0) => deck.find((x) => x.suit === s && x.rank === r && x.copy === c).id;

function newGame() {
  const m = createMatchState({ difficulty: "normal" });
  m.settings.sound = false;
  m.dealer = 0;
  const st = startNewHand(m);
  st.hand.dealStartSeat = 0;
  return st;
}

function declare(st, seat, suit, strength = 1) {
  const d = getAvailableDeclarations(st.hand.hands[seat], st.hand.levelRank, st.hand.declaration, seat)
    .find((o) => o.suit === suit && o.strength === strength);
  assert.ok(d, "declaration available");
  assert.equal(applyDeclaration(st, d).ok, true);
}

function trickFixture(kind = "tractor", declarer = 3) {
  const st = newGame();
  while (st.hand.dealIndex < 100) dealOneCard(st);
  const h = st.hand;

  // Give the requested declarer a pair of hearts.
  function give(seat, id) {
    const locations = [...h.hands, h.kitty];
    const source = locations.find((a) => a.some((c) => c.id === id));
    const target = h.hands[seat];
    if (source === target) return;
    const i = source.findIndex((c) => c.id === id);
    const j = target.findIndex((c) => !reserved.has(c.id));
    assert.ok(j >= 0);
    [source[i], target[j]] = [target[j], source[i]];
  }
  const reserved = new Set();

  let lead;
  if (kind === "single") lead = [cid("S", "A")];
  else if (kind === "tractor") {
    lead = ["8", "9", "10"].flatMap((r) => [cid("S", r, 0), cid("S", r, 1)]);
  } else if (kind === "throw") {
    lead = [cid("S", "A", 0), cid("S", "A", 1), cid("S", "K", 0), cid("S", "Q", 0)];
  } else {
    lead = [];
    for (const r of ["3", "4", "5", "6", "7", "8"]) {
      lead.push(cid("S", r, 0), cid("S", r, 1));
    }
  }
  for (const id of [...lead, cid("H", "2", 0), cid("H", "2", 1)]) reserved.add(id);
  for (const id of lead) give(0, id);
  // Lead and declaration are disjoint, but giving declarations later could swap a reserved lead card.
  give(declarer, cid("H", "2", 0));
  give(declarer, cid("H", "2", 1));
  if (kind === "throw" || kind === "large") {
    // Partner holds the remaining spades, allowing a successful throw.
    for (const c of deck.filter((c) => c.suit === "S" && c.rank !== "2" && !lead.includes(c.id))) {
      give(2, c.id);
      reserved.add(c.id);
    }
  }
  declare(st, declarer, "H", 2);
  finalizeDeclarationAndGiveKitty(st);
  const buried = h.hands[0].filter((c) => !lead.includes(c.id)).slice(-8);
  assert.equal(applyKittyBurial(st, buried).ok, true);
  const first = executePlay(st, 0, h.hands[0].filter((c) => lead.includes(c.id)));
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.throwFailed, false);
  for (let s = 1; s < 4; s++) {
    const follow = buildLegalFollow(h.hands[s], h.currentTrick[0].cards, h.levelRank, h.trumpSuit);
    const res = executePlay(st, s, follow);
    assert.equal(res.ok, true, JSON.stringify(res));
  }
  st.awaitingTrickContinue = true;
  return st;
}

function dealFixture({ manual = true } = {}) {
  const st = newGame();
  const h = st.hand;
  // All declaration cards go late in the deal, except South's options at indices 0 and 1.
  const important = (c) => c.rank === "2" || c.suit === "JOKER";
  const ordinary = deck.filter((c) => !important(c));
  const selected = new Set();
  const order = new Array(108).fill(null);
  function put(index, id) {
    const c = deck.find((x) => x.id === id);
    order[index] = c;
    selected.add(id);
  }
  if (manual) {
    put(0, cid("H", "2", 0));
    put(4, cid("S", "2", 0));
    put(8, cid("S", "2", 1));
    put(12, cid("JOKER", "BJ", 0));
    put(16, cid("JOKER", "BJ", 1));
  }
  // North receives a declaration... keep bots quiet until later.
  put(25, cid("D", "2", 0)); // East
  put(26, cid("C", "2", 0));
  const restImportant = deck.filter((c) => important(c) && !selected.has(c.id));
  // Place remaining declaration cards in the final part of the deal.
  let k = 60;
  for (const c of restImportant) {
    while (order[k]) k++;
    order[k++] = c;
    selected.add(c.id);
  }
  const rest = ordinary.filter((c) => !selected.has(c.id));
  for (let i = 0; i < 108; i++) if (!order[i]) order[i] = rest.shift();
  h.dealDeck = structuredClone(order.slice(0, 100));
  h.kitty = structuredClone(order.slice(100));
  h.originalKitty = structuredClone(h.kitty);

  if (manual) {
    for (let i = 0; i < 20; i++) dealOneCard(st);
    h.seenDeclarations = getAvailableDeclarations(h.hands[0], h.levelRank, h.declaration, 0)
      .map((o) => o.suit + ":" + o.strength);
  }
  return st;
}

const contextPages = [];
async function openSaved(saved, { width = 390, height = 844, fast = false, lang = "zh" } = {}) {
  const context = await browser.createBrowserContext();
  contextPages.push(context);
  const page = await context.newPage();
  await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  await page.setBypassServiceWorker(true);
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => {
    if (m.type() === "error" && !String(m.location()?.url || "").endsWith("/favicon.ico")) errors.push(m.text());
  });
  await page.goto(base + (fast ? "?fast=1" : ""), { waitUntil: "networkidle0" });
  await page.evaluate((saved, lang) => {
    localStorage.clear();
    localStorage.setItem("shengji_solo_save_v1", JSON.stringify(saved));
    localStorage.setItem("shengji_solo_settings_v1", JSON.stringify(saved.settings));
    localStorage.setItem("shengji_solo_lang_v1", lang);
  }, saved, lang);
  await page.reload({ waitUntil: "networkidle0" });
  await page.click("#btnResumeMatch");
  await sleep(100);
  return page;
}

async function checkLayout(page, name) {
  await sleep(120);
  const result = await page.evaluate(() => {
    const issues = [];
    const table = document.getElementById("tableArea");
    const dock = document.getElementById("handDock").getBoundingClientRect();
    const tr = table.getBoundingClientRect();
    const seats = [0, 1, 2, 3].map((s) => document.getElementById("seat" + s));
    const overlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
      Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
    const within = (a, b) => a.left >= b.left - 1 && a.right <= b.right + 1 &&
      a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
    const cards = [...document.querySelectorAll("#feltGrid .played-cards .mini-card, #feltGrid .declaration-cards .mini-card")];
    for (const seat of seats) {
      const r = seat.getBoundingClientRect();
      if (table.scrollHeight <= table.clientHeight + 1 && !within(r, tr)) issues.push(seat.id + " outside table");
      if (table.scrollHeight <= table.clientHeight + 1 && r.bottom > dock.top + 1) issues.push(seat.id + " overlaps hand");
    }
    for (let i = 0; i < 4; i++) for (let j = i + 1; j < 4; j++) {
      if (overlap(seats[i].getBoundingClientRect(), seats[j].getBoundingClientRect())) issues.push("seats overlap");
    }
    for (const card of cards) {
      const seat = card.closest(".seat");
      const container = card.closest(".trick-slot, .seat-declaration");
      const r = card.getBoundingClientRect();
      const label = seat.id + " " + card.textContent;
      if (!within(r, container.getBoundingClientRect())) issues.push(label + " outside container");
      for (const index of card.querySelectorAll(".mc-rank,.mc-suit")) {
        const ir = index.getBoundingClientRect();
        if (!within(ir, r)) issues.push(label + " index outside card");
        const points = [
          [ir.left + 1, ir.top + ir.height / 2],
          [ir.left + ir.width / 2, ir.top + ir.height / 2],
          [ir.right - 1, ir.top + ir.height / 2],
          [ir.left + ir.width / 2, ir.top + 1],
          [ir.left + ir.width / 2, ir.bottom - 1],
        ];
        for (const [x, y] of points) {
          const hit = document.elementFromPoint(x, y);
          if (!hit || !card.contains(hit)) {
            issues.push(label + " covered: " + index.textContent + " by " + (hit ? (hit.id || hit.className) : "nothing"));
            break;
          }
        }
      }
    }
    for (const d of document.querySelectorAll("#feltGrid .seat-declaration:not(.hidden)")) {
      const sr = d.closest(".seat").getBoundingClientRect();
      for (const child of d.children) {
        if (!within(child.getBoundingClientRect(), sr)) issues.push("declaration label outside " + d.id);
      }
    }
    for (const tag of document.querySelectorAll("#feltGrid .seat-tag")) {
      if (!within(tag.getBoundingClientRect(), tag.closest(".seat").getBoundingClientRect())) {
        issues.push(tag.closest(".seat").id + " label outside seat");
      }
      if (tag.scrollHeight > tag.clientHeight + 2) issues.push(tag.closest(".seat").id + " label overflow");
    }
    if (document.documentElement.scrollWidth > innerWidth) issues.push("horizontal overflow");
    return { issues, count: cards.length, scroll: table.scrollHeight > table.clientHeight + 1 };
  });
  assert.deepEqual(result.issues, [], name + ": " + JSON.stringify(result.issues));
  return result;
}

async function buttonVisible(page, selector = "#btnManualDeclare") {
  return page.$eval(selector, (e) => {
    const r = e.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return r.width > 0 && r.height > 0 && !!hit && e.contains(hit);
  });
}
const snapshot = (page) => page.evaluate(() => {
  const s = window.ShengJiSolo.getState();
  return { phase: s.phase, index: s.hand.dealIndex, declaration: s.hand.declaration };
});

try {
  const viewports = [
    { width: 375, height: 667 },
    { width: 390, height: 844 },
    { width: 430, height: 932 },
    { width: 375, height: 553 },
  ];
  for (const [kind, declarer] of [["tractor", 3], ["throw", 1], ["large", 0], ["single", 2], ["tractor", 0]]) {
    const st = trickFixture(kind, declarer);
    const page = await openSaved(st);
    for (const lang of ["zh", "en"]) {
      if ((await page.evaluate(() => window.ShengJiSolo.getLang())) !== lang) await page.click("#btnLang");
      for (const vp of viewports) {
        await page.setViewport({ ...vp, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
        const name = kind + "-declarer" + declarer + "-" + lang + "-" + vp.width + "x" + vp.height;
        try {
          const layout = await checkLayout(page, name);
          if (vp.height >= 667) assert.equal(layout.scroll, false, name + ": table should fit without scrolling");
          if (lang === "zh") await page.screenshot({ path: "/tmp/shengji-" + name + ".png" });
        } catch (e) {
          await page.screenshot({ path: "/tmp/shengji-table-failure.png" });
          throw e;
        }
      }
      await page.$eval("#decl" + declarer, (e, d) => {
        if (!e.closest("#seat" + d)) throw new Error("wrong seat");
      }, declarer);
      const text = await page.$eval("#trumpIndicator", (e) => e.textContent);
      assert.ok(text.includes("♥"), text);
      assert.ok(text.includes(lang === "zh" ? ["你", "东家", "对家", "西家"][declarer] : ["You", "East", "Partner", "West"][declarer]), text);
    }
    console.log("Layout passed:", kind, "declarer", declarer);
    await page.browserContext().close();
  }

  if (!process.env.LAYOUT_ONLY) {
    // No options: the persistent button explains this and dealing continues.
    {
      const st = dealFixture({ manual: false });
      const page = await openSaved(st, { width: 375, height: 667 });
      assert.equal(await buttonVisible(page), true);
      assert.equal(await page.$eval("#btnManualDeclare", (e) => e.classList.contains("available")), false);
      await page.click("#btnManualDeclare");
      assert.equal(await page.$eval("#errorToast", (e) => e.textContent), "现在没有可亮的牌");
      assert.equal(await page.evaluate(() => window.ShengJiSolo.isDeclareWindowOpen()), false);
      const before = (await snapshot(page)).index;
      await sleep(500);
      assert.ok((await snapshot(page)).index > before, "deal continues without declaring");
      await page.browserContext().close();
      console.log("No-option manual declaration passed");
    }

    // Manual opening pauses immediately; cancel resumes; choosing an option declares.
    {
      const st = dealFixture();
      const page = await openSaved(st);
      assert.equal(await buttonVisible(page), true);
      assert.equal(await page.$eval("#btnManualDeclare", (e) => e.classList.contains("available")), true);
      await page.click("#btnManualDeclare");
      assert.equal(await buttonVisible(page), true);
      const paused = await snapshot(page);
      await sleep(700);
      assert.deepEqual(await snapshot(page), paused, "manual declaration pauses dealing");
      const opts = await page.$$eval("#declarePanel .declare-option", (bs) => bs.map((b) => b.dataset.declaration));
      assert.deepEqual(opts.sort(), ["H:1", "NT:4", "S:1", "S:2"].sort());
      await page.click("#btnDeclareCancel");
      await sleep(500);
      assert.ok((await snapshot(page)).index > paused.index, "cancel resumes dealing");

      await page.click("#btnManualDeclare");
      await page.click('#declarePanel [data-declaration="H:1"]');
      await sleep(60);
      let now = await snapshot(page);
      assert.equal(now.declaration.seat, 0);
      assert.equal(now.declaration.suit, "H");
      assert.equal(await page.$eval("#declarationToast", (e) => e.textContent), "你亮主 ♥");
      await checkLayout(page, "manual declaration");

      await page.browserContext().close();
      console.log("Manual declaration and cancellation passed");
    }

    // Actual bot declaration during the deal, with toast and cards beside the bot.
    {
      const st = dealFixture({ manual: false });
      const h = st.hand;
      const swapInto = (id, index) => {
        const source = h.dealDeck.includes(h.dealDeck.find((c) => c.id === id)) ? h.dealDeck : h.kitty;
        const i = source.findIndex((c) => c.id === id);
        [source[i], h.dealDeck[index]] = [h.dealDeck[index], source[i]];
      };
      const westCards = [
        cid("D", "2", 0), cid("D", "2", 1),
        ...deck.filter((c) => c.suit === "D" && c.rank !== "2").slice(0, 8).map((c) => c.id),
      ];
      westCards.forEach((id, i) => swapInto(id, 3 + i * 4));
      h.originalKitty = structuredClone(h.kitty);
      const page = await openSaved(st, { width: 375, height: 667, fast: true });
      await page.waitForFunction(() => !!window.ShengJiSolo.getState().hand.declaration, { timeout: 15000 });
      const info = await page.evaluate(() => ({
        d: window.ShengJiSolo.getState().hand.declaration,
        toast: document.getElementById("declarationToast").textContent,
        hidden: document.getElementById("declarationToast").classList.contains("hidden"),
        header: document.getElementById("trumpIndicator").textContent,
      }));
      assert.equal(info.d.seat, 3);
      assert.equal(info.toast, "西家亮主 ♦");
      assert.equal(info.hidden, false);
      assert.ok(info.header.includes("西家亮"), info.header);
      assert.equal(await page.$$eval("#seat3 #decl3 .mini-card", (cs) => cs.length), info.d.cards.length);
      await checkLayout(page, "bot declaration");
      await page.click("#btnLang");
      assert.equal(await page.$eval("#decl3 .declaration-label", (e) => e.textContent), "West declared ♦");
      assert.equal(await page.$eval("#btnManualDeclare", (e) => e.textContent), "Declare");
      await sleep(2400);
      assert.equal(await page.$eval("#declarationToast", (e) => e.classList.contains("hidden")), true);
      assert.ok((await page.$eval("#trumpIndicator", (e) => e.textContent)).includes("West"));
      await page.browserContext().close();
      console.log("Bot declaration display passed");
    }

    // Automatic timed window remains, and the persistent button also works there.
    for (const vp of [{ width: 375, height: 667 }, { width: 390, height: 844 }, { width: 430, height: 932 }]) {
      const st = dealFixture();
      st.hand.seenDeclarations = [];
      const page = await openSaved(st, { ...vp, fast: false });
      await page.waitForSelector("#btnDeclarePass");
      assert.equal(await buttonVisible(page), true);
      assert.ok((await page.$eval("#declareCountdown", (e) => e.textContent)).includes("秒"));
      assert.equal(await buttonVisible(page, "#btnDeclareConfirm"), true);
      assert.equal(await buttonVisible(page, "#btnDeclarePass"), true);
      await page.click("#btnManualDeclare");
      await page.waitForSelector("#btnDeclareCancel");
      assert.equal(await buttonVisible(page), true);
      await page.click("#btnDeclareCancel");
      await sleep(400);
      assert.ok((await snapshot(page)).index > 20);

      await page.browserContext().close();
    }
    {
      const st = dealFixture();
      st.hand.seenDeclarations = [];
      const page = await openSaved(st);
      await page.waitForSelector("#btnDeclarePass");
      const before = (await snapshot(page)).index;
      await sleep(4400);
      assert.equal((await snapshot(page)).index, before, "automatic pause lasts about five seconds");
      await page.waitForFunction((before) => window.ShengJiSolo.getState().hand.dealIndex > before,
        { timeout: 3000 }, before);
      await page.browserContext().close();
      console.log("Automatic five-second declaration window passed");
    }

    // Final untimed decision: persistent button, manual choices, cancel and declare.
    for (const lang of ["zh", "en"]) {
      const st = dealFixture();
      while (st.hand.dealIndex < 100) dealOneCard(st);
      const page = await openSaved(st, { width: 375, height: 667, lang });
      await page.waitForSelector("#btnSkipDeclare");
      assert.equal(await buttonVisible(page), true);
      await page.click("#btnManualDeclare");
      await page.waitForSelector("#btnDeclareCancel");
      assert.equal(await buttonVisible(page), true);
      assert.equal(await page.$eval("#btnDeclareCancel", (e) => e.textContent), lang === "zh" ? "取消" : "Cancel");
      await page.screenshot({ path: "/tmp/shengji-manual-" + lang + ".png" });
      await page.click("#btnDeclareCancel");
      await page.waitForSelector("#btnSkipDeclare");
      assert.equal((await snapshot(page)).phase, "declare_wait");
      await page.click("#btnManualDeclare");
      await page.click('#declarePanel [data-declaration="NT:4"]');
      await page.waitForFunction(() => window.ShengJiSolo.getState().phase === "bury");
      assert.equal(await page.$eval("#btnManualDeclare", (e) => e.classList.contains("hidden")), true);
      assert.equal((await snapshot(page)).declaration.seat, 0);
      await checkLayout(page, "bury declaration " + lang);
      await page.browserContext().close();
    }
    console.log("Final manual declaration window passed");

    // Saved screenshot: all four tractor plays and the West bot's declaration.
    {
      let saved = null;
      // Prefer a fixture where every player follows with a readable set of cards.
      saved = trickFixture("tractor", 3);
      const page = await openSaved(saved, { width: 390, height: 844 });
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await checkLayout(page, "final screenshot");
      await page.screenshot({ path: OUT });
      await page.click("#btnContinue");
      await page.waitForFunction(() => !window.ShengJiSolo.isReviewingTrick());
      assert.ok((await page.$eval("#trumpIndicator", (e) => e.textContent)).includes("西家亮"));
      await page.browserContext().close();
    }
  }
  assert.deepEqual(errors, []);
  console.log("All table and declaration tests passed.");
} finally {
  await browser.close();
  server.close();
}
