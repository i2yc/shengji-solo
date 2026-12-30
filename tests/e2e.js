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

  // Wait for dealing to finish and reach declare_wait, bury, or playing
  let phase = "dealing";
  for (let i = 0; i < 120; i++) {
    phase = await page.evaluate(() => window.ShengJiSolo.getState().phase);
    if (phase !== "dealing") break;
    await sleep(50);
  }
  assert.notEqual(phase, "dealing", "Dealing must finish");

  if (phase === "declare_wait") {
    const skipBtn = await page.$("#btnSkipDeclare");
    if (skipBtn) await skipBtn.click();
    await sleep(80);
  }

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

  while (guard < 200) {
    guard++;
    const info = await page.evaluate(() => {
      const s = window.ShengJiSolo.getState();
      return {
        phase: s.phase,
        turn: s.hand ? s.hand.currentTurn : null,
        trickNum: s.hand ? s.hand.trickNumber : 0,
        curTrickLen: s.hand ? s.hand.currentTrick.length : 0,
        handLen: s.hand ? s.hand.hands[0].length : 0,
      };
    });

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

      // Capture gameplay screenshot around trick 3-6 when some cards are on table or South has selected a hint
      if (!capturedGameplayShot && info.trickNum >= 3) {
        await page.click("#btnHint");
        await sleep(60);
        // Check zero horizontal overflow on iPhone width
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
        assert.equal(overflow, false, "Must have no horizontal overflow at 390px width");
        await page.screenshot({ path: "/workspace/shengji-solo-live.png" });
        capturedGameplayShot = true;
      } else {
        await page.click("#btnHint");
        await sleep(20);
      }

      // Test localStorage save & reload resume mid-hand once
      if (!testedReloadResume && info.trickNum === 6) {
        await page.reload({ waitUntil: "networkidle0" });
        const hasResume = await page.$eval("#btnResumeMatch", (e) => !e.classList.contains("hidden"));
        assert.equal(hasResume, true, "Saved match should show Resume button after reload");
        await page.click("#btnResumeMatch");
        await sleep(60);
        testedReloadResume = true;
        continue;
      }

      await page.click("#btnPlayCards");
    }
    await sleep(35);
  }

  // Verify hand summary modal appeared
  const finalPhase = await page.evaluate(() => window.ShengJiSolo.getState().phase);
  assert.ok(finalPhase === "hand_summary" || finalPhase === "match_over", "Hand must finish cleanly");
  await sleep(100);
  await page.screenshot({ path: path.join(ROOT, "tests/shot-summary.png") });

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
