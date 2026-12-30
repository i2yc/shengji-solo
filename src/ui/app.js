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
  chooseKittyBurial,
  choosePlay,
  getSeatDifficulty,
} from "../ai/bot.js";
import { STRINGS, t } from "../i18n/strings.js";

const STORAGE_KEY = "shengji_solo_save_v1";
const LANG_KEY = "shengji_solo_lang_v1";
const FAST_MODE = new URLSearchParams(window.location.search).get("fast") === "1";

let lang = localStorage.getItem(LANG_KEY) || "zh";
let state = createMatchState({ difficulty: "normal" });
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

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, FAST_MODE ? Math.min(ms, 8) : ms));
}

function saveState() {
  try {
    if (state.phase === "idle" || state.phase === "dealing") return;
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
    if (nameEl) nameEl.textContent = seatName(s);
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
  for (let s = 0; s < 4; s++) {
    const slot = el("slot" + s);
    slot.innerHTML = "";
    const winner = !!displayedTrickPlays && h.lastTrick.winnerSeat === s;
    slot.classList.toggle("winning-slot", winner);
    const entry = activePlays.find((p) => p.seat === s);
    if (entry) {
      const cards = document.createElement("div");
      cards.className = "played-cards";
      const maxWidth = (s === 1 || s === 3) ? (Math.min(window.innerWidth, 560) * 0.31 - 14) : Math.min(window.innerWidth, 560) - 40;
      const visible = entry.cards.length > 1 ? Math.min(22, Math.max(3, (maxWidth - 36) / (entry.cards.length - 1))) : 36;
      for (const c of entry.cards) {
        const card = renderMiniCard(c, h.levelRank, h.trumpSuit);
        card.style.setProperty("--played-margin", Math.min(0, visible - 36) + "px");
        cards.appendChild(card);
      }
      slot.appendChild(cards);
      if (winner) {
        const label = document.createElement("span");
        label.className = "winner-label";
        label.textContent = lang === "zh" ? "★ 赢" : "★ Won";
        slot.appendChild(label);
      }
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
      ? (canContinueDirectly() ? "点击继续，或直接出牌" : "点击继续")
      : (canContinueDirectly() ? "Tap to continue, or lead now" : "Tap to continue");
  }

  // Status banner
  if (statusText) el("statusBanner").textContent = statusText;

  // Action bar & Hand
  renderActionButtons();
  renderPlayerHand();
}

function renderActionButtons() {
  const wrap = el("actionButtons");
  wrap.innerHTML = "";
  const h = state.hand;
  if (!h) return;

  if (state.phase === "dealing" || state.phase === "declare_wait") {
    const opts = getAvailableDeclarations(h.hands[0], h.levelRank, h.declaration, 0);
    for (const opt of opts) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "act-btn act-declare";
      if (opt.kind === "single") btn.textContent = t(lang, "declareSingle", { suit: suitShort(opt.suit) });
      else if (opt.kind === "pair") btn.textContent = t(lang, "declarePair", { suit: suitShort(opt.suit) });
      else if (opt.kind === "sj_pair") btn.textContent = t(lang, "declareSJ");
      else btn.textContent = t(lang, "declareBJ");
      btn.addEventListener("click", () => onPlayerDeclare(opt));
      wrap.appendChild(btn);
    }
    if (state.phase === "declare_wait") {
      const skipBtn = document.createElement("button");
      skipBtn.type = "button";
      skipBtn.className = "act-btn act-primary";
      skipBtn.id = "btnSkipDeclare";
      skipBtn.textContent = t(lang, "btnSkipDeclare");
      skipBtn.addEventListener("click", onSkipDeclare);
      wrap.appendChild(skipBtn);
    }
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

async function beginNewHand() {
  const token = ++runToken;
  cancelPendingContinue();
  state.awaitingTrickContinue = false;
  selectedIds.clear();
  displayedTrickPlays = null;
  clearError();

  state = startNewHand(state);
  setStatus(t(lang, "statusDealing", { n: 0 }));
  renderAll();

  const cardDelay = state.settings.dealSpeed === "fast" ? 20 : 52;

  for (let i = 0; i < 100; i++) {
    if (token !== runToken) return;
    const { seat } = dealOneCard(state);

    // Bots consider declaring during the deal
    if (seat !== 0) {
      const diff = getSeatDifficulty(state.settings, seat);
      const decl = chooseDeclaration(state, seat, diff);
      if (decl) {
        const res = applyDeclaration(state, decl);
        if (res.ok) {
          setStatus(
            t(lang, "statusDeclared", {
              seat: seatName(seat),
              suit: suitLabel(decl.suit),
              kind: STRINGS[lang].kindLabels[decl.kind],
            })
          );
        }
      }
    }

    if (i % 4 === 3 || seat === 0) {
      if (!state.hand.declaration) {
        setStatus(t(lang, "statusDealing", { n: Math.floor((i + 1) / 4) }));
      }
      renderAll();
    }
    await delay(cardDelay);
  }

  if (token !== runToken) return;

  // Bots get one final post-deal declaration check
  for (const seat of [1, 2, 3]) {
    const diff = getSeatDifficulty(state.settings, seat);
    const decl = chooseDeclaration(state, seat, diff);
    if (decl) {
      const res = applyDeclaration(state, decl);
      if (res.ok) {
        setStatus(
          t(lang, "statusDeclared", {
            seat: seatName(seat),
            suit: suitLabel(decl.suit),
            kind: STRINGS[lang].kindLabels[decl.kind],
          })
        );
      }
    }
  }

  // If player has declaration options, pause in declare_wait; otherwise proceed smoothly
  const playerOpts = getAvailableDeclarations(state.hand.hands[0], state.hand.levelRank, state.hand.declaration, 0);
  if (playerOpts.length > 0) {
    state.phase = "declare_wait";
    setStatus(t(lang, "statusDeclareWait"));
    renderAll();
  } else {
    await proceedToKitty(token);
  }
}

function onPlayerDeclare(opt) {
  const res = applyDeclaration(state, opt);
  if (res.ok) {
    setStatus(
      t(lang, "statusDeclared", {
        seat: seatName(0),
        suit: suitLabel(opt.suit),
        kind: STRINGS[lang].kindLabels[opt.kind],
      })
    );
    renderAll();
  }
}

async function onSkipDeclare() {
  const token = ++runToken;
  await proceedToKitty(token);
}

async function proceedToKitty(token) {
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
    const buried = chooseKittyBurial(state, h.dealer, diff);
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
  const suggestion = choosePlay(state, 0, "hard");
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
        setStatus(t(lang, "statusYourTurnLead"));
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
    const cards = choosePlay(state, turn, diff);
    const res = executePlay(state, turn, cards);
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
  openModal(t(lang, "rulesTitle"), wrap);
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
  for (const sp of ["normal", "fast"]) {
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

  // Reset match
  const resetBtn = document.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "danger-btn";
  resetBtn.textContent = t(lang, "settingsResetMatch");
  resetBtn.addEventListener("click", () => {
    runToken++;
    cancelPendingContinue();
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
  selectedIds.clear();
  displayedTrickPlays = null;
  renderAll();
  const token = ++runToken;
  if (state.awaitingTrickContinue && state.hand.lastTrick) {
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
window.addEventListener("resize", () => {
  syncVisibleViewport();
  if (state.phase !== "idle") renderPlayerHand();
});
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncVisibleViewport);
}
syncVisibleViewport();

// Register Service Worker for offline play
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" }).catch(() => {});
}

// Expose state handle for automated E2E verification
window.ShengJiSolo = {
  getState: () => state,
  getLang: () => lang,
  isReviewingTrick: () => !!displayedTrickPlays,
};

renderAll();
