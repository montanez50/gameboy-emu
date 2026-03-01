import { MMU } from './mmu/MMU.js';
import { Bus } from './bus/Bus.js';
import { CPU } from './cpu/CPU.js';
import { PPU, PALETTES } from './ppu/PPU.js';
import { Timer } from './timer/Timer.js';
import { Joypad } from './joypad/Joypad.js';
import { APU } from './apu/APU.js';

// ─── System constants ───────────────────────────────────────────
const CLOCK_SPEED    = 4_194_304;
const FPS            = 59.7275;
const CYCLES_PER_FRAME = Math.floor(CLOCK_SPEED / FPS);
const BATTERY_SAVE_INTERVAL = 60; // save every N frames (~1 second)

// ─── Bootstrap components ───────────────────────────────────────
const mmu    = new MMU();
const bus    = new Bus(mmu);
const cpu    = new CPU(bus);
const ppu    = new PPU(bus);
const timer  = new Timer();
const joypad = new Joypad();
const apu    = new APU();

bus.ppu    = ppu;
bus.timer  = timer;
bus.joypad = joypad;
bus.apu    = apu;

// ─── Canvas setup ───────────────────────────────────────────────
const canvas = document.getElementById('screen');
const ctx = canvas.getContext('2d');
ctx.imageSmoothingEnabled = false;

const offscreen = document.createElement('canvas');
offscreen.width = 160;
offscreen.height = 144;
const offCtx = offscreen.getContext('2d');
const imageData = offCtx.createImageData(160, 144);

const statusEl = document.getElementById('status');
const ledDot = document.getElementById('led-dot');

// ─── Audio toggle ───────────────────────────────────────────────
const audioBtn = document.getElementById('audio-btn');
let audioEnabled = false;

if (audioBtn) {
  audioBtn.addEventListener('click', () => {
    if (!audioEnabled) {
      apu.init();
      apu.resume();
      audioEnabled = true;
      audioBtn.textContent = 'SONIDO: ON';
    } else {
      audioEnabled = false;
      audioBtn.textContent = 'SONIDO: OFF';
    }
  });
}

// ─── Emulator state ─────────────────────────────────────────────
let romLoaded = false;
let frameCount = 0;
let paused = false;
let fastForward = false;
let animFrameId = null;

// ─── ROM loading (shared) ───────────────────────────────────────

function loadROMBuffer(buffer, fileName, fileSize) {
  mmu.reset();
  mmu.loadROM(buffer);
  cpu.reset();
  cpu.debug = false;
  ppu.reset();
  timer.reset();
  joypad.reset();
  apu.reset();
  romLoaded = true;
  paused = false;
  frameCount = 0;
  updatePauseUI();
  if (ledDot) ledDot.classList.add('on');
  statusEl.textContent = `ROM: ${fileName} (${(fileSize / 1024).toFixed(1)} KB)`;
  console.log(`ROM loaded: ${fileName}`);

  // Cancel any existing loop and start fresh
  if (animFrameId) cancelAnimationFrame(animFrameId);
  animFrameId = requestAnimationFrame(frame);
}

// ─── File input ─────────────────────────────────────────────────

document.getElementById('rom-input').addEventListener('change', (e) => {
  const file = e.target.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => loadROMBuffer(reader.result, file.name, file.size);
  reader.readAsArrayBuffer(file);
});

// ─── Drag & drop ────────────────────────────────────────────────

const screenWrap = document.getElementById('screen-wrap');

['dragenter', 'dragover'].forEach((evt) => {
  screenWrap.addEventListener(evt, (e) => {
    e.preventDefault();
    screenWrap.classList.add('dragover');
  });
});

['dragleave', 'drop'].forEach((evt) => {
  screenWrap.addEventListener(evt, () => {
    screenWrap.classList.remove('dragover');
  });
});

screenWrap.addEventListener('drop', (e) => {
  e.preventDefault();
  const file = e.dataTransfer.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => loadROMBuffer(reader.result, file.name, file.size);
  reader.readAsArrayBuffer(file);
});

// Also allow dropping anywhere on the page
document.body.addEventListener('dragover', (e) => e.preventDefault());
document.body.addEventListener('drop', (e) => {
  e.preventDefault();
  screenWrap.classList.remove('dragover');
  const file = e.dataTransfer.files[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = () => loadROMBuffer(reader.result, file.name, file.size);
  reader.readAsArrayBuffer(file);
});

// ─── Pause ──────────────────────────────────────────────────────

const pauseBtn = document.getElementById('pause-btn');
const pauseOverlay = document.getElementById('pause-overlay');

function togglePause() {
  if (!romLoaded) return;
  paused = !paused;
  updatePauseUI();

  if (!paused) {
    animFrameId = requestAnimationFrame(frame);
  }
}

function updatePauseUI() {
  if (pauseBtn) pauseBtn.textContent = paused ? 'REANUDAR' : 'PAUSA';
  if (pauseOverlay) pauseOverlay.classList.toggle('visible', paused);
}

if (pauseBtn) {
  pauseBtn.addEventListener('click', togglePause);
}

// ─── Fast forward ───────────────────────────────────────────────

const speedBadge = document.getElementById('speed-badge');
const FF_MULTIPLIER = 4;

const ffBtn = document.getElementById('ff-btn');

function setFastForward(on) {
  fastForward = on;
  if (speedBadge) speedBadge.classList.toggle('visible', on);
  if (ffBtn) ffBtn.style.background = on ? '#a0c020' : '';
}

if (ffBtn) {
  ffBtn.addEventListener('mousedown', () => setFastForward(true));
  ffBtn.addEventListener('mouseup', () => setFastForward(false));
  ffBtn.addEventListener('mouseleave', () => setFastForward(false));
  ffBtn.addEventListener('touchstart', (e) => { e.preventDefault(); setFastForward(true); }, { passive: false });
  ffBtn.addEventListener('touchend', (e) => { e.preventDefault(); setFastForward(false); }, { passive: false });
  ffBtn.addEventListener('touchcancel', () => setFastForward(false));
}

// ─── Fullscreen ─────────────────────────────────────────────────

const fullscreenBtn = document.getElementById('fullscreen-btn');

function toggleFullscreen() {
  if (!document.fullscreenElement) {
    (screenWrap || canvas).requestFullscreen().catch(() => {});
  } else {
    document.exitFullscreen();
  }
}

if (fullscreenBtn) {
  fullscreenBtn.addEventListener('click', toggleFullscreen);
}

// ─── Save states ────────────────────────────────────────────────

function saveState(slot = 0) {
  if (!romLoaded) return;

  const state = {
    cpu: cpu.exportState(),
    mmu: mmu.exportState(),
    ppu: ppu.exportState(),
    timer: timer.exportState(),
  };

  const key = mmu._stateKey(slot);
  try {
    localStorage.setItem(key, JSON.stringify(state));
    showNotification(`State saved (slot ${slot})`);
    console.log(`Save state → slot ${slot}`);
  } catch (e) {
    console.warn('Failed to save state:', e);
    showNotification('Save failed!');
  }
}

function loadState(slot = 0) {
  if (!romLoaded) return;

  const key = mmu._stateKey(slot);
  try {
    const raw = localStorage.getItem(key);
    if (!raw) {
      showNotification(`No save in slot ${slot}`);
      return;
    }
    const state = JSON.parse(raw);
    cpu.importState(state.cpu);
    mmu.importState(state.mmu);
    ppu.importState(state.ppu);
    timer.importState(state.timer);
    showNotification(`State loaded (slot ${slot})`);
    console.log(`Load state ← slot ${slot}`);
  } catch (e) {
    console.warn('Failed to load state:', e);
    showNotification('Load failed!');
  }
}

// ─── Notification overlay ───────────────────────────────────────

function showNotification(text) {
  statusEl.textContent = text;
  setTimeout(() => {
    if (romLoaded && statusEl.textContent === text) {
      statusEl.textContent = `${mmu.romTitle || 'ROM loaded'}`;
    }
  }, 2000);
}

// ─── Palette selector ───────────────────────────────────────────

const paletteSelect = document.getElementById('palette-select');
if (paletteSelect) {
  paletteSelect.addEventListener('change', () => {
    ppu.setPalette(paletteSelect.value);
  });
}

// ─── Touch gamepad ──────────────────────────────────────────────

const TOUCH_MAP = {
  up: 'up', down: 'down', left: 'left', right: 'right',
  a: 'a', b: 'b', start: 'start', select: 'select',
};

document.querySelectorAll('[data-btn]').forEach((el) => {
  const btn = TOUCH_MAP[el.dataset.btn];
  if (!btn) return;

  const press = (e) => {
    e.preventDefault();
    joypad[btn] = true;
    el.classList.add('pressed');
  };

  const release = (e) => {
    e.preventDefault();
    joypad[btn] = false;
    el.classList.remove('pressed');
  };

  el.addEventListener('touchstart', press, { passive: false });
  el.addEventListener('touchend', release, { passive: false });
  el.addEventListener('touchcancel', release, { passive: false });

  el.addEventListener('mousedown', press);
  el.addEventListener('mouseup', release);
  el.addEventListener('mouseleave', release);
});

// ─── Keyboard shortcuts ─────────────────────────────────────────

window.addEventListener('keydown', (e) => {
  if (e.key === 'F5') {
    e.preventDefault();
    saveState(0);
  } else if (e.key === 'F8') {
    e.preventDefault();
    loadState(0);
  } else if (e.key === ' ') {
    e.preventDefault();
    togglePause();
  } else if (e.key === 'Tab') {
    e.preventDefault();
    setFastForward(true);
  } else if (e.key === 'f' || e.key === 'F') {
    // Only fullscreen if not typing in an input
    if (e.target.tagName !== 'INPUT' && e.target.tagName !== 'SELECT') {
      toggleFullscreen();
    }
  }
});

window.addEventListener('keyup', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    setFastForward(false);
  }
});

// ─── Main loop ──────────────────────────────────────────────────
function frame() {
  if (!romLoaded || paused) return;

  const framesToRun = fastForward ? FF_MULTIPLIER : 1;

  for (let f = 0; f < framesToRun; f++) {
    let cyclesThisFrame = 0;

    while (cyclesThisFrame < CYCLES_PER_FRAME) {
      const ticks = cpu.step();

      timer.tick(ticks);
      if (timer.interruptRequested) {
        timer.interruptRequested = false;
        cpu.requestInterrupt(CPU.INT_TIMER);
      }

      ppu.tick(ticks);

      if (audioEnabled && !fastForward) {
        apu.tick(ticks);
      }

      cyclesThisFrame += ticks;
    }

    frameCount++;
    if (frameCount % BATTERY_SAVE_INTERVAL === 0) {
      mmu.saveBattery();
    }
  }

  imageData.data.set(ppu.framebuffer);
  offCtx.putImageData(imageData, 0, 0);
  ctx.drawImage(offscreen, 0, 0, canvas.width, canvas.height);

  animFrameId = requestAnimationFrame(frame);
}
