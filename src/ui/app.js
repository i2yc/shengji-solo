// Interactive mobile-first controller for Sheng Ji Solo (升级单机版).

import {
  LEVELS,
  SUIT_NAME,
  SUIT_SYMBOL,
  cardPoints,
  formatCardShort,
  formatCardsInline,
  isTrump,
  sortHand,
  totalPoints,
} from "../engine/cards.js";
import {
  applyDeclaration,
  applyKittyBurial,
  createMatchState,
  dealOneCard,
  executePlay,
  finalizeDeclarationAndGiveKitty,
  getAvailableDeclarations,
  startNewHand,
} from "../engine/rules.js";
import {
  chooseDeclaration,
  chooseKittyBurialAsync,
  choosePlay,
  choosePlayAsync,
  getSeatDifficulty,
} from "../ai/bot.js";
import { STRINGS, t } from "../i18n/strings.js";
import { unlockAudio, playCardSound, playPointsSound, playFanfare, stopSounds, audioDebug } from "./sound.js";

const STORAGE_KEY = "shengji_solo_save_v1";
const LANG_KEY = "shengji_solo_lang_v1";
const FAST_MODE = new URLSearchParams(window.location.search).get("fast") === "1";

let lang = localStorage.getItem(LANG_KEY) || "zh";
const SETTINGS_KEY = "shengji_solo_settings_v1";

function normalizeSettings(settings = {}) {
  const s = { ...createMatchState().settings, ...settings };
  if (!settings || settings.preferencesVersion !== 3) {
    s.dealSpeed = "slow";
  }
  if (!["slow", "medium", "fast"].includes(s.dealSpeed)) s.dealSpeed = "slow";
  s.allowThrows = s.allowThrows !== false;
  s.sound = s.sound !== false;
  s.preferencesVersion = 3;
  return s;
}

function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch (_) {}
}

function initialSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) return normalizeSettings(JSON.parse(raw));
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved) return normalizeSettings(JSON.parse(saved).settings || {});
  } catch (_) {}
  return normalizeSettings();
}

function soundEnabled() {
  return state.settings.sound !== false;
}

function clearCelebrations() {
  document.querySelectorAll(".score-celebration").forEach((node) => node.remove());
}

function celebratePoints(points, kitty = false) {
  const node = document.createElement("div");
  node.className = "score-celebration";
  node.setAttribute("role", "status");
  node.style.top = "0";
  const label = document.createElement("strong");
  label.textContent = "+" + points + (lang === "zh" ? " 分" : " pts");
  node.appendChild(label);
  if (kitty) {
    const sub = document.createElement("small");
    sub.textContent = lang === "zh" ? "抠底得分" : "Kitty points";
    node.appendChild(sub);
  }
  for (let i = 0; i < 6; i++) {
    const spark = document.createElement("span");
    spark.className = "sparkle";
    spark.textContent = "✦";
    spark.style.setProperty("--angle", (i * 60) + "deg");
    node.appendChild(spark);
  }
  el("trumpBar").appendChild(node);
  setTimeout(() => node.remove(), 1500);
}

function playMoveEffects(res) {
  if (!res.ok) return;
  const enabled = soundEnabled();
  playCardSound(enabled, res.playEntry.cards.length);
  if (!res.trickComplete) return;
  const trick = res.completedTrick;
  const scored = trick.winnerSeat % 2 === 0 && trick.points > 0;
  if (scored) {
    playPointsSound(enabled);
    celebratePoints(trick.points);
  }
  if (res.handComplete) {
    const o = res.outcome;
    // Kitty bonus is only awarded to defenders.
    const kittyScored = o.defenderTeam === 0 && o.kittyBonusPoints > 0;
    if (kittyScored) {
      if (!scored) playPointsSound(enabled);
      celebratePoints(o.kittyBonusPoints, true);
    }
    if (o.winningTeam === 0) {
      playFanfare(enabled, scored || kittyScored ? 1.05 : 0.2);
    }
  }
}

let state = createMatchState({ difficulty: "normal" });
state.settings = initialSettings();
let selectedIds = new Set();
let statusText = "";
let errorTimer = null;
let runToken = 0;
let displayedTrickPlays = null; // Completed trick remains until the player continues
let pendingContinue = null;
const BOT_PLAY_DELAY = 800;

function canContinueDirectly() {
  return state.phase === "playing" && state.hand && state.hand.currentTurn === 0 &&
    state.hand.currentTrick.length === 0;
}

function isPlayerTurn() {
  return state.phase === "playing" && state.hand && state.hand.currentTurn === 0 &&
    (!displayedTrickPlays || canContinueDirectly());
}

function cancelPendingContinue() {
  if (pendingContinue) {
    const pending = pendingContinue;
    pendingContinue = null;
    pending.resolve(false);
  }
}

function waitForContinue(token) {
  cancelPendingContinue();
  displayedTrickPlays = state.hand.lastTrick.plays;
  state.awaitingTrickContinue = true;
  saveState();
  const promise = new Promise((resolve) => {
    pendingContinue = { token, resolve };
  });
  renderAll();
  return promise;
}

function continueTrick() {
  if (!pendingContinue || pendingContinue.token !== runToken) return;
  const pending = pendingContinue;
  pendingContinue = null;
  displayedTrickPlays = null;
  state.awaitingTrickContinue = false;
  saveState();
  pending.resolve(true);
}

async function reviewCompletedTrick(token) {
  const continued = await waitForContinue(token);
  if (!continued || token !== runToken) return false;
  if (state.phase === "hand_summary" || state.phase === "match_over") {
    renderAll();
    openHandSummaryModal();
    return false;
  }
  return true;
}

function completedTrickStatus() {
  const trick = state.hand.lastTrick;
  const trumpedTag = trick.trumped ? t(lang, "statusTrumpedTag") : "";
  const ptsTag = trick.points > 0 ? t(lang, "statusPtsTag", { pts: trick.points }) : "";
  return t(lang, "statusTrickWin", {
    seat: seatName(trick.winnerSeat),
    trumped: trumpedTag,
    pts: ptsTag,
  });
}

// DOM refs
const el = (id) => document.getElementById(id);

async function delay(ms) {
  await new Promise((resolve) => setTimeout(resolve, FAST_MODE ? Math.min(ms, 8) : ms));
  if (manualPause) await waitForManualPause();
}

function saveState() {
  persistSettings();
  try {
    if (state.phase === "idle") return;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (_) {}
}

function loadSavedState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.version === 1 && parsed.hand) return parsed;
  } catch (_) {}
  return null;
}

function clearSavedState() {
  try {
    localStorage.removeItem(STORAGE_KEY);
  } catch (_) {}
}

function suitLabel(suit) {
  if (!suit) return "—";
  if (suit === "NT") return SUIT_NAME.NT[lang];
  if (suit === "TRUMP") return SUIT_NAME.TRUMP[lang];
  return `${SUIT_SYMBOL[suit]}${SUIT_NAME[suit][lang]}`;
}

function suitShort(suit) {
  if (!suit) return "—";
  if (suit === "NT") return lang === "zh" ? "无主" : "NT";
  return SUIT_SYMBOL[suit];
}

function seatName(seat) {
  return STRINGS[lang].seatNames[seat];
}

function showError(msg) {
  const toast = el("errorToast");
  toast.textContent = msg;
  toast.classList.remove("hidden");
  clearTimeout(errorTimer);
  errorTimer = setTimeout(() => toast.classList.add("hidden"), 2800);
}

function clearError() {
  clearTimeout(errorTimer);
  el("errorToast").classList.add("hidden");
}

function setStatus(msg) {
  statusText = msg;
  el("statusBanner").textContent = msg;
}

// ---------------------------------------------------------------------------
// Card DOM rendering
// ---------------------------------------------------------------------------

function cardColorClass(card) {
  if (card.rank === "BJ") return "joker-bj";
  if (card.rank === "SJ") return "joker-sj";
  return card.suit === "H" || card.suit === "D" ? "red" : "black";
}

function renderMiniCard(card, levelRank, trumpSuit) {
  const div = document.createElement("div");
  const trump = levelRank ? isTrump(card, levelRank, trumpSuit) : false;
  div.className = `mini-card ${cardColorClass(card)}${trump ? " is-trump" : ""}`;
  const rText = card.rank === "BJ" ? (lang === "zh" ? "大" : "BJ") : card.rank === "SJ" ? (lang === "zh" ? "小" : "SJ") : card.rank;
  const sText = card.suit === "JOKER" ? (lang === "zh" ? "王" : "★") : SUIT_SYMBOL[card.suit];
  div.innerHTML = `<span class="mc-rank">${rText}</span><span class="mc-suit">${sText}</span>`;
  return div;
}

function renderHandCard(card, levelRank, trumpSuit, isSelected) {
  const btn = document.createElement("button");
  btn.type = "button";
  const trump = isTrump(card, levelRank, trumpSuit);
  const pts = cardPoints(card);
  btn.className = `pcard ${cardColorClass(card)}${trump ? " is-trump" : ""}${pts > 0 ? " is-point" : ""}${isSelected ? " selected" : ""}`;
  btn.dataset.cardId = card.id;
  btn.setAttribute("aria-pressed", isSelected ? "true" : "false");

  const rText = card.rank === "BJ" ? (lang === "zh" ? "大" : "BJ") : card.rank === "SJ" ? (lang === "zh" ? "小" : "SJ") : card.rank;
  const sText = card.suit === "JOKER" ? (lang === "zh" ? "王" : "★") : SUIT_SYMBOL[card.suit];
  const trumpTag = trump ? `<span class="pc-trump-tag">${lang === "zh" ? "主" : "T"}</span>` : "";

  btn.innerHTML = `
    <div class="pc-corner">
      <span class="pc-rank">${rText}</span>
      <span class="pc-suit">${sText}</span>
      ${trumpTag}
    </div>
    <span class="pc-big-suit">${sText}</span>
  `;
  btn.addEventListener("click", () => onToggleCard(card.id));
  return btn;
}

// ---------------------------------------------------------------------------
// Full UI Render
// ---------------------------------------------------------------------------

function renderStaticTexts() {
  document.documentElement.lang = lang === "zh" ? "zh-CN" : "en";
  document.title = lang === "zh" ? "升级单机版 · Sheng Ji Solo" : "Sheng Ji Solo · 升级单机版";
  el("lblTeamUs").textContent = t(lang, "teamUs");
  el("lblTeamThem").textContent = t(lang, "teamThem");
  el("lblDefPts").textContent = t(lang, "defPointsLabel");
  el("btnLastTrick").textContent = t(lang, "btnLastTrick");
  el("btnRules").textContent = t(lang, "btnRules");
  el("btnSettings").textContent = t(lang, "btnSettings");
  el("btnLang").textContent = t(lang, "langToggle");
  el("welcomeTitle").textContent = t(lang, "appTitle");
  el("welcomeSubtitle").textContent = t(lang, "appSubtitle");
  el("welcomeDiffLabel").textContent = t(lang, "settingsGlobalDiff");
  el("btnStartMatch").textContent = t(lang, "btnStartMatch");
  el("btnResumeMatch").textContent = t(lang, "btnResumeMatch");
  el("appFooter").textContent = t(lang, "brandFooter");

  document.querySelectorAll("#welcomeDiffGroup .seg-btn").forEach((b) => {
    b.textContent = STRINGS[lang].diffLabels[b.dataset.diff];
    b.classList.toggle("active", b.dataset.diff === state.settings.difficulty);
  });
}

let declarationToastTimer = null;
let manualPause = null;

function declarerName(seat) {
  return (lang === "zh" ? ["你", "东家", "对家", "西家"] : ["You", "East", "Partner", "West"])[seat];
}

function declarationAnnouncement(d) {
  if (lang === "zh") {
    return declarerName(d.seat) + (d.overcall ? "反主 " : "亮主 ") + suitShort(d.suit);
  }
  return declarerName(d.seat) + (d.overcall ? " overcalled " : " declared ") + suitShort(d.suit);
}

function showDeclarationToast(message) {
  const toast = el("declarationToast");
  toast.textContent = message;
  toast.classList.remove("hidden");
  document.querySelector(".center-zone").classList.add("has-toast");
  clearTimeout(declarationToastTimer);
  declarationToastTimer = setTimeout(clearDeclarationToast, 2200);
}

function clearDeclarationToast() {
  clearTimeout(declarationToastTimer);
  const toast = el("declarationToast");
  if (toast) toast.classList.add("hidden");
  document.querySelector(".center-zone")?.classList.remove("has-toast");
}

function makeDeclarationCards(d) {
  const box = document.createElement("div");
  box.className = "declaration-cards";
  for (const c of d.cards) {
    const card = renderMiniCard(c, state.hand.levelRank, state.hand.trumpSuit);
    card.setAttribute("aria-label", formatCardShort(c, lang));
    box.appendChild(card);
  }
  return box;
}

function inDeclaringPhase() {
  return state.phase === "dealing" || state.phase === "declare_wait";
}

function renderDeclarationInfo() {
  const h = state.hand;
  const active = state.phase !== "idle" && !!h;
  const bar = el("trumpBar");
  bar.classList.toggle("hidden", !active);
  if (!active) {
    clearDeclarationToast();
    return;
  }

  let text;
  if (h.declaration) {
    const who = declarerName(h.declaration.seat);
    text = lang === "zh"
      ? "主：" + suitShort(h.trumpSuit) + " · " + who + "亮"
      : "Trump: " + suitShort(h.trumpSuit) + " · " + who + " declared";
  } else if (h.fallbackFlip) {
    text = lang === "zh"
      ? "主：" + suitShort(h.trumpSuit) + " · 翻底牌定主"
      : "Trump: " + suitShort(h.trumpSuit) + " · flipped from kitty";
  } else {
    text = lang === "zh" ? "主：尚未亮主" : "Trump: not declared yet";
  }
  const indicator = el("trumpIndicator");
  indicator.textContent = (lang === "zh" ? "打 " : "Level ") + h.levelRank + " · " + text;

  const manual = el("btnManualDeclare");
  const declaring = inDeclaringPhase();
  manual.classList.toggle("hidden", !declaring);
  const available = declaring && getAvailableDeclarations(h.hands[0], h.levelRank, h.declaration, 0).length > 0;
  manual.classList.toggle("available", available);
  manual.textContent = lang === "zh" ? "亮主" : "Declare";

  // Show declarations beside their players. During play, keep the winning
  // declaration visible and leave the remaining space for played cards.
  const history = inDeclaringPhase()
    ? (h.declarationHistory || (h.declaration ? [h.declaration] : []))
    : (h.declaration ? [h.declaration] : []);
  for (let s = 0; s < 4; s++) {
    const box = el("decl" + s);
    box.innerHTML = "";
    const d = [...history].reverse().find((item) => item.seat === s);
    box.classList.toggle("hidden", !d);
    el("seat" + s).classList.toggle("has-declaration", !!d);
    if (d) {
      const current = !!h.declaration && h.declaration.seat === s;
      box.classList.toggle("previous", !current);
      const label = document.createElement("span");
      label.className = "declaration-label";
      label.textContent = declarationAnnouncement(d);
      box.appendChild(label);
      box.appendChild(makeDeclarationCards(d));
      if (!current) {
        const previous = document.createElement("span");
        previous.className = "declaration-previous";
        previous.textContent = lang === "zh" ? "已被反主" : "Overcalled";
        // Keep the accessible title without taking another row.
        box.title = previous.textContent;
        box.setAttribute("aria-label", label.textContent + " — " + previous.textContent);
      } else {
        box.removeAttribute("title");
        box.removeAttribute("aria-label");
      }
    }
  }
}

// Fit every played card into its own seat's area while keeping both the rank
// and suit of each upper-left index exposed.
let cardMeasureContext = null;

function sizeTableRows() {
  const grid = el("feltGrid");
  if (!state.hand || state.phase === "idle") return;
  grid.style.removeProperty("grid-template-rows");
  const plays = displayedTrickPlays || state.hand.currentTrick;
  for (let seat = 0; seat < 4; seat++) {
    const entry = plays.find((p) => p.seat === seat);
    const count = entry ? entry.cards.length : 0;
    el("seat" + seat).classList.toggle("large-play", count >= 8);
  }
}

function fitTableCards() {
  sizeTableRows();
  if (!cardMeasureContext) cardMeasureContext = document.createElement("canvas").getContext("2d");
  const measureContext = cardMeasureContext;
  if (state.phase === "idle") return;
  for (let s = 0; s < 4; s++) {
    const slot = el("slot" + s);
    const fan = slot && slot.querySelector(".played-cards");
    if (!fan) continue;
    const cards = [...fan.children];
    const n = cards.length;
    const style = getComputedStyle(slot);
    const W = Math.max(1, slot.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
    const H = Math.max(1, slot.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom));

    let chosen = null;
    for (let font = 16; font >= 8 && !chosen; font--) {
      const cw = Math.max(24, Math.min(40, Math.round(font * 2.65)));
      const heights = [...new Set([
        Math.max(font * 2 + 12, Math.round(cw * 1.30)),
        font * 2 + 9,
      ])];
      measureContext.font = "800 " + font + "px " + getComputedStyle(document.body).fontFamily;
      let textWidth = 0;
      for (const card of cards) {
        for (const index of card.querySelectorAll(".mc-rank, .mc-suit")) {
          textWidth = Math.max(textWidth, measureContext.measureText(index.textContent).width);
        }
      }
      const expose = Math.ceil(textWidth + 8);
      for (const ch of heights) {
        const maxPerRow = W < cw ? 1 : Math.floor((W - cw) / Math.min(expose, cw)) + 1;
        const minRows = Math.ceil(n / Math.max(1, maxPerRow));
        for (let rows = minRows; rows <= Math.max(minRows, Math.min(n, minRows + 3)); rows++) {
          const cols = Math.ceil(n / rows);
          const actualRows = Math.ceil(n / cols);
          const indexHeight = font * 2 + 8;
          let rowStep = ch + 3;
          let height = actualRows * ch + (actualRows - 1) * 3;
          if (height > H && actualRows > 1) {
            rowStep = (H - ch) / (actualRows - 1);
            height = H;
            if (rowStep < indexHeight) continue;
          }
          if (height <= H && cw <= W) {
            const step = cols === 1 ? 0 : Math.min(Math.max(expose, cw * 0.72), (W - cw) / (cols - 1));
            chosen = { font, cw, ch, cols, rows: actualRows, step, rowStep, height };
            break;
          }
        }
        if (chosen) break;
      }
    }

    if (!chosen) {
      // Extremely large throws: reduce the whole fan only after using multiple rows.
      const cols = Math.ceil(Math.sqrt(n * Math.max(1, W / Math.max(1, H)) / 0.76));
      const rows = Math.ceil(n / cols);
      const cw = Math.min(W / (1 + (cols - 1) * 0.62), H / rows / 1.3);
      const ch = cw * 1.3;
      chosen = { font: Math.max(7, Math.floor(cw / 2.85)), cw, ch, cols, rows,
        step: cw * 0.62, rowStep: ch, height: rows * ch };
    }

    const c = chosen;
    const usedCols = Math.min(n, c.cols);
    const width = c.cw + (usedCols - 1) * c.step;
    fan.style.width = width + "px";
    fan.style.height = c.height + "px";
    cards.forEach((card, i) => {
      card.style.width = c.cw + "px";
      card.style.height = c.ch + "px";
      card.style.left = (i % c.cols) * c.step + "px";
      card.style.top = Math.floor(i / c.cols) * c.rowStep + "px";
      card.style.zIndex = String(i + 1);
      card.style.setProperty("--table-font", c.font + "px");
    });
  }
}

function renderAll() {
  renderStaticTexts();

  // HUD levels
  el("valLevelUs").textContent = LEVELS[state.teamLevels[0]];
  el("valLevelThem").textContent = LEVELS[state.teamLevels[1]];

  const h = state.hand;
  const activeDealer = h && h.dealer != null ? h.dealer : state.dealer;
  el("hudTeamUs").classList.toggle("is-dealer", activeDealer != null && activeDealer % 2 === 0);
  el("hudTeamThem").classList.toggle("is-dealer", activeDealer != null && activeDealer % 2 === 1);

  if (h) {
    const tBadge = el("hudTrump");
    const sym = suitShort(h.trumpSuit);
    tBadge.textContent = h.trumpSuit
      ? `${t(lang, "levelLabel")}${h.levelRank} · ${sym}`
      : `${t(lang, "levelLabel")}${h.levelRank}`;
    tBadge.classList.toggle("suit-red", h.trumpSuit === "H" || h.trumpSuit === "D");
    el("valDefPts").textContent = String(h.defenderPoints);
  } else {
    el("hudTrump").textContent = "—";
    el("hudTrump").classList.remove("suit-red");
    el("valDefPts").textContent = "0";
  }
  renderDeclarationInfo();

  // Welcome vs Active Table
  const isIdle = state.phase === "idle";
  el("welcomeOverlay").classList.toggle("hidden", !isIdle);
  el("feltGrid").classList.toggle("hidden", isIdle);
  el("handDock").classList.toggle("hidden", isIdle);

  if (isIdle) {
    const saved = loadSavedState();
    el("btnResumeMatch").classList.toggle("hidden", !saved);
    return;
  }

  // Seat headers & card counts
  for (let s = 0; s < 4; s++) {
    const nameEl = el(`seatName${s}`);
    if (nameEl) nameEl.textContent = lang === "en" ? declarerName(s) : seatName(s);
    const diffEl = el(`seatDiff${s}`);
    if (diffEl) {
      const d = getSeatDifficulty(state.settings, s);
      diffEl.textContent = STRINGS[lang].diffLabels[d];
    }
    const dealerEl = el(`dealer${s}`);
    if (dealerEl) {
      dealerEl.textContent = t(lang, "dealerBadge");
      dealerEl.classList.toggle("hidden", h.dealer !== s);
    }
    const cntEl = el(`cnt${s}`);
    if (cntEl) cntEl.textContent = t(lang, "cardsLeft", { n: h.hands[s].length });

    const seatWrap = el(`seat${s}`);
    if (seatWrap) {
      seatWrap.classList.toggle("is-turn", !displayedTrickPlays && state.phase === "playing" && h.currentTurn === s);
      seatWrap.classList.toggle("is-winner", !!displayedTrickPlays && h.lastTrick.winnerSeat === s);
    }
  }

  // Trick slots
  const activePlays = displayedTrickPlays || h.currentTrick;
  el("southTableName").textContent = lang === "zh" ? "你" : "You";
  for (let s = 0; s < 4; s++) {
    const slot = el("slot" + s);
    slot.innerHTML = "";
    const winner = !!displayedTrickPlays && h.lastTrick.winnerSeat === s;
    slot.classList.toggle("winning-slot", winner);
    const label = el("winnerLabel" + s);
    label.classList.toggle("hidden", !winner);
    label.textContent = lang === "zh" ? "★ 赢" : "★ Won";
    const entry = activePlays.find((p) => p.seat === s);
    if (entry) {
      const cards = document.createElement("div");
      cards.className = "played-cards";
      for (const c of entry.cards) {
        const card = renderMiniCard(c, h.levelRank, h.trumpSuit);
        card.dataset.cardId = c.id;
        card.setAttribute("aria-label", formatCardShort(c, lang));
        cards.appendChild(card);
      }
      slot.appendChild(cards);
    }
  }

  document.querySelector(".south-info").classList.toggle(
    "is-winner", !!displayedTrickPlays && h.lastTrick.winnerSeat === 0
  );
  el("tableArea").classList.toggle("awaiting-continue", !!displayedTrickPlays);
  el("continueControls").classList.toggle("hidden", !displayedTrickPlays);
  if (displayedTrickPlays) {
    statusText = completedTrickStatus();
    el("btnContinue").textContent = lang === "zh" ? "继续" : "Continue";
    el("continueHint").textContent = lang === "zh"
      ? (canContinueDirectly() ? "点击继续，\u200b或直接出牌" : "点击继续")
      : (canContinueDirectly() ? "Tap to continue, or lead now" : "Tap to continue");
  }

  // Status banner
  if (statusText) el("statusBanner").textContent = statusText;
  renderDeclareWindow();

  // Action bar & Hand
  renderActionButtons();
  renderPlayerHand();
  fitTableCards();
}

function renderActionButtons() {
  const wrap = el("actionButtons");
  wrap.innerHTML = "";
  const h = state.hand;
  if (!h) return;

  if (state.phase === "dealing" || state.phase === "declare_wait") {
    return;
  }

  if (state.phase === "bury" && h.dealer === 0) {
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "act-btn";
    clearBtn.textContent = t(lang, "btnClear");
    clearBtn.addEventListener("click", () => {
      selectedIds.clear();
      renderAll();
    });

    const buryBtn = document.createElement("button");
    buryBtn.type = "button";
    buryBtn.className = "act-btn act-primary";
    buryBtn.id = "btnBuryConfirm";
    buryBtn.textContent = t(lang, "btnBury", { n: selectedIds.size });
    buryBtn.disabled = selectedIds.size !== 8;
    buryBtn.addEventListener("click", onPlayerBury);

    wrap.appendChild(clearBtn);
    wrap.appendChild(buryBtn);
    return;
  }

  if (isPlayerTurn()) {
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "act-btn";
    clearBtn.textContent = t(lang, "btnClear");
    clearBtn.disabled = selectedIds.size === 0;
    clearBtn.addEventListener("click", () => {
      selectedIds.clear();
      clearError();
      renderAll();
    });

    const hintBtn = document.createElement("button");
    hintBtn.type = "button";
    hintBtn.className = "act-btn";
    hintBtn.id = "btnHint";
    hintBtn.textContent = t(lang, "btnHint");
    hintBtn.addEventListener("click", onHint);

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "act-btn act-primary";
    playBtn.id = "btnPlayCards";
    playBtn.textContent = t(lang, "btnPlay");
    playBtn.addEventListener("click", onPlayerPlay);

    wrap.appendChild(clearBtn);
    wrap.appendChild(hintBtn);
    wrap.appendChild(playBtn);
  }
}

function renderPlayerHand() {
  const container = el("handRows");
  container.innerHTML = "";
  const h = state.hand;
  if (!h) return;

  const sorted = sortHand(h.hands[0], h.levelRank, h.trumpSuit);
  if (sorted.length === 0) return;

  // Split into 1, 2, or 3 balanced rows for comfortable iPhone touch targets
  const numRows = sorted.length > 25 ? 3 : sorted.length > 12 ? 2 : 1;
  const rows = [];
  const baseSize = Math.ceil(sorted.length / numRows);
  for (let i = 0; i < sorted.length; i += baseSize) {
    rows.push(sorted.slice(i, i + baseSize));
  }

  const availW = Math.min(window.innerWidth, 560) - 20;
  const cardW = 46;

  for (const rowCards of rows) {
    const rowEl = document.createElement("div");
    rowEl.className = "hand-row";
    let overlap = 0;
    if (rowCards.length > 1) {
      const needed = rowCards.length * cardW;
      if (needed > availW) {
        overlap = Math.floor((availW - needed) / (rowCards.length - 1)) - 1;
        overlap = Math.max(overlap, -28); // Never hide rank/suit corner
      } else {
        overlap = -4;
      }
    }
    rowCards.forEach((c, idx) => {
      const cardEl = renderHandCard(c, h.levelRank, h.trumpSuit, selectedIds.has(c.id));
      if (idx > 0) cardEl.style.marginLeft = `${overlap}px`;
      cardEl.style.zIndex = String(idx + 1);
      rowEl.appendChild(cardEl);
    });
    container.appendChild(rowEl);
  }
}

// ---------------------------------------------------------------------------
// Game Flow & Async Loop
// ---------------------------------------------------------------------------

const DEAL_DELAYS = { slow: 140, medium: 90, fast: 45 };
const DECLARE_WINDOW_MS = 5000;
let declareWindow = null;

function declarationKey(opt) {
  return opt.suit + ":" + opt.strength;
}

function declarationLabel(opt) {
  if (opt.kind === "single") return t(lang, "declareSingle", { suit: suitShort(opt.suit) });
  if (opt.kind === "pair") return t(lang, "declarePair", { suit: suitShort(opt.suit) });
  if (opt.kind === "sj_pair") return t(lang, "declareSJ");
  return t(lang, "declareBJ");
}

function playerDeclarations() {
  const h = state.hand;
  return h ? getAvailableDeclarations(h.hands[0], h.levelRank, h.declaration, 0) : [];
}

function announceDeclaration(decl) {
  const d = state.hand.declaration || decl;
  const message = declarationAnnouncement(d);
  setStatus(message);
  showDeclarationToast(message);
}

function cancelDeclareWindow() {
  if (declareWindow) finishDeclareWindow(null);
}

function finishDeclareWindow(choice) {
  const w = declareWindow;
  if (!w) return;
  clearInterval(w.interval);
  declareWindow = null;
  clearDeclarePanel();
  w.resolve(choice);
}

function clearDeclarePanel() {
  const panel = el("declarePanel");
  if (panel) {
    const manual = el("btnManualDeclare");
    if (manual && panel.contains(manual)) {
      document.querySelector(".center-zone").insertBefore(manual, el("errorToast"));
    }
    panel.remove();
  }
  el("tableArea").classList.remove("declaring");
}

function currentDeclarationText() {
  const d = state.hand.declaration;
  if (!d) return lang === "zh" ? "目前还没有人亮主" : "No one has declared yet";
  return t(lang, "statusDeclared", {
    seat: seatName(d.seat),
    suit: suitLabel(d.suit),
    kind: STRINGS[lang].kindLabels[d.kind],
  });
}

function updateDeclareCountdown() {
  const w = declareWindow;
  const node = el("declareCountdown");
  if (!w || !node) return;
  if (w.manual) {
    node.textContent = lang === "zh" ? "已暂停，点选要亮的牌，或取消继续" : "Paused. Tap an option to declare, or cancel to continue";
    return;
  }
  if (w.final) {
    node.textContent = lang === "zh" ? "不限时，等你决定" : "Take your time — no time limit";
  } else {
    const seconds = Math.max(1, Math.ceil(w.remaining / 1000));
    node.textContent = lang === "zh"
      ? "发牌已暂停 · " + seconds + " 秒后继续发牌"
      : "Deal paused · resumes in " + seconds + " s";
    el("declareProgress").style.width = Math.max(0, w.remaining / DECLARE_WINDOW_MS * 100) + "%";
  }
}

function preferredDeclaration(options) {
  const h = state.hand;
  const suggested = chooseDeclaration(state, 0, "hard");
  if (suggested) {
    const found = options.findIndex((o) => declarationKey(o) === declarationKey(suggested));
    if (found >= 0) return found;
  }
  let best = 0;
  let bestScore = -Infinity;
  options.forEach((o, i) => {
    const length = h.hands[0].filter((c) => c.suit === o.suit).length;
    // Prefer a simple declaration in the longest suit, while allowing a pair to overcall.
    const score = o.suit === "NT" ? 0 : length * 10 - o.strength;
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

function renderDeclareWindow() {
  const w = declareWindow;
  if (!w) {
    clearDeclarePanel();
    return;
  }
  clearDeclarePanel();
  const panel = document.createElement("div");
  panel.id = "declarePanel";
  panel.className = "declare-panel";
  panel.setAttribute("role", "group");
  panel.setAttribute("aria-labelledby", "declareTitle");

  const title = document.createElement("h2");
  title.id = "declareTitle";
  const overcall = !!state.hand.declaration;
  title.textContent = w.final
    ? (lang === "zh" ? "发牌结束：最后一次亮主机会" : "Deal complete: final chance to declare")
    : overcall
      ? (lang === "zh" ? "你可以反主" : "You can overcall")
      : (lang === "zh" ? "你可以亮主" : "You can declare trump");
  const heading = document.createElement("div");
  heading.className = "declare-heading";
  if (w.manual) title.textContent = lang === "zh" ? "选择要亮的牌" : "Choose a declaration";
  heading.appendChild(title);
  heading.appendChild(el("btnManualDeclare"));
  panel.appendChild(heading);

  const current = document.createElement("div");
  current.className = "declare-current";
  const d = state.hand.declaration;
  const description = document.createElement("span");
  description.textContent = d
    ? declarationAnnouncement(d) + " · " + (lang === "zh" ? "打 " : "Level ") + state.hand.levelRank
    : currentDeclarationText() + " · " + (lang === "zh" ? "打 " : "Level ") + state.hand.levelRank;
  current.appendChild(description);
  if (d) current.appendChild(makeDeclarationCards(d));
  panel.appendChild(current);

  const options = document.createElement("div");
  options.className = "declare-options";
  w.options.forEach((opt, i) => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "declare-option" + (i === w.selected ? " active" : "");
    b.setAttribute("aria-pressed", i === w.selected ? "true" : "false");
    b.dataset.declaration = declarationKey(opt);
    b.textContent = declarationLabel(opt);
    b.addEventListener("click", () => {
      if (declareWindow !== w) return;
      if (w.manual) {
        finishDeclareWindow({ type: "declare", option: opt });
        return;
      }
      w.selected = i;
      options.querySelectorAll("button").forEach((button, j) => {
        button.classList.toggle("active", j === i);
        button.setAttribute("aria-pressed", j === i ? "true" : "false");
      });
      confirm.textContent = lang === "zh" ? "亮主" : "Declare";
      confirm.setAttribute("aria-label", (lang === "zh" ? "亮主：" : "Declare: ") + declarationLabel(opt));
    });
    options.appendChild(b);
  });
  panel.appendChild(options);

  const countdown = document.createElement("div");
  countdown.id = "declareCountdown";
  countdown.className = "declare-countdown";
  panel.appendChild(countdown);
  if (!w.final && !w.manual) {
    const track = document.createElement("div");
    track.className = "declare-progress";
    const bar = document.createElement("div");
    bar.id = "declareProgress";
    track.appendChild(bar);
    panel.appendChild(track);
  }

  const buttons = document.createElement("div");
  buttons.className = "declare-buttons";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.id = "btnDeclareConfirm";
  confirm.className = "act-btn act-declare";
  confirm.textContent = lang === "zh" ? "亮主" : "Declare";
  confirm.setAttribute("aria-label", (lang === "zh" ? "亮主：" : "Declare: ") + declarationLabel(w.options[w.selected]));
  confirm.addEventListener("click", () => {
    if (declareWindow === w) finishDeclareWindow({ type: "declare", option: w.options[w.selected] });
  });

  const pass = document.createElement("button");
  pass.type = "button";
  pass.id = w.final ? "btnSkipDeclare" : "btnDeclarePass";
  pass.className = "act-btn declare-pass";
  pass.textContent = lang === "zh" ? "不亮" : "Pass";
  pass.addEventListener("click", () => {
    if (declareWindow === w) finishDeclareWindow({ type: "pass" });
  });
  if (w.manual) {
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.id = "btnDeclareCancel";
    cancel.className = "act-btn declare-pass";
    cancel.textContent = lang === "zh" ? "取消" : "Cancel";
    cancel.addEventListener("click", () => {
      if (declareWindow !== w) return;
      if (w.switched && w.final) {
        w.manual = false;
        w.switched = false;
        renderDeclareWindow();
      } else {
        finishDeclareWindow({ type: "cancel" });
      }
    });
    buttons.classList.add("single-action");
    buttons.appendChild(cancel);
  } else {
    buttons.appendChild(confirm);
    buttons.appendChild(pass);
  }
  panel.appendChild(buttons);
  el("tableArea").classList.add("declaring");
  el("tableArea").appendChild(panel);
  updateDeclareCountdown();
}

async function waitForManualPause() {
  while (manualPause) await manualPause;
}

function openManualDeclaration() {
  if (!inDeclaringPhase() || !state.hand) return;
  const options = playerDeclarations();
  if (!options.length) {
    showError(lang === "zh" ? "现在没有可亮的牌" : "Nothing to declare yet");
    return;
  }
  clearError();
  if (declareWindow) {
    declareWindow.switched = declareWindow.switched || !declareWindow.manual;
    declareWindow.manual = true;
    declareWindow.options = options;
    declareWindow.selected = preferredDeclaration(options);
    renderDeclareWindow();
    return;
  }

  const token = runToken;
  const h = state.hand;
  const previousPending = h.pendingDeclaration || null;
  let release;
  manualPause = new Promise((resolve) => { release = resolve; });
  const final = state.phase === "declare_wait";
  h.pendingDeclaration = final ? "final" : "deal";

  const choicePromise = new Promise((resolve) => {
    declareWindow = {
      token, options, final, resolve, manual: true,
      selected: preferredDeclaration(options),
      remaining: DECLARE_WINDOW_MS,
      last: Date.now(),
      interval: null,
    };
  });
  saveState();
  renderAll();

  choicePromise.then((choice) => {
    if (token === runToken && state.hand === h && choice) {
      h.pendingDeclaration = previousPending;
      if (choice.type === "declare") {
        const res = applyDeclaration(state, choice.option);
        if (res.ok) announceDeclaration(choice.option);
      }
      h.seenDeclarations = [...new Set([...(h.seenDeclarations || []), ...options.map(declarationKey)])];
      if (choice.type === "declare") {
        h.seenDeclarations = [...new Set([...h.seenDeclarations, ...playerDeclarations().map(declarationKey)])];
      }
      saveState();
    }
    manualPause = null;
    release();
    if (token === runToken) renderAll();
  });
}

async function askPlayerDeclaration(token, final = false) {
  if (manualPause) await waitForManualPause();
  if (token !== runToken) return false;
  const options = playerDeclarations();
  if (!options.length) return false;
  const h = state.hand;
  h.seenDeclarations = [...new Set([...(h.seenDeclarations || []), ...options.map(declarationKey)])];
  h.pendingDeclaration = final ? "final" : "deal";
  saveState();

  const choice = await new Promise((resolve) => {
    const w = {
      token, options, final, resolve,
      selected: preferredDeclaration(options),
      remaining: DECLARE_WINDOW_MS,
      last: Date.now(),
      interval: null,
    };
    declareWindow = w;
    if (!final) {
      w.interval = setInterval(() => {
        if (declareWindow !== w) return;
        const now = Date.now();
        const elapsed = now - w.last;
        w.last = now;
        if (token !== runToken) {
          finishDeclareWindow(null);
          return;
        }
        // Freeze the countdown while reading settings/rules or while the app is hidden.
        if (!w.manual && !document.hidden && el("modalBackdrop").classList.contains("hidden")) {
          w.remaining -= elapsed;
        }
        if (w.remaining <= 0) finishDeclareWindow({ type: "timeout" });
        else updateDeclareCountdown();
      }, 100);
    }
    renderAll();
  });

  if (token !== runToken || !choice) return false;
  h.pendingDeclaration = null;
  if (choice.type === "declare") {
    const res = applyDeclaration(state, choice.option);
    if (res.ok) announceDeclaration(choice.option);
  }
  // Don't immediately prompt again just because the player declared a single
  // and could strengthen it. A later draw can still offer a new option.
  h.seenDeclarations = [...new Set([...(h.seenDeclarations || []), ...playerDeclarations().map(declarationKey)])];
  saveState();
  renderAll();
  return true;
}

function botDeclaration(seat) {
  const diff = getSeatDifficulty(state.settings, seat);
  return chooseDeclaration(state, seat, diff);
}

async function applyBotDeclaration(token, seat, deferred = false) {
  if (manualPause) await waitForManualPause();
  if (token !== runToken) return false;
  const decl = botDeclaration(seat);
  if (!decl) return true;
  const res = applyDeclaration(state, decl);
  if (!res.ok) return true;
  announceDeclaration(decl);
  renderAll();
  saveState();

  // A bot's new declaration can create a response opportunity. Let Judy answer
  // before any further card is dealt or another bot declares.
  const after = playerDeclarations();
  if (after.length) {
    const h = state.hand;
    h.seenDeclarations = (h.seenDeclarations || []).filter(
      (key) => !after.some((o) => declarationKey(o) === key)
    );
    if (deferred) {
      h.pendingDeclaration = "final";
      saveState();
    } else {
      await delay(250);
      if (token !== runToken) return false;
      await askPlayerDeclaration(token, false);
    }
  }
  return token === runToken;
}

async function beginNewHand() {
  const token = ++runToken;
  cancelPendingContinue();
  cancelDeclareWindow();
  clearCelebrations();
  clearDeclarationToast();
  state.awaitingTrickContinue = false;
  selectedIds.clear();
  displayedTrickPlays = null;
  clearError();

  state = startNewHand(state);
  state.hand.seenDeclarations = [];
  setStatus(t(lang, "statusDealing", { n: 0 }));
  saveState();
  renderAll();
  await runDeal(token, true);
}

async function runDeal(token, fresh = false) {
  const h = state.hand;
  if (!fresh && h.dealIndex < 100) {
    // Restore an unanswered decision, or check for a card dealt just before closing.
    if (h.pendingDeclaration || playerDeclarations().some((o) => !(h.seenDeclarations || []).includes(declarationKey(o)))) {
      await askPlayerDeclaration(token, false);
      if (token !== runToken) return;
    }
  }

  // If closed between dealing a card and the recipient bot's turn, process it now.
  if (!fresh && h.botDeclarationPending != null && h.dealIndex < 100) {
    const seat = h.botDeclarationPending;
    h.botDeclarationPending = null;
    if (!await applyBotDeclaration(token, seat)) return;
  }

  while (h.dealIndex < 100) {
    if (manualPause) await waitForManualPause();
    if (token !== runToken) return;
    const { seat } = dealOneCard(state);
    const lastCard = h.dealIndex >= 100;
    h.botDeclarationPending = seat !== 0 ? seat : null;

    if (!h.declaration) {
      setStatus(t(lang, "statusDealing", { n: h.hands[0].length }));
    }

    if (!lastCard) {
      const options = playerDeclarations();
      const seen = h.seenDeclarations || [];
      if (options.some((o) => !seen.includes(declarationKey(o)))) {
        renderAll();
        await askPlayerDeclaration(token, false);
        if (token !== runToken) return;
      }
      if (seat !== 0) {
        h.botDeclarationPending = null;
        if (!await applyBotDeclaration(token, seat)) return;
      }
    }

    if (seat === 0 || h.dealIndex % 4 === 0 || lastCard) renderAll();
    if (h.dealIndex % 4 === 0 || lastCard) saveState();
    const speed = DEAL_DELAYS[state.settings.dealSpeed] || DEAL_DELAYS.slow;
    await delay(speed);
  }
  if (token !== runToken) return;
  await finishDeclarations(token);
}

async function finishDeclarations(token) {
  if (manualPause) await waitForManualPause();
  if (token !== runToken) return;
  const h = state.hand;
  state.phase = "declare_wait";
  saveState();
  renderAll();

  // Judy always gets an untimed final decision before the bots finalize.
  if (h.pendingDeclaration === "final" || !h.finalDeclarationDone) {
    if (playerDeclarations().length) {
      await askPlayerDeclaration(token, true);
      if (token !== runToken) return;
    }
    h.finalDeclarationDone = true;
    h.pendingDeclaration = null;
    saveState();
  }

  const seats = [1, 2, 3];
  let start = h.finalBotIndex || 0;
  for (let i = start; i < seats.length; i++) {
    if (token !== runToken) return;
    h.finalBotIndex = i + 1;
    if (!await applyBotDeclaration(token, seats[i], true)) return;
    if (h.pendingDeclaration === "final") {
      await askPlayerDeclaration(token, true);
      if (token !== runToken) return;
    }
  }
  // Restore if the page was closed during a response window after the last bot.
  if (h.pendingDeclaration === "final") {
    await askPlayerDeclaration(token, true);
    if (token !== runToken) return;
  }
  h.botDeclarationPending = null;
  if (token === runToken) await proceedToKitty(token);
}

async function proceedToKitty(token) {
  if (manualPause) await waitForManualPause();
  if (token !== runToken) return;
  finalizeDeclarationAndGiveKitty(state);
  const h = state.hand;

  if (h.fallbackFlip) {
    setStatus(
      t(lang, "statusFallback", {
        card: formatCardShort(h.fallbackFlip.flippedCard, lang),
        suit: suitLabel(h.fallbackFlip.trumpSuit),
      })
    );
    renderAll();
    await delay(1100);
    if (token !== runToken) return;
  }

  saveState();

  if (h.dealer === 0) {
    selectedIds.clear();
    setStatus(t(lang, "statusBuryYou", { n: 0 }));
    renderAll();
  } else {
    setStatus(t(lang, "statusBuryBot", { seat: seatName(h.dealer) }));
    renderAll();
    await delay(650);
    if (token !== runToken) return;
    const diff = getSeatDifficulty(state.settings, h.dealer);
    const buried = await chooseKittyBurialAsync(state, h.dealer, diff, Math.random, { budgetMs: 40, chunkMs: 8 });
    if (token !== runToken) return;
    applyKittyBurial(state, buried);
    saveState();
    await advanceTurnLoop(token);
  }
}

function onToggleCard(cardId) {
  const h = state.hand;
  if (!h) return;
  if (state.phase === "bury" && h.dealer === 0) {
    if (selectedIds.has(cardId)) selectedIds.delete(cardId);
    else if (selectedIds.size < 8) selectedIds.add(cardId);
    setStatus(t(lang, "statusBuryYou", { n: selectedIds.size }));
    renderAll();
    return;
  }
  if (isPlayerTurn()) {
    if (selectedIds.has(cardId)) selectedIds.delete(cardId);
    else selectedIds.add(cardId);
    clearError();
    renderAll();
  }
}

async function onPlayerBury() {
  const h = state.hand;
  if (!h || state.phase !== "bury" || h.dealer !== 0) return;
  const chosen = h.hands[0].filter((c) => selectedIds.has(c.id));
  const res = applyKittyBurial(state, chosen);
  if (!res.ok) return;
  selectedIds.clear();
  saveState();
  const token = ++runToken;
  await advanceTurnLoop(token);
}

function onHint() {
  const h = state.hand;
  if (!h || state.phase !== "playing" || h.currentTurn !== 0) return;
  // Synchronous Hard suggestion (measured well under the phone budget), so the
  // selection is applied before the player can tap Play.
  const suggestion = choosePlay(state, 0, "hard", Math.random, { budgetMs: 40 });
  if (suggestion && suggestion.length > 0) {
    selectedIds = new Set(suggestion.map((c) => c.id));
    clearError();
    renderAll();
  }
}

async function onPlayerPlay() {
  const h = state.hand;
  if (!h || !isPlayerTurn()) return;
  const chosen = h.hands[0].filter((c) => selectedIds.has(c.id));
  const res = executePlay(state, 0, chosen);
  playMoveEffects(res);
  if (!res.ok) {
    const params = { ...(res.reasonParams || {}) };
    if (params.suit) params.suit = suitLabel(params.suit);
    showError(t(lang, res.reasonKey, params));
    return;
  }
  selectedIds.clear();
  clearError();
  cancelPendingContinue();
  displayedTrickPlays = null;
  state.awaitingTrickContinue = false;
  const token = ++runToken;
  await handlePostPlay(res, token);
}

async function handlePostPlay(res, token) {
  if (token !== runToken) return;
  if (res.trickComplete) {
    const continued = await reviewCompletedTrick(token);
    if (!continued || token !== runToken) return;
  } else {
    saveState();
  }
  await advanceTurnLoop(token);
}

async function advanceTurnLoop(token) {
  while (state.phase === "playing") {
    if (token !== runToken) return;
    const h = state.hand;
    const turn = h.currentTurn;

    if (turn === 0) {
      if (h.currentTrick.length === 0) {
        setStatus(state.settings.allowThrows === false
          ? (lang === "zh" ? "轮到你首出（可出单张、对子或拖拉机）" : "Your lead (single, pair, or tractor)")
          : t(lang, "statusYourTurnLead"));
      } else {
        setStatus(t(lang, "statusYourTurnFollow", { n: h.currentTrick[0].cards.length }));
      }
      renderAll();
      return; // Wait for player interaction
    }

    setStatus(t(lang, "statusBotTurn", { seat: seatName(turn) }));
    renderAll();
    await delay(BOT_PLAY_DELAY);
    if (token !== runToken) return;

    const diff = getSeatDifficulty(state.settings, turn);
    const cards = await choosePlayAsync(state, turn, diff, Math.random, { budgetMs: 35, chunkMs: 8 });
    if (token !== runToken) return;
    const res = executePlay(state, turn, cards);
    playMoveEffects(res);
    if (!res.ok) {
      console.error("Unexpected bot play error:", res);
      return;
    }

    const played = formatCardsInline(res.playEntry.cards, lang);
    if (res.throwFailed) {
      setStatus(t(lang, "statusThrowFailed", { seat: seatName(turn), cards: played }));
    } else if (!res.trickComplete) {
      setStatus(lang === "zh" ? seatName(turn) + " 出了 " + played : seatName(turn) + " played " + played);
    }
    renderAll();
    saveState();

    if (res.throwFailed) {
      await delay(1000);
      if (token !== runToken) return;
    }

    if (res.trickComplete) {
      const continued = await reviewCompletedTrick(token);
      if (!continued) return;
    }
  }
}

// ---------------------------------------------------------------------------
// Modals (Last Trick, Rules, Settings, Hand Summary)
// ---------------------------------------------------------------------------

function openModal(title, bodyNode) {
  el("modalTitle").textContent = title;
  const body = el("modalBody");
  body.innerHTML = "";
  body.appendChild(bodyNode);
  el("modalBackdrop").classList.remove("hidden");
}

function closeModal() {
  el("modalBackdrop").classList.add("hidden");
}

function openLastTrickModal() {
  const wrap = document.createElement("div");
  const h = state.hand;
  if (!h || !h.lastTrick) {
    wrap.innerHTML = `<p>${t(lang, "lastTrickEmpty")}</p>`;
    openModal(t(lang, "lastTrickTitle"), wrap);
    return;
  }
  const lt = h.lastTrick;
  const header = document.createElement("p");
  header.style.color = "#f4cb67";
  header.style.fontWeight = "700";
  header.style.marginTop = "0";
  header.textContent = t(lang, "lastTrickWinner", {
    seat: seatName(lt.winnerSeat),
    pts: lt.points,
  });
  wrap.appendChild(header);

  for (const p of lt.plays) {
    const row = document.createElement("div");
    row.className = "trick-hist-row";
    const lbl = document.createElement("span");
    lbl.textContent = seatName(p.seat) + (p.seat === lt.winnerSeat ? " ★" : "");
    const cardsBox = document.createElement("div");
    cardsBox.className = "trick-hist-cards";
    for (const c of p.cards) cardsBox.appendChild(renderMiniCard(c, h.levelRank, h.trumpSuit));
    row.appendChild(lbl);
    row.appendChild(cardsBox);
    wrap.appendChild(row);
  }
  openModal(t(lang, "lastTrickTitle"), wrap);
}

function openRulesModal() {
  const wrap = document.createElement("div");
  for (const sec of STRINGS[lang].rulesBody) {
    const div = document.createElement("div");
    div.className = "modal-section";
    div.innerHTML = `<h3>${sec.h}</h3><p>${sec.p}</p>`;
    wrap.appendChild(div);
  }
  const current = document.createElement("div");
  current.className = "modal-section";
  const heading = document.createElement("h3");
  heading.textContent = lang === "zh" ? "当前甩牌设置" : "Current throwing setting";
  const text = document.createElement("p");
  const allowed = state.settings.allowThrows !== false;
  text.textContent = lang === "zh"
    ? (allowed ? "允许甩牌。" : "不允许甩牌：所有玩家首出只能出单张、对子或拖拉机。") + "可在设置中更改。"
    : (allowed ? "Throws are allowed. " : "No throws: every player must lead a single, pair, or tractor. ") + "You can change this in Settings.";
  current.appendChild(heading);
  current.appendChild(text);
  wrap.appendChild(current);
  const declare = document.createElement("div");
  declare.className = "modal-section";
  const dh = document.createElement("h3");
  dh.textContent = lang === "zh" ? "亮主时间" : "Time to declare";
  const dp = document.createElement("p");
  dp.textContent = lang === "zh"
    ? "你获得新的亮主或反主机会时，发牌会暂停 5 秒。发牌结束后，如果你还能亮主，会等待你做出最后决定。"
    : "When you gain a new chance to declare or overcall, the deal pauses for 5 seconds. After the deal, if you can still declare, the game waits for your final decision.";
  declare.appendChild(dh);
  declare.appendChild(dp);
  wrap.appendChild(declare);
  openModal(t(lang, "rulesTitle"), wrap);
}

function addChoiceSetting(wrap, title, key, choices, current, note) {
  const group = document.createElement("div");
  group.className = "setting-group";
  const label = document.createElement("span");
  label.className = "setting-label";
  label.id = "setting-" + key;
  label.textContent = title;
  group.appendChild(label);
  const seg = document.createElement("div");
  seg.className = "seg-group";
  seg.setAttribute("role", "radiogroup");
  seg.setAttribute("aria-labelledby", label.id);
  for (const choice of choices) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(choice.value === current));
    b.dataset.setting = key;
    b.dataset.value = String(choice.value);
    b.className = "seg-btn" + (choice.value === current ? " active" : "");
    b.textContent = choice.label;
    b.addEventListener("click", () => {
      state.settings[key] = choice.value;
      if (key === "sound") {
        if (choice.value) {
          unlockAudio();
          playCardSound(true);
        } else {
          stopSounds();
        }
      }
      saveState();
      if (key === "allowThrows" && state.phase === "playing" && state.hand.currentTurn === 0 &&
          state.hand.currentTrick.length === 0 && !displayedTrickPlays) {
        setStatus(state.settings.allowThrows === false
          ? (lang === "zh" ? "轮到你首出（可出单张、对子或拖拉机）" : "Your lead (single, pair, or tractor)")
          : t(lang, "statusYourTurnLead"));
      }
      renderAll();
      openSettingsModal();
    });
    seg.appendChild(b);
  }
  group.appendChild(seg);
  const help = document.createElement("p");
  help.className = "setting-note";
  help.textContent = note;
  group.appendChild(help);
  wrap.appendChild(group);
}

function openSettingsModal() {
  const wrap = document.createElement("div");

  // Global difficulty
  const g1 = document.createElement("div");
  g1.className = "setting-group";
  g1.innerHTML = `<span class="setting-label">${t(lang, "settingsGlobalDiff")}</span>`;
  const seg1 = document.createElement("div");
  seg1.className = "seg-group";
  for (const d of ["easy", "normal", "hard"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-btn" + (!state.settings.perSeatDifficulty && state.settings.difficulty === d ? " active" : "");
    b.textContent = STRINGS[lang].diffLabels[d];
    b.addEventListener("click", () => {
      state.settings.difficulty = d;
      state.settings.perSeatDifficulty = null;
      saveState();
      renderAll();
      openSettingsModal();
    });
    seg1.appendChild(b);
  }
  g1.appendChild(seg1);
  wrap.appendChild(g1);

  // Per-seat difficulty
  const g2 = document.createElement("div");
  g2.className = "setting-group";
  g2.innerHTML = `<span class="setting-label">${t(lang, "settingsPerSeat")}</span>`;
  for (const seat of [2, 1, 3]) {
    const row = document.createElement("div");
    row.className = "per-seat-row";
    const nameSpan = document.createElement("span");
    nameSpan.textContent = seatName(seat);
    const seg = document.createElement("div");
    seg.className = "seg-group";
    const curD = getSeatDifficulty(state.settings, seat);
    for (const d of ["easy", "normal", "hard"]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "seg-btn" + (curD === d ? " active" : "");
      b.textContent = STRINGS[lang].diffLabels[d];
      b.addEventListener("click", () => {
        if (!state.settings.perSeatDifficulty) {
          state.settings.perSeatDifficulty = {
            1: state.settings.difficulty,
            2: state.settings.difficulty,
            3: state.settings.difficulty,
          };
        }
        state.settings.perSeatDifficulty[seat] = d;
        saveState();
        renderAll();
        openSettingsModal();
      });
      seg.appendChild(b);
    }
    row.appendChild(nameSpan);
    row.appendChild(seg);
    g2.appendChild(row);
  }
  wrap.appendChild(g2);

  // Deal speed
  const g3 = document.createElement("div");
  g3.className = "setting-group";
  g3.innerHTML = `<span class="setting-label">${t(lang, "settingsDealSpeed")}</span>`;
  const seg3 = document.createElement("div");
  seg3.className = "seg-group";
  for (const sp of ["slow", "medium", "fast"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "seg-btn" + (state.settings.dealSpeed === sp ? " active" : "");
    b.textContent = STRINGS[lang].speedLabels[sp];
    b.addEventListener("click", () => {
      state.settings.dealSpeed = sp;
      saveState();
      openSettingsModal();
    });
    seg3.appendChild(b);
  }
  g3.appendChild(seg3);
  wrap.appendChild(g3);

  addChoiceSetting(
    wrap,
    lang === "zh" ? "甩牌规则" : "Throwing rule",
    "allowThrows",
    [
      { value: true, label: lang === "zh" ? "允许甩牌" : "Allow throws" },
      { value: false, label: lang === "zh" ? "不允许甩牌" : "No throws" },
    ],
    state.settings.allowThrows !== false,
    lang === "zh" ? "不允许甩牌时，所有玩家首出只能出单张、对子或拖拉机。" : "With no throws, every player must lead a single, pair, or tractor."
  );

  addChoiceSetting(
    wrap,
    lang === "zh" ? "音效" : "Sound",
    "sound",
    [
      { value: true, label: lang === "zh" ? "开" : "On" },
      { value: false, label: lang === "zh" ? "关" : "Off" },
    ],
    soundEnabled(),
    lang === "zh" ? "iPhone 开启静音模式时，可能会听不到音效。" : "An iPhone in silent mode may mute these sounds."
  );

  // Reset match
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "danger-btn";
  resetBtn.textContent = t(lang, "settingsResetMatch");
  resetBtn.addEventListener("click", () => {
    runToken++;
    cancelPendingContinue();
    cancelDeclareWindow();
    clearSavedState();
    const keepSettings = { ...state.settings };
    state = createMatchState(keepSettings);
    state.settings = keepSettings;
    closeModal();
    beginNewHand();
  });
  wrap.appendChild(resetBtn);

  const foot = document.createElement("p");
  foot.style.textAlign = "center";
  foot.style.fontSize = "11px";
  foot.style.color = "#b7cfc2";
  foot.style.marginTop = "14px";
  foot.textContent = t(lang, "brandFooter");
  wrap.appendChild(foot);

  openModal(t(lang, "settingsTitle"), wrap);
}

function openHandSummaryModal() {
  const h = state.hand;
  if (!h || !h.outcome) return;
  const o = h.outcome;
  const wrap = document.createElement("div");

  const isMatchOver = state.phase === "match_over";
  const title = isMatchOver
    ? o.matchWinnerTeam === 0
      ? t(lang, "matchOverTitleUs")
      : t(lang, "matchOverTitleThem")
    : t(lang, "summaryTitle", { n: h.roundNumber });

  const resultP = document.createElement("p");
  resultP.style.fontSize = "15px";
  resultP.style.fontWeight = "800";
  resultP.style.color = "#f4cb67";
  resultP.style.marginTop = "0";
  if (o.dealerRetains) {
    resultP.textContent = t(lang, "summaryResultDealer", { g: o.levelsGained });
  } else {
    const up = o.levelsGained > 0 ? t(lang, "summaryDefUp", { g: o.levelsGained }) : "";
    resultP.textContent = t(lang, "summaryResultDefenders", { up });
  }
  wrap.appendChild(resultP);

  const addRow = (k, v) => {
    const r = document.createElement("div");
    r.className = "summary-row";
    r.innerHTML = `<span>${k}</span><strong>${v}</strong>`;
    wrap.appendChild(r);
  };

  addRow(t(lang, "summaryTrickPts"), `${o.defenderTrickPoints}`);
  if (o.defendersWonLast) {
    addRow(t(lang, "summaryKittyBonus", { mult: o.kittyMultiplier }), `+${o.kittyBonusPoints}`);
  } else {
    addRow(t(lang, "summaryKittySafe"), "0");
  }
  addRow(t(lang, "summaryTotalDef"), `${o.totalDefenderPoints}`);
  addRow(
    t(lang, "teamUs"),
    `${LEVELS[o.oldLevels[0]]} → ${LEVELS[o.newLevels[0]]}`
  );
  addRow(
    t(lang, "teamThem"),
    `${LEVELS[o.oldLevels[1]]} → ${LEVELS[o.newLevels[1]]}`
  );
  if (!isMatchOver) {
    addRow(t(lang, "summaryNextDealer", { seat: "" }).replace(":", "").replace("：", ""), seatName(o.nextDealer));
  }

  // Kitty reveal
  const kSec = document.createElement("div");
  kSec.className = "modal-section";
  kSec.style.marginTop = "12px";
  kSec.innerHTML = `<h3>${t(lang, "summaryKittyReveal", { pts: o.kittyRawPoints })}</h3>`;
  const kRow = document.createElement("div");
  kRow.className = "kitty-row";
  for (const c of h.kitty) {
    kRow.appendChild(renderMiniCard(c, h.levelRank, h.trumpSuit));
  }
  kSec.appendChild(kRow);
  wrap.appendChild(kSec);

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "primary-btn";
  nextBtn.id = "btnNextHand";
  nextBtn.textContent = isMatchOver ? t(lang, "btnNewMatch") : t(lang, "btnNextHand");
  nextBtn.addEventListener("click", () => {
    closeModal();
    if (isMatchOver) {
      clearSavedState();
      const keepSettings = { ...state.settings };
      state = createMatchState(keepSettings);
      state.settings = keepSettings;
    }
    beginNewHand();
  });
  wrap.appendChild(nextBtn);

  openModal(title, wrap);
}

// ---------------------------------------------------------------------------
// Wire events & init
// ---------------------------------------------------------------------------

el("btnLang").addEventListener("click", () => {
  lang = lang === "zh" ? "en" : "zh";
  localStorage.setItem(LANG_KEY, lang);
  renderAll();
});

el("btnLastTrick").addEventListener("click", openLastTrickModal);
el("tableArea").addEventListener("click", (event) => {
  if (event.target === el("tableArea") || el("feltGrid").contains(event.target)) {
    if (el("modalBackdrop").classList.contains("hidden")) continueTrick();
  }
});
el("btnRules").addEventListener("click", openRulesModal);
el("btnSettings").addEventListener("click", openSettingsModal);
el("modalClose").addEventListener("click", closeModal);
el("modalBackdrop").addEventListener("click", (e) => {
  if (e.target === el("modalBackdrop")) closeModal();
});

document.querySelectorAll("#welcomeDiffGroup .seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.settings.difficulty = btn.dataset.diff;
    state.settings.perSeatDifficulty = null;
    renderAll();
  });
});

el("btnStartMatch").addEventListener("click", () => {
  persistSettings();
  clearSavedState();
  const keepSettings = { ...state.settings };
  state = createMatchState(keepSettings);
  state.settings = keepSettings;
  beginNewHand();
});

el("btnResumeMatch").addEventListener("click", async () => {
  const saved = loadSavedState();
  if (!saved) return;
  cancelPendingContinue();
  state = saved;
  state.settings = initialSettings();
  selectedIds.clear();
  displayedTrickPlays = null;
  renderAll();
  const token = ++runToken;
  if (state.phase === "dealing" || state.phase === "declare_wait") {
    await runDeal(token, false);
  } else if (state.awaitingTrickContinue && state.hand.lastTrick) {
    const continued = await reviewCompletedTrick(token);
    if (continued && token === runToken) await advanceTurnLoop(token);
  } else if (state.phase === "bury" && state.hand.dealer !== 0) {
    await proceedToKitty(token);
  } else if (state.phase === "playing") {
    await advanceTurnLoop(token);
  } else if (state.phase === "hand_summary" || state.phase === "match_over") {
    openHandSummaryModal();
  }
});

// Track the visible viewport as Safari's address and bottom toolbars change.
function syncVisibleViewport() {
  const vv = window.visualViewport;
  if (vv && Math.abs(vv.scale - 1) > 0.01) return;
  const height = vv ? Math.min(window.innerHeight, vv.height) : window.innerHeight;
  const app = el("app");
  app.style.height = Math.round(height) + "px";
  app.style.maxHeight = Math.round(height) + "px";
  app.classList.toggle("short-screen", height <= 720);
  app.classList.toggle("very-short-screen", height <= 600);
}
el("btnManualDeclare").addEventListener("click", (event) => {
  event.stopPropagation();
  openManualDeclaration();
});
window.addEventListener("resize", () => {
  syncVisibleViewport();
  if (state.phase !== "idle") {
    renderPlayerHand();
    fitTableCards();
  }
});
if (window.ResizeObserver) {
  let fitFrame = 0;
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(fitFrame);
    fitFrame = requestAnimationFrame(fitTableCards);
  });
  for (let s = 0; s < 4; s++) observer.observe(el("slot" + s));
}
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncVisibleViewport);
}
syncVisibleViewport();

// Unlock audio synchronously during the first user gesture (required by iOS).
for (const eventName of ["pointerdown", "touchend", "click", "keydown"]) {
  document.addEventListener(eventName, () => {
    if (audioDebug().state !== "running") unlockAudio();
  }, { capture: true, passive: true });
}

// Register Service Worker for offline play
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});
}

// Expose state handle for automated E2E verification
window.ShengJiSolo = {
  getState: () => state,
  getLang: () => lang,
  getAudio: () => audioDebug(),
  isDeclareWindowOpen: () => !!declareWindow,
  isReviewingTrick: () => !!displayedTrickPlays,
};

renderAll();
