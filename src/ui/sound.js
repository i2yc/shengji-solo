// All game sounds are synthesized locally with Web Audio.
let ctx = null;
let master = null;
let noiseBuffer = null;
const counts = { card: 0, points: 0, fanfare: 0 };
const active = new Set();

function ensureContext() {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return null;
  if (!ctx || ctx.state === "closed") {
    ctx = new AC();
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -16;
    compressor.knee.value = 12;
    compressor.ratio.value = 5;
    master = ctx.createGain();
    master.gain.value = 0.9;
    master.connect(compressor);
    compressor.connect(ctx.destination);
    noiseBuffer = ctx.createBuffer(1, Math.floor(ctx.sampleRate * 0.4), ctx.sampleRate);
    const data = noiseBuffer.getChannelData(0);
    for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  }
  return ctx;
}

export function unlockAudio() {
  try {
    const c = ensureContext();
    if (!c) return;
    if (c.state !== "running") c.resume().catch(() => {});
    const silent = c.createBufferSource();
    silent.buffer = c.createBuffer(1, 1, c.sampleRate);
    silent.connect(c.destination);
    silent.start(0);
  } catch (_) {
    // Sound is optional; the game continues if audio is unavailable.
  }
}

function track(source) {
  active.add(source);
  source.onended = () => active.delete(source);
}

function tone(freq, start, duration, volume, type = "sine", endFreq = null) {
  const c = ctx;
  const osc = c.createOscillator();
  const gain = c.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, start);
  if (endFreq) osc.frequency.exponentialRampToValueAtTime(endFreq, start + duration);
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.006);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  osc.connect(gain);
  gain.connect(master);
  track(osc);
  osc.start(start);
  osc.stop(start + duration + 0.02);
}

function noise(start, duration, volume, frequency) {
  const c = ctx;
  const src = c.createBufferSource();
  src.buffer = noiseBuffer;
  const filter = c.createBiquadFilter();
  filter.type = "bandpass";
  filter.frequency.setValueAtTime(frequency, start);
  filter.frequency.exponentialRampToValueAtTime(frequency * 0.55, start + duration);
  filter.Q.value = 0.8;
  const gain = c.createGain();
  gain.gain.setValueAtTime(0.0001, start);
  gain.gain.exponentialRampToValueAtTime(volume, start + 0.012);
  gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  src.connect(filter);
  filter.connect(gain);
  gain.connect(master);
  track(src);
  src.start(start, Math.random() * 0.15);
  src.stop(start + duration + 0.02);
}

function play(kind, enabled, fn) {
  if (!enabled || !ctx) return false;
  try {
    if (ctx.state !== "running") ctx.resume().catch(() => {});
    fn(ctx.currentTime + 0.015);
    counts[kind]++;
    return true;
  } catch (_) {
    return false;
  }
}

export function playCardSound(enabled, count = 1) {
  return play("card", enabled, (now) => {
    noise(now, 0.09 + Math.min(count, 6) * 0.012, 0.16, 1500 + Math.random() * 700);
    tone(180 + Math.random() * 40, now + 0.025, 0.045, 0.035, "sine", 110);
  });
}

export function playPointsSound(enabled) {
  return play("points", enabled, (now) => {
    // Two-note bell chime with metallic overtones.
    [[1046.5, 0], [1568, 0.11]].forEach(([f, offset]) => {
      tone(f, now + offset, 0.65, 0.20);
      tone(f * 2.76, now + offset, 0.28, 0.055);
      tone(f * 2, now + offset, 0.35, 0.045);
    });
    // Several coins clinking into a pocket, ending with a soft thud.
    let offset = 0.27;
    for (let i = 0; i < 6; i++) {
      const f = 2200 + Math.random() * 1500;
      const v = 0.10 + Math.random() * 0.055;
      tone(f, now + offset, 0.12 + Math.random() * 0.08, v);
      tone(f * 1.47, now + offset, 0.10, v * 0.55);
      tone(f * 2.09, now + offset, 0.07, v * 0.25);
      noise(now + offset, 0.025, 0.08, 4000);
      offset += 0.045 + Math.random() * 0.045;
    }
    tone(145, now + offset + 0.02, 0.13, 0.13, "sine", 75);
    noise(now + offset + 0.02, 0.09, 0.10, 500);
  });
}

export function playFanfare(enabled, delaySeconds = 0) {
  return play("fanfare", enabled, (now) => {
    const start = now + delaySeconds;
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      const duration = i === 3 ? 0.65 : 0.18;
      tone(f, start + i * 0.13, duration, 0.15, "triangle");
      tone(f * 2, start + i * 0.13, duration * 0.7, 0.035);
    });
    tone(783.99, start + 0.39, 0.6, 0.08, "triangle");
    tone(659.25, start + 0.39, 0.6, 0.07, "triangle");
  });
}

export function stopSounds() {
  for (const source of active) {
    try { source.stop(); } catch (_) {}
  }
  active.clear();
}

export function audioDebug() {
  return { state: ctx ? ctx.state : "none", counts: { ...counts } };
}
