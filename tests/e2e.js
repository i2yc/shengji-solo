// Headless Chrome E2E playthrough at iPhone viewport (390x844, 2x DPR).
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const puppeteer = require("/tmp/pp/node_modules/puppeteer-core");

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function startServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const cleanUrl = (req.url || "/").split("?")[0];
      let filePath = path.join(ROOT, cleanUrl === "/" ? "index.html" : cleanUrl);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(ROOT, "index.html");
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
      fs.createReadStream(filePath).pipe(res);
    });
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { server, port } = await startServer();
const browser = await puppeteer.launch({
  executablePath: "/usr/bin/google-chrome",
  headless: "new",
  args: ["--no-sandbox", "--disable-setuid-sandbox"],
});

const errors = [];
try {
  const page = await browser.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push("console.error: " + m.text());
  });

  await page.goto(`http://127.0.0.1:${port}/?fast=1`, { waitUntil: "networkidle0" });

  // 1. Verify Welcome screen & Chinese default
  const titleText = await page.$eval("#welcomeTitle", (e) => e.textContent.trim());
  assert.equal(titleText, "升级单机版");
  await page.screenshot({ path: path.join(ROOT, "tests/shot-welcome.png") });

  // 2. Start match
  await page.click("#btnStartMatch");

  // Pass declaration windows while letting the full deal run.
  let phase = "dealing";
  for (let i = 0; i < 300; i++) {
    const deal = await page.evaluate(() => ({
      phase: window.ShengJiSolo.getState().phase,
      prompt: window.ShengJiSolo.isDeclareWindowOpen(),
      index: window.ShengJiSolo.getState().hand.dealIndex,
    }));
    phase = deal.phase;
    if (deal.prompt) {
      await page.click(deal.index < 100 ? "#btnDeclarePass" : "#btnSkipDeclare");
      await sleep(15);
      continue;
    }
    if (phase !== "dealing" && phase !== "declare_wait") break;
    await sleep(40);
  }
  assert.ok(phase === "bury" || phase === "playing", "Dealing must finish");

  // Handle kitty burial if South is dealer
  for (let i = 0; i < 40; i++) {
    const st = await page.evaluate(() => {
      const s = window.ShengJiSolo.getState();
      return { phase: s.phase, dealer: s.hand ? s.hand.dealer : null };
    });
    if (st.phase === "playing") break;
    if (st.phase === "bury" && st.dealer === 0) {
      // Tap 8 cards and click bury
      const cards = await page.$$(".pcard");
      assert.equal(cards.length, 33, "Dealer should hold 33 cards before burial");
      for (let k = 0; k < 8; k++) await cards[cards.length - 1 - k].click();
      await page.click("#btnBuryConfirm");
      await sleep(80);
      break;
    }
    await sleep(50);
  }

  // 3. Play through the entire hand!
  let capturedGameplayShot = false;
  let testedInvalidToast = false;
  let testedReloadResume = false;
  let guard = 0;
  let reviewed = 0;
  let directLeads = 0;

  while (guard < 500) {
    guard++;
    const info = await page.evaluate(() => {
      const s = window.ShengJiSolo.getState();
      return {
        phase: s.phase,
        turn: s.hand ? s.hand.currentTurn : null,
        trickNum: s.hand ? s.hand.trickNumber : 0,
        curTrickLen: s.hand ? s.hand.currentTrick.length : 0,
        reviewing: window.ShengJiSolo.isReviewingTrick(),
        handLen: s.hand ? s.hand.hands[0].length : 0,
      };
    });

    if (info.reviewing) {
      const view = await page.evaluate(() => {
        const last = window.ShengJiSolo.getState().hand.lastTrick;
        return {
          slots: [0, 1, 2, 3].map((seat) => document.querySelectorAll("#slot" + seat + " .mini-card").length),
          expected: [0, 1, 2, 3].map((seat) => last.plays.find((p) => p.seat === seat).cards.length),
          winner: document.querySelector(".trick-slot.winning-slot")?.id,
          expectedWinner: "slot" + last.winnerSeat,
          hint: document.getElementById("continueHint").textContent,
        };
      });
      assert.deepEqual(view.slots, view.expected, "All four seats' cards remain visible");
      assert.equal(view.winner, view.expectedWinner);
      assert.ok(view.hint.includes("点击继续"));
      reviewed++;

      if (!testedReloadResume && reviewed >= 5) {
        await page.reload({ waitUntil: "networkidle0" });
        const hasResume = await page.$eval("#btnResumeMatch", (e) => !e.classList.contains("hidden"));
        assert.equal(hasResume, true, "Saved match should show Resume button after reload");
        await page.click("#btnResumeMatch");
        await sleep(60);
        assert.equal(await page.evaluate(() => window.ShengJiSolo.isReviewingTrick()), true);
        testedReloadResume = true;
      }

      if (!capturedGameplayShot && reviewed >= 2) {
        const before = await page.evaluate(() => JSON.stringify(window.ShengJiSolo.getState().hand.playedTricks.length));
        await sleep(1400);
        assert.equal(await page.evaluate(() => window.ShengJiSolo.isReviewingTrick()), true, "Completed trick waits for user input");
        assert.equal(await page.evaluate(() => JSON.stringify(window.ShengJiSolo.getState().hand.playedTricks.length)), before);
        await page.click("#btnLastTrick");
        assert.equal(await page.$eval("#modalBackdrop", (e) => !e.classList.contains("hidden")), true);
        assert.equal(await page.$$eval(".trick-hist-row", (rows) => rows.length), 4);
        await page.click("#modalClose");
        assert.equal(await page.evaluate(() => window.ShengJiSolo.isReviewingTrick()), true);

        const viewports = [
          { width: 390, height: 844, name: "390x844", safe: 34 },
          { width: 375, height: 667, name: "375x667", safe: 0 },
          { width: 390, height: 664, name: "390x664-safari", safe: 0 },
          { width: 375, height: 553, name: "375x553-safari", safe: 0 },
        ];
        for (const vp of viewports) {
          await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
          await page.evaluate((safe) => document.documentElement.style.setProperty("--safe-bottom", safe + "px"), vp.safe);
          await sleep(150);
          const layout = await page.evaluate(() => {
            const rect = (e) => {
              const r = e.getBoundingClientRect();
              return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, height: r.height };
            };
            const cards = [...document.querySelectorAll(".pcard")].map(rect);
            const buttons = [...document.querySelectorAll("#actionButtons button, #btnContinue")].map((e) => {
              const r = e.getBoundingClientRect();
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              return { ...rect(e), text: e.textContent, hit: !!hit && e.contains(hit) };
            });
            const tableCards = [0, 1, 2, 3].map((i) => rect(document.getElementById("slot" + i)));
            return {
              overflow: document.documentElement.scrollWidth > window.innerWidth,
              cards, buttons, tableCards,
              hand: rect(document.getElementById("handDock")),
              table: rect(document.getElementById("tableArea")),
              footer: rect(document.getElementById("appFooter")),
            };
          });
          await page.screenshot({ path: vp.name === "390x844" ? "/workspace/shengji-solo-live.png" : path.join(ROOT, "tests/shot-" + vp.name + ".png") });
          console.log(vp.name, JSON.stringify({
            hand: layout.hand, table: layout.table, footer: layout.footer,
            tableCards: layout.tableCards.map((r) => [Math.round(r.top), Math.round(r.bottom)]),
          }));
          assert.equal(layout.overflow, false);
          const lastCard = Math.max(...layout.cards.map((r) => r.bottom));
          assert.ok(layout.table.bottom <= layout.hand.top + 1, vp.name + ": table overlaps hand");
          assert.ok(lastCard + 24 <= layout.footer.top + 1, vp.name + ": insufficient bottom spacing");
          assert.ok(layout.footer.top >= layout.hand.bottom - 1, vp.name + ": footer overlaps hand");
          assert.ok(layout.footer.bottom <= vp.height - vp.safe + 1, vp.name + ": footer below safe area");
          for (const button of layout.buttons) {
            assert.equal(button.hit, true, vp.name + ": button not tappable: " + button.text);
          }
        }
        // Reproduce a visual viewport shrinking while the layout viewport stays tall.
        await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
        await page.evaluate(() => {
          Object.defineProperty(window.visualViewport, "height", { configurable: true, value: 700 });
          window.visualViewport.dispatchEvent(new Event("resize"));
        });
        assert.equal(await page.$eval("#app", (e) => Math.round(e.getBoundingClientRect().height)), 700);
        await page.evaluate(() => {
          delete window.visualViewport.height;
          document.documentElement.style.removeProperty("--safe-bottom");
          window.visualViewport.dispatchEvent(new Event("resize"));
        });
        capturedGameplayShot = true;
      }

      if (info.phase === "playing" && info.turn === 0 && directLeads === 0) {
        await page.click("#btnPlayCards"); // Invalid empty lead must preserve the previous trick.
        assert.equal(await page.evaluate(() => window.ShengJiSolo.isReviewingTrick()), true);
        await page.click("#btnHint");
        assert.equal(await page.evaluate(() => window.ShengJiSolo.isReviewingTrick()), true);
        await page.click("#btnPlayCards");
        directLeads++;
      } else if (reviewed % 2 === 0) {
        await page.click("#btnContinue");
      } else {
        const toastVisible = await page.$eval("#declarationToast", (e) => !e.classList.contains("hidden"));
        await page.click(toastVisible ? "#declarationToast" : "#statusBanner");
      }
      await sleep(20);
      continue;
    }

    if (info.phase === "hand_summary" || info.phase === "match_over") break;

    if (info.phase === "playing" && info.turn === 0) {
      const playBtn = await page.$("#btnPlayCards");
      if (!playBtn) {
        await sleep(30);
        continue;
      }

      // Test invalid-play explanation once (tapping Play with 0 cards selected)
      if (!testedInvalidToast) {
        await playBtn.click();
        await sleep(30);
        const toastVisible = await page.$eval("#errorToast", (e) => !e.classList.contains("hidden"));
        assert.equal(toastVisible, true, "Invalid play should show explanation toast");
        testedInvalidToast = true;
      }

      await page.click("#btnHint");
      await sleep(20);

      await page.click("#btnPlayCards");
    }
    await sleep(35);
  }

  // Verify hand summary modal appeared
  const finalPhase = await page.evaluate(() => window.ShengJiSolo.getState().phase);
  assert.ok(finalPhase === "hand_summary" || finalPhase === "match_over", "Hand must finish cleanly");
  await sleep(100);
  await page.screenshot({ path: path.join(ROOT, "tests/shot-summary.png") });

  assert.equal(testedReloadResume, true);
  assert.equal(capturedGameplayShot, true);
  console.log("Reviewed tricks:", reviewed, "direct leads:", directLeads);
  const summaryOpen = await page.$eval("#modalBackdrop", (e) => !e.classList.contains("hidden"));
  assert.equal(summaryOpen, true);

  // Test Settings modal & English toggle
  await page.click("#modalClose");
  await page.click("#btnSettings");
  await sleep(60);
  await page.screenshot({ path: path.join(ROOT, "tests/shot-settings.png") });
  await page.click("#modalClose");

  await page.click("#btnLang");
  const enRulesLabel = await page.$eval("#btnRules", (e) => e.textContent.trim());
  assert.equal(enRulesLabel, "Rules", "English toggle must switch labels");

  assert.equal(errors.length, 0, "Zero console/page errors: " + errors.join("; "));
  console.log("E2E PASSED! Captured /workspace/shengji-solo-live.png and test screenshots.");
} finally {
  await browser.close();
  server.close();
}
