const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const LED_COUNT = 48;
const STRIP_COUNT = 4;
const LEDS_PER_STRIP = 12;
const REVERSED_STRIPS = [true, false, true, false];
const FRAME_MS = 50;
const WAVE_MS = 3600;
const BRIGHTNESS_MIN = 5;
const BRIGHTNESS_MAX = 100;
const DEFAULT_BRIGHTNESS = 5;

const LOBBY = { from: [255, 255, 255], to: [255, 200, 0] };
const PLAYING = { from: [255, 200, 0], to: [255, 0, 0] };
const PASS_RGB = [255, 230, 140];
const WHITE = [255, 255, 255];
const PIXEL_BUFFER = Array.from({ length: LED_COUNT }, () => [0, 0, 0]);
const BOMB_GREEN = [20, 160, 40];
const BOMB_YELLOW = [255, 170, 0];
const BOMB_RED = [255, 0, 0];
const BOMB_DIM = [36, 0, 0];
const PASS_MS = 480;
const BOOM_MS = 1600;
const FLASH_MS = 500;
const GREEN = [40, 230, 110];
const RED = [255, 36, 48];
const GOLD = [255, 196, 70];
const CORAL = [240, 96, 86];
const TEAL = [32, 206, 186];
const SKY = [150, 196, 255];
const LOBBY_STYLES = ['drift', 'pulse', 'comet', 'bands'];
const LOBBY_HOLD = 'garland';
const LOBBY_TITLES = {
  drift: 'волна',
  pulse: 'дыхание',
  comet: 'комета',
  bands: 'полосы',
  garland: 'гирлянда',
};
const BANDS = [
  [255, 112, 128],
  [255, 206, 70],
  [36, 206, 196],
];
const EKI_RGB = [
  null,
  [255, 206, 110],
  [186, 140, 255],
  [120, 186, 255],
  [255, 150, 176],
  [70, 214, 150],
  [255, 122, 70],
];
const DITHER = [0, 7, 3, 10, 1, 8, 4, 11, 2, 9, 5, 6];

const SETTINGS_PATH = path.join(__dirname, '..', 'data', 'lights.json');
const DRIVER = path.join(__dirname, '..', 'hardware', 'ws2812_spi.py');

function wrap(value) {
  return value - Math.floor(value);
}

function chainIndex(strip, fromBottom) {
  const local = REVERSED_STRIPS[strip] ? LEDS_PER_STRIP - 1 - fromBottom : fromBottom;
  return strip * LEDS_PER_STRIP + local;
}

function writeRgb(index, r, g, b) {
  const slot = PIXEL_BUFFER[index];
  slot[0] = r;
  slot[1] = g;
  slot[2] = b;
}

function writeScaled(index, rgb, gain) {
  writeRgb(
    index,
    Math.max(0, Math.min(255, Math.round(rgb[0] * gain))),
    Math.max(0, Math.min(255, Math.round(rgb[1] * gain))),
    Math.max(0, Math.min(255, Math.round(rgb[2] * gain)))
  );
}

function writeBiased(index, r, g, b, fromBottom) {
  const bias = (DITHER[fromBottom] + 0.5) / DITHER.length - 0.5;
  writeRgb(
    index,
    Math.max(0, Math.min(255, Math.round(r + bias))),
    Math.max(0, Math.min(255, Math.round(g + bias))),
    Math.max(0, Math.min(255, Math.round(b + bias)))
  );
}

function lobe(dist, front, back) {
  if (dist >= -front && dist <= 0) return 0.5 + 0.5 * Math.cos((-dist / front) * Math.PI);
  if (dist > 0 && dist <= back) return 0.5 + 0.5 * Math.cos((dist / back) * Math.PI);
  return 0;
}

function paintStrips(paint) {
  for (let strip = 0; strip < STRIP_COUNT; strip += 1) {
    for (let fromBottom = 0; fromBottom < LEDS_PER_STRIP; fromBottom += 1) {
      paint(chainIndex(strip, fromBottom), fromBottom, strip);
    }
  }
  return PIXEL_BUFFER;
}

function mix(from, to, t) {
  return from.map((channel, index) => Math.round(channel + (to[index] - channel) * t));
}

function bombRgb(tension, now) {
  const level = Math.max(0, Math.min(1, tension));
  if (level < 0.4) return mix(BOMB_GREEN, BOMB_YELLOW, level / 0.4);
  if (level < 0.7) return mix(BOMB_YELLOW, BOMB_RED, (level - 0.4) / 0.3);
  const hot = (level - 0.7) / 0.3;
  const half = Math.round(200 - hot * 120);
  const on = Math.floor(now / half) % 2 === 0;
  return on ? BOMB_RED : BOMB_DIM;
}

function alarmPixels(now, tension, gain) {
  const base = bombRgb(tension, now);
  const blinking = tension >= 0.7;
  const travel = (now % 800) / 800;
  return paintStrips((index, fromBottom) => {
    let level = 1;
    if (!blinking) {
      const along = fromBottom / (LEDS_PER_STRIP - 1);
      const wave = wrap(along - travel);
      level = 0.45 + 0.55 * (0.5 - 0.5 * Math.cos(wave * Math.PI * 2));
    }
    writeScaled(index, base, gain * level);
  });
}

function passPixels(now, effect, gain) {
  const head = ((now - effect.started) / effect.ms) * (LEDS_PER_STRIP + 3);
  return paintStrips((index, fromBottom) => {
    const hot = Math.max(0, 1 - Math.abs(fromBottom - head) / 3);
    writeScaled(index, PASS_RGB, gain * (0.12 + 0.88 * hot));
  });
}

function boomPixels(now, effect, gain) {
  const rgb = now - effect.started < FLASH_MS ? WHITE : BOMB_RED;
  return paintStrips((index) => writeScaled(index, rgb, gain));
}

function gradient(now, from, to, period, gain, down) {
  const travel = (now % period) / period;
  const shift = down ? travel : -travel;
  return paintStrips((index, fromBottom) => {
    const along = fromBottom / (LEDS_PER_STRIP - 1);
    const wave = wrap(along * 0.72 + shift);
    const blend = 0.5 - 0.5 * Math.cos(wave * Math.PI * 2);
    writeRgb(
      index,
      Math.round((from[0] + (to[0] - from[0]) * blend) * gain),
      Math.round((from[1] + (to[1] - from[1]) * blend) * gain),
      Math.round((from[2] + (to[2] - from[2]) * blend) * gain)
    );
  });
}

function breathe(now, period, from, to, gain) {
  const travel = (now % period) / period;
  const blend = 0.5 - 0.5 * Math.cos(travel * Math.PI * 2);
  const level = 0.9 + 0.1 * blend;
  const r = (from[0] + (to[0] - from[0]) * blend) * level * gain;
  const g = (from[1] + (to[1] - from[1]) * blend) * level * gain;
  const b = (from[2] + (to[2] - from[2]) * blend) * level * gain;
  return paintStrips((index, fromBottom) => writeBiased(index, r, g, b, fromBottom));
}

function comet(now, period, gain) {
  const front = 6;
  const back = 9;
  const travel = (now % period) / period;
  const head = -front + travel * (LEDS_PER_STRIP + front + back);
  return paintStrips((index, fromBottom) => {
    const dist = head - fromBottom;
    const hot = lobe(dist, front, back);
    const white = dist <= 0 ? 1 : 0.5 + 0.5 * Math.cos(Math.min(1, dist / back) * Math.PI);
    const r = (GOLD[0] + (WHITE[0] - GOLD[0]) * white) * hot * gain;
    const g = (GOLD[1] + (WHITE[1] - GOLD[1]) * white) * hot * gain;
    const b = (GOLD[2] + (WHITE[2] - GOLD[2]) * white) * hot * gain;
    writeRgb(
      index,
      Math.max(0, Math.min(255, Math.round(r))),
      Math.max(0, Math.min(255, Math.round(g))),
      Math.max(0, Math.min(255, Math.round(b)))
    );
  });
}

function bands(now, period, gain) {
  const shift = ((now % period) / period) * LEDS_PER_STRIP;
  return paintStrips((index, fromBottom) => {
    const pos = wrap((fromBottom - shift) / LEDS_PER_STRIP);
    const scaled = pos * BANDS.length;
    const band = Math.floor(scaled) % BANDS.length;
    const edge = scaled - Math.floor(scaled);
    const soft = edge < 0.18 ? edge / 0.18 : edge > 0.82 ? (1 - edge) / 0.18 : 1;
    writeScaled(index, BANDS[band], gain * (0.45 + 0.55 * soft));
  });
}

function fill(rgb, gain, level) {
  const dim = level == null ? 1 : level;
  return paintStrips((index) => writeScaled(index, rgb, gain * dim));
}

function split(now, lowRgb, highRgb, gain) {
  const level = 0.7 + 0.3 * (0.5 - 0.5 * Math.cos(((now % 2200) / 2200) * Math.PI * 2));
  return paintStrips((index, fromBottom) => {
    writeScaled(index, fromBottom < 6 ? lowRgb : highRgb, gain * level);
  });
}

function countBars(count, gain, now) {
  const n = Number(count);
  const reach = n >= 3 ? 4 : n === 2 ? 8 : LEDS_PER_STRIP;
  const pulse = 0.78 + 0.22 * (0.5 - 0.5 * Math.cos(((now % 700) / 700) * Math.PI * 2));
  return paintStrips((index, fromBottom) => {
    writeScaled(index, WHITE, gain * (fromBottom < reach ? pulse : 0.05));
  });
}

function shot(now, effect, rgb, gain) {
  const span = effect.ms > 0 ? effect.ms : 500;
  const head = ((now - effect.started) / span) * (LEDS_PER_STRIP + 3) - 1;
  return paintStrips((index, fromBottom) => {
    const dist = head - fromBottom;
    const hot = dist >= 0 && dist < 3.2 ? 1 - dist / 3.2 : 0;
    writeScaled(index, rgb, gain * hot);
  });
}

function blinkFill(now, effect, rgb, gain) {
  const on = Math.floor((now - effect.started) / 160) % 2 === 0;
  return fill(rgb, gain, on ? 1 : 0.08);
}

function bloom(now, since, rgb, gain) {
  const t = Math.min(1, (now - since) / 520);
  const reach = t * LEDS_PER_STRIP;
  return paintStrips((index, fromBottom) => {
    writeScaled(index, rgb, gain * (fromBottom < reach ? 1 : 0.1));
  });
}

function blinkHold(now, since, rgb, gain) {
  const age = now - since;
  if (age < 700) return blinkFill(now, { started: since }, rgb, gain);
  return fill(rgb, gain, 0.9);
}

function clockOf(now, detail) {
  const limit = detail && detail.limit > 0 ? detail.limit : 1;
  const ends = detail && detail.endsAt ? detail.endsAt : now + limit;
  const left = Math.max(0, ends - now);
  return {
    left,
    gone: 1 - Math.min(1, left / limit),
  };
}

function climb(now, detail, cool, warm, gain, fromTop) {
  const clock = clockOf(now, detail);
  const gone = clock.gone;
  const rgb = gone < 0.6 ? mix(cool, warm, gone / 0.6) : mix(warm, RED, (gone - 0.6) / 0.4);
  const window = Math.min(5000, (detail.limit > 0 ? detail.limit : 1) * 0.25);
  const hurry = clock.left > 0 && clock.left < window;
  const blink = hurry && Math.floor(now / (clock.left < 2500 ? 110 : 220)) % 2 === 1;
  const reach = gone * (LEDS_PER_STRIP - 1);
  return paintStrips((index, fromBottom) => {
    const pos = fromTop ? LEDS_PER_STRIP - 1 - fromBottom : fromBottom;
    const on = pos <= reach + 0.2;
    let level = on ? 1 : 0.22;
    if (blink) level = on ? 1 : 0;
    writeScaled(index, on ? rgb : cool, gain * level);
  });
}

function celebrate(now, gain, tint) {
  const color = tint || GOLD;
  const head = ((now % 1400) / 1400) * (LEDS_PER_STRIP + 4) - 2;
  return paintStrips((index, fromBottom) => {
    const dist = head - fromBottom;
    const hot = dist >= 0 && dist < 4 ? 1 - dist / 4 : 0;
    if (hot > 0.2) writeScaled(index, hot > 0.72 ? WHITE : color, gain);
    else writeScaled(index, color, gain * 0.34);
  });
}

function bounce(now, rgb, gain) {
  const t = (now % 1800) / 1800;
  const tri = t < 0.5 ? t * 2 : 2 - t * 2;
  const head = tri * (LEDS_PER_STRIP - 1);
  return paintStrips((index, fromBottom) => {
    const dist = Math.abs(fromBottom - head);
    const hot = dist < 2.4 ? 1 - dist / 2.4 : 0;
    writeScaled(index, rgb, gain * Math.max(hot, 0.06));
  });
}

function hash32(value) {
  let n = value >>> 0;
  n = Math.imul(n ^ (n >>> 16), 0x7feb352d);
  n = Math.imul(n ^ (n >>> 15), 0x846ca68b);
  return (n ^ (n >>> 16)) >>> 0;
}

function hsvRgb(h, s, v) {
  const x = h * 6;
  const i = Math.floor(x);
  const f = x - i;
  const p = v * (1 - s);
  const q = v * (1 - f * s);
  const t = v * (1 - (1 - f) * s);
  const m = i % 6;
  const r = m === 0 || m === 5 ? v : m === 1 ? q : m === 2 || m === 3 ? p : t;
  const g = m === 0 ? t : m === 1 || m === 2 ? v : m === 3 ? q : p;
  const b = m === 2 || m === 5 ? p : m === 3 || m === 4 ? v : m === 0 ? q : t;
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function garlandColor(led, slot) {
  const seed = hash32((led + 1) * 374761393 + slot * 668265263);
  return hsvRgb((seed % 360) / 360, 0.92, 1);
}

function garland(now, gain) {
  return paintStrips((index, fromBottom, strip) => {
    const led = strip * LEDS_PER_STRIP + fromBottom;
    const seed = hash32((led + 1) * 2654435761);
    const hold = 1400 + (seed % 1600);
    const age = now + (seed % hold);
    const slot = Math.floor(age / hold);
    const t = (age % hold) / hold;
    const fade = t > 0.78 ? (t - 0.78) / 0.22 : 0;
    const rgb = mix(garlandColor(led, slot), garlandColor(led, slot + 1), fade);
    const period = 700 + (seed % 800);
    const pulse = 0.5 - 0.5 * Math.cos(wrap((now + (seed % period)) / period) * Math.PI * 2);
    writeScaled(index, rgb, gain * (0.32 + 0.68 * pulse));
  });
}

function lobbyStyle(index) {
  return LOBBY_HOLD || LOBBY_STYLES[index] || 'drift';
}

function lobbyPixels(now, index, gain) {
  const style = lobbyStyle(index);
  if (style === 'garland') return garland(now, gain);
  if (style === 'pulse') return breathe(now, 8400, [255, 112, 130], [36, 214, 196], gain);
  if (style === 'comet') return comet(now, 5200, gain);
  if (style === 'bands') return bands(now, 4200, gain);
  return gradient(now, LOBBY.from, LOBBY.to, WAVE_MS, gain, false);
}

function quizPixels(now, detail, gain) {
  const phase = detail.phase;
  if (phase === 'count') return countBars(detail.count, gain, now);
  if (phase === 'ask') return climb(now, detail, SKY, GOLD, gain, false);
  if (phase === 'final') return climb(now, detail, GOLD, RED, gain, false);
  if (phase === 'bet') return climb(now, detail, GOLD, [255, 120, 40], gain, false);
  if (phase === 'reveal' || phase === 'final_reveal') {
    return detail.hit ? bloom(now, detail.since, GREEN, gain) : blinkHold(now, detail.since, RED, gain);
  }
  if (phase === 'mini' || phase === 'mini_intro') return split(now, TEAL, CORAL, gain);
  if (phase === 'mini_board') return fill(detail.hit ? GREEN : GOLD, gain, 0.9);
  if (phase === 'over') return celebrate(now, gain);
  if (phase === 'final_rules' || phase === 'rules') return gradient(now, GOLD, WHITE, WAVE_MS, gain, false);
  if (phase === 'read' || phase === 'gap' || phase === 'choose') return gradient(now, SKY, WHITE, 3200, gain, false);
  return gradient(now, SKY, WHITE, 4000, gain, false);
}

function echoBand(cell, gain) {
  const rowFromTop = Math.max(0, Math.min(2, Math.floor(Number(cell) / 3)));
  const band = 2 - rowFromTop;
  return paintStrips((index, fromBottom) => {
    const row = Math.floor(fromBottom / 4);
    writeScaled(index, WHITE, gain * (row === band ? 1 : 0.05));
  });
}

function echoWinner(now, detail, gain) {
  if (detail.winner === 'left') return bloom(now, detail.since, CORAL, gain);
  if (detail.winner === 'right') return bloom(now, detail.since, TEAL, gain);
  return gradient(now, CORAL, TEAL, 1600, gain, false);
}

function echoPixels(now, detail, gain) {
  const phase = detail.phase;
  if (phase === 'count') return countBars(detail.count, gain, now);
  if (phase === 'show') {
    if (detail.lit == null || detail.lit < 0) return fill(WHITE, gain, 0.06);
    return echoBand(detail.lit, gain);
  }
  if (phase === 'input') return climb(now, detail, TEAL, CORAL, gain, false);
  if (phase === 'wait') return breathe(now, 1800, [90, 60, 30], GOLD, gain);
  if (phase === 'gap') return echoWinner(now, detail, gain);
  if (phase === 'over') {
    if (detail.winner === 'left') return celebrate(now, gain, CORAL);
    if (detail.winner === 'right') return celebrate(now, gain, TEAL);
    return celebrate(now, gain, GOLD);
  }
  if (phase === 'cast') return gradient(now, CORAL, TEAL, 2200, gain, false);
  if (phase === 'rules') return gradient(now, GOLD, WHITE, WAVE_MS, gain, false);
  return split(now, CORAL, TEAL, gain);
}

function holdPips(now, since, face, rgb, gain) {
  const pips = Math.max(1, Math.min(6, face));
  const target = pips * 2;
  const t = Math.min(1, (now - since) / 620);
  const reach = target * t;
  const pulse = t < 1 ? 1 : 0.75 + 0.25 * (0.5 - 0.5 * Math.cos(((now % 1300) / 1300) * Math.PI * 2));
  return paintStrips((index, fromBottom) => {
    writeScaled(index, rgb, gain * (fromBottom + 0.2 < reach ? pulse : 0.07));
  });
}

function ekivokiPixels(now, detail, gain) {
  const dim = detail.away ? gain * 0.4 : gain;
  const face = detail.face || 0;
  const rgb = EKI_RGB[face] || GOLD;
  if (detail.phase === 'over') return celebrate(now, gain);
  if (detail.phase === 'play') return climb(now, detail, rgb, RED, dim, face === 2);
  if (detail.phase === 'read' && face >= 1) return holdPips(now, detail.since, face, rgb, dim);
  return bounce(now, GOLD, dim);
}

function effectPixels(now, effect, gain) {
  if (effect.type === 'pass') return passPixels(now, effect, gain);
  if (effect.type === 'boom') return boomPixels(now, effect, gain);
  if (effect.type === 'good') return shot(now, effect, GREEN, gain);
  if (effect.type === 'bad') return blinkFill(now, effect, RED, gain);
  if (effect.type === 'tick') return shot(now, effect, WHITE, gain);
  return null;
}

function buildFrame(now, mode, brightness, enabled, extra) {
  const gain = enabled ? brightness / 100 : 0;
  const info = extra || {};
  if (!(gain > 0)) return paintStrips((index) => writeRgb(index, 0, 0, 0));
  if (info.effect) {
    const fx = effectPixels(now, info.effect, gain);
    if (fx) return fx;
  }
  if (info.scene === 'bomb') return alarmPixels(now, info.tension || 0, gain);
  if (info.scene === 'quiz' && info.detail) return quizPixels(now, info.detail, gain);
  if (info.scene === 'echo' && info.detail) return echoPixels(now, info.detail, gain);
  if (info.scene === 'ekivoki' && info.detail) return ekivokiPixels(now, info.detail, gain);
  if (mode === 'lobby') return lobbyPixels(now, info.lobby || 0, gain);
  return gradient(now, PLAYING.from, PLAYING.to, WAVE_MS, gain, false);
}

class Lights {
  constructor() {
    this.enabled = true;
    this.brightness = DEFAULT_BRIGHTNESS;
    this.mode = 'lobby';
    this.scene = 'ambient';
    this.tension = 0;
    this.effect = null;
    this.detail = null;
    this.lobby = Math.floor(Math.random() * LOBBY_STYLES.length);
    this.ready = false;
    this.failed = false;
    this.stopping = false;
    this.proc = null;
    this.timer = null;
    this.frameMs = 0;
    this.saveTimer = null;
    this.listener = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      if (typeof raw.enabled === 'boolean') this.enabled = raw.enabled;
      const brightness = Math.round(Number(raw.brightness));
      if (brightness >= BRIGHTNESS_MIN && brightness <= BRIGHTNESS_MAX) {
        this.brightness = brightness;
      }
    } catch (err) {
      this.enabled = true;
      this.brightness = DEFAULT_BRIGHTNESS;
    }
  }

  snapshot() {
    let hardware = 'wait';
    if (this.ready) hardware = 'ok';
    else if (this.failed) hardware = 'off';
    return {
      enabled: this.enabled,
      brightness: this.brightness,
      hardware,
    };
  }

  onChange(listener) {
    this.listener = listener;
  }

  notify() {
    if (this.listener) this.listener(this.snapshot());
  }

  lobbyName() {
    return LOBBY_TITLES[lobbyStyle(this.lobby)] || 'волна';
  }

  spinLobby() {
    if (LOBBY_HOLD) return;
    const count = LOBBY_STYLES.length;
    if (count < 2) return;
    let next = Math.floor(Math.random() * (count - 1));
    if (next >= this.lobby) next += 1;
    this.lobby = next;
  }

  setMode(roundStatus) {
    const next = roundStatus === 'playing' ? 'playing' : 'lobby';
    if (next === 'lobby' && this.mode === 'playing') {
      this.spinLobby();
      console.log('Лобби: ' + this.lobbyName());
    }
    if (next === 'lobby') {
      this.scene = 'ambient';
      this.detail = null;
      this.effect = null;
      this.tension = 0;
    }
    this.mode = next;
    this.arm();
    this.pushFrame();
  }

  present(scene, detail) {
    const prev = this.scene === scene ? this.detail : null;
    const changed = !prev || prev.phase !== detail.phase;
    detail.since = changed ? Date.now() : (prev.since || Date.now());
    this.scene = scene;
    this.detail = detail;
    if (changed) this.effect = null;
    this.arm();
    this.pushFrame();
  }

  quiz(detail) {
    this.present('quiz', detail || {});
  }

  echo(detail) {
    this.present('echo', detail || {});
  }

  ekivoki(detail) {
    this.present('ekivoki', detail || {});
  }

  spark(kind) {
    const ms = kind === 'bad' ? 640 : kind === 'good' ? 560 : kind === 'tick' ? 300 : 0;
    if (!ms) return;
    if (this.effect && kind === 'tick') return;
    this.effect = { type: kind, started: Date.now(), ms };
    this.arm();
    this.pushFrame();
  }

  setBomb(tension) {
    const value = Number(tension);
    this.scene = 'bomb';
    this.tension = Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
    if (this.effect && this.effect.type === 'boom') this.effect = null;
    this.arm();
  }

  clearBomb() {
    this.scene = 'ambient';
    this.tension = 0;
    this.effect = null;
    this.arm();
  }

  playPass() {
    this.effect = { type: 'pass', started: Date.now(), ms: PASS_MS };
    this.arm();
    this.pushFrame();
  }

  playBoom() {
    this.scene = 'bomb';
    this.effect = { type: 'boom', started: Date.now(), ms: BOOM_MS };
    this.arm();
    this.pushFrame();
  }

  frameInterval() {
    if (!this.enabled) return 200;
    if (this.effect || this.scene !== 'ambient') return 40;
    const style = lobbyStyle(this.lobby);
    if (style === 'comet' || style === 'bands' || style === 'pulse' || style === 'garland') return 40;
    return FRAME_MS;
  }

  apply(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    let enabled = this.enabled;
    let brightness = this.brightness;

    if (Object.prototype.hasOwnProperty.call(data, 'enabled')) {
      if (typeof data.enabled !== 'boolean') {
        return { ok: false, error: 'Некорректное состояние подсветки' };
      }
      enabled = data.enabled;
    }

    if (Object.prototype.hasOwnProperty.call(data, 'brightness')) {
      const value = Math.round(Number(data.brightness));
      if (!Number.isFinite(value) || value < BRIGHTNESS_MIN || value > BRIGHTNESS_MAX) {
        return { ok: false, error: 'Яркость от 5 до 100' };
      }
      brightness = value;
    }

    const turnedOn = !this.enabled && enabled;
    const turnedOff = this.enabled && !enabled;
    this.enabled = enabled;
    this.brightness = brightness;
    this.persistSoon();

    if (this.ready && (turnedOn || turnedOff || this.enabled)) {
      if (turnedOff) this.burst(4);
      this.arm();
    }

    this.notify();
    return { ok: true };
  }

  start() {
    if (this.proc || this.stopping) return;
    const proc = spawn('python3', ['-u', DRIVER], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = proc;
    let note = '';

    proc.stdin.on('error', () => {});
    proc.stdout.on('error', () => {});
    proc.stderr.on('data', (chunk) => {
      note = (note + chunk.toString()).trim().slice(-300);
    });
    proc.stdout.on('data', (chunk) => {
      if (this.ready || this.proc !== proc || this.stopping) return;
      if (!chunk.toString().includes('ready')) return;
      this.ready = true;
      this.failed = false;
      this.arm();
      console.log('Подсветка: 48 светодиодов, 4 полосы по 12, GPIO 10 (SPI)');
      if (this.mode === 'lobby' && this.scene === 'ambient') {
        console.log('Лобби: ' + this.lobbyName());
      }
      this.notify();
    });
    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      if (this.stopping) return;
      const reason = err.code === 'ENOENT' ? 'не найден python3' : err.message;
      this.fail(reason);
    });
    proc.on('exit', () => {
      if (this.proc === proc) this.proc = null;
      this.ready = false;
      this.disarm();
      if (this.stopping) return;
      setImmediate(() => {
        if (this.stopping || this.failed) return;
        this.fail(note || 'драйвер ленты остановился');
      });
    });
  }

  stop() {
    this.stopping = true;
    this.disarm();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      this.save();
    }
    const proc = this.proc;
    this.proc = null;
    this.ready = false;
    if (!proc) return;
    const pixels = buildFrame(0, 'lobby', 0, false);
    const line = JSON.stringify({ pixels }) + '\n';
    try {
      if (proc.stdin.writable) {
        proc.stdin.write(line + line + line + line);
        proc.stdin.end();
      }
    } catch (err) {
      proc.kill();
    }
  }

  arm() {
    if (!this.ready) return;
    const ms = this.frameInterval();
    if (this.timer && this.frameMs === ms) return;
    this.disarm();
    this.frameMs = ms;
    this.timer = setInterval(() => this.pushFrame(), ms);
    this.timer.unref();
    this.pushFrame();
  }

  burst(count) {
    for (let i = 0; i < count; i += 1) this.pushFrame();
  }

  disarm() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  pushFrame() {
    const proc = this.proc;
    if (!proc || !proc.stdin.writable || this.stopping) return;
    const now = Date.now();
    let ended = false;
    if (this.effect && now - this.effect.started >= this.effect.ms) {
      this.effect = null;
      ended = true;
    }
    const pixels = buildFrame(now, this.mode, this.brightness, this.enabled, {
      scene: this.scene,
      tension: this.tension,
      effect: this.effect,
      detail: this.detail,
      lobby: this.lobby,
    });
    try {
      proc.stdin.write(JSON.stringify({ pixels }) + '\n');
    } catch (err) {
      this.fail(err.message);
      return;
    }
    if (!ended || !this.timer) return;
    const ms = this.frameInterval();
    if (this.frameMs === ms) return;
    this.disarm();
    this.frameMs = ms;
    this.timer = setInterval(() => this.pushFrame(), ms);
    this.timer.unref();
  }

  fail(reason) {
    if (this.failed || this.stopping) return;
    this.failed = true;
    this.ready = false;
    this.disarm();
    console.log('Подсветка выключена: ' + reason);
    this.notify();
  }

  persistSoon() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 400);
    this.saveTimer.unref();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
      const tmp = SETTINGS_PATH + '.tmp';
      const body = JSON.stringify({
        enabled: this.enabled,
        brightness: this.brightness,
      });
      fs.writeFileSync(tmp, body);
      fs.renameSync(tmp, SETTINGS_PATH);
    } catch (err) {
      console.log('Не сохранилась яркость ленты: ' + err.message);
    }
  }
}

module.exports = {
  Lights,
  buildFrame,
  LED_COUNT,
  BRIGHTNESS_MIN,
  BRIGHTNESS_MAX,
};
