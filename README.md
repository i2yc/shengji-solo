# 升级单机版 · Sheng Ji Solo

A mobile-first, offline-capable single-player Chinese **升级 (Sheng Ji / Tractor / 拖拉机)** card game where you play South with an AI partner (North) against two AI opponents (East & West).

- **Live App**: https://i2yc.github.io/shengji-solo/
- **Brand**: Judy Builds Apps (free, no ads, no accounts, no data collection)

## Features
- Standard two-deck (108-card) 升级 rules: dealing one card at a time with 亮主/反主 (and kitty-flip fallback when nobody declares), 8-card kitty burial, singles/pairs/tractors (including across level ranks, trump level, and jokers), throws (甩牌) with opponent validation & smallest-failed-component penalty, follow-suit & trumping, last-trick kitty multiplier (×2/×4/×8/×16), and full match progression from 2 to A (must play A as dealer to win).
- Three AI difficulty levels (**简单 Easy / 普通 Normal / 困难 Hard**), configurable globally or per seat.
- Saved settings for deal speed (慢/中/快, default slow), throws (允许甩牌/不允许甩牌, default allowed), and synthesized sound effects. Dealing pauses for five seconds when the player gains a declaration option; the final declaration decision waits for the player.
- Persistent 亮主 / Declare button during dealing and the final declaration window opens the player's valid options. Declarations appear beside the declaring player and in a persistent trump indicator.
- Simplified Chinese default with English toggle, iPhone-first touch layout, local save/resume, and offline Service Worker.
- Pure ES-module engine (`src/engine/`) and AI (`src/ai/`) decoupled from the DOM so they can be wrapped in Expo / React Native later.

## Tests & Simulation
```bash
npm test          # Unit tests for rules engine
npm run simulate  # 2,000+ simulated bot-vs-bot hands & 100 full matches to Level A
```

© 2026 Judy Builds Apps
