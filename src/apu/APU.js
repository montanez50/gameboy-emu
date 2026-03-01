/**
 * APU — Audio Processing Unit (Game Boy DMG)
 *
 * 4 sound channels mixed into stereo output via Web Audio API.
 *
 * Channel 1: Square wave with frequency sweep  (NR10-NR14)
 * Channel 2: Square wave                       (NR21-NR24)
 * Channel 3: Wave (custom 4-bit waveform)      (NR30-NR34)
 * Channel 4: Noise (LFSR)                      (NR41-NR44)
 *
 * Master control:
 *   NR50 (0xFF24): Master volume / VIN routing
 *   NR51 (0xFF25): Channel panning (L/R)
 *   NR52 (0xFF26): Sound on/off + channel status
 *
 * Wave RAM: 0xFF30-0xFF3F (32 x 4-bit samples = 16 bytes)
 *
 * Timing:
 *   CPU clock:    4,194,304 Hz
 *   Sample rate:  ~44,100 Hz  → 1 sample every ~95.1 T-cycles
 *   Frame seq:    512 Hz (8192 T-cycles) — clocks sweep, length, envelope
 */

const CPU_CLOCK = 4194304;
const SAMPLE_RATE = 44100;
const CYCLES_PER_SAMPLE = CPU_CLOCK / SAMPLE_RATE;
const FRAME_SEQ_RATE = 8192; // T-cycles per frame sequencer step

/** Square wave duty cycle patterns (8 steps each) */
const DUTY_TABLE = [
  [0, 0, 0, 0, 0, 0, 0, 1], // 12.5%
  [1, 0, 0, 0, 0, 0, 0, 1], // 25%
  [1, 0, 0, 0, 0, 1, 1, 1], // 50%
  [0, 1, 1, 1, 1, 1, 1, 0], // 75%
];

export class APU {
  constructor() {
    this.audioCtx = null;
    this.scriptNode = null;
    this.enabled = false;

    // Ring buffer
    this._bufSize = 8192;
    this._bufL = new Float32Array(this._bufSize);
    this._bufR = new Float32Array(this._bufSize);
    this._wPos = 0; // write head (wraps at _bufSize)
    this._rPos = 0; // read head (wraps at _bufSize)
    this._count = 0; // samples currently in buffer
    this._cycleFraction = 0;

    // Frame sequencer
    this._frameSeqCycles = 0;
    this._frameSeqStep = 0;

    // ── Channel 1: Square + Sweep ──
    this.ch1 = {
      sweep: 0, duty: 0, length: 0, envelope: 0, freqLo: 0, freqHi: 0,
      enabled: false, volume: 0, timer: 0, dutyPos: 0, freqTimer: 0,
      shadowFreq: 0, sweepTimer: 0, sweepEnabled: false,
      lengthCounter: 0, envTimer: 0,
    };

    // ── Channel 2: Square ──
    this.ch2 = {
      duty: 0, length: 0, envelope: 0, freqLo: 0, freqHi: 0,
      enabled: false, volume: 0, timer: 0, dutyPos: 0, freqTimer: 0,
      lengthCounter: 0, envTimer: 0,
    };

    // ── Channel 3: Wave ──
    this.ch3 = {
      dacOn: false, length: 0, volume: 0, freqLo: 0, freqHi: 0,
      enabled: false, timer: 0, position: 0, freqTimer: 0,
      lengthCounter: 0,
    };
    this.waveRAM = new Uint8Array(16); // 0xFF30-0xFF3F

    // ── Channel 4: Noise ──
    this.ch4 = {
      length: 0, envelope: 0, poly: 0, control: 0,
      enabled: false, volume: 0, timer: 0, lfsr: 0x7FFF,
      freqTimer: 0, lengthCounter: 0, envTimer: 0,
    };

    // ── Master ──
    this.nr50 = 0; // master volume
    this.nr51 = 0; // panning
    this.nr52 = 0; // sound on/off
  }

  // ═══════════════════════════════════════════════════════════════
  // Audio context init (must be called from user gesture)
  // ═══════════════════════════════════════════════════════════════

  init() {
    if (this.audioCtx) return;

    this.audioCtx = new (window.AudioContext || window.webkitAudioContext)({
      sampleRate: SAMPLE_RATE,
    });

    // ScriptProcessorNode for broad compatibility
    this.scriptNode = this.audioCtx.createScriptProcessor(2048, 0, 2);
    this.scriptNode.onaudioprocess = (e) => this._audioCallback(e);
    this.scriptNode.connect(this.audioCtx.destination);
  }

  resume() {
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume();
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Register read/write
  // ═══════════════════════════════════════════════════════════════

  read(address) {
    switch (address) {
      // Channel 1
      case 0xFF10: return this.ch1.sweep | 0x80;
      case 0xFF11: return (this.ch1.duty << 6) | 0x3F;
      case 0xFF12: return this.ch1.envelope;
      case 0xFF13: return 0xFF; // write-only
      case 0xFF14: return (this.ch1.freqHi & 0x40) | 0xBF;

      // Channel 2
      case 0xFF16: return (this.ch2.duty << 6) | 0x3F;
      case 0xFF17: return this.ch2.envelope;
      case 0xFF18: return 0xFF;
      case 0xFF19: return (this.ch2.freqHi & 0x40) | 0xBF;

      // Channel 3
      case 0xFF1A: return this.ch3.dacOn ? 0xFF : 0x7F;
      case 0xFF1B: return 0xFF;
      case 0xFF1C: return (this.ch3.volume << 5) | 0x9F;
      case 0xFF1D: return 0xFF;
      case 0xFF1E: return (this.ch3.freqHi & 0x40) | 0xBF;

      // Channel 4
      case 0xFF20: return 0xFF;
      case 0xFF21: return this.ch4.envelope;
      case 0xFF22: return this.ch4.poly;
      case 0xFF23: return (this.ch4.control & 0x40) | 0xBF;

      // Master
      case 0xFF24: return this.nr50;
      case 0xFF25: return this.nr51;
      case 0xFF26: {
        let status = this.nr52 & 0x80;
        if (this.ch1.enabled) status |= 0x01;
        if (this.ch2.enabled) status |= 0x02;
        if (this.ch3.enabled) status |= 0x04;
        if (this.ch4.enabled) status |= 0x08;
        return status | 0x70;
      }

      default:
        // Wave RAM
        if (address >= 0xFF30 && address <= 0xFF3F) {
          return this.waveRAM[address - 0xFF30];
        }
        return 0xFF;
    }
  }

  write(address, value) {
    // If sound is off (NR52 bit 7 = 0), only NR52 and wave RAM are writable
    if (!(this.nr52 & 0x80) && address !== 0xFF26 && !(address >= 0xFF30 && address <= 0xFF3F)) {
      return;
    }

    switch (address) {
      // ── Channel 1: Sweep + Square ──
      case 0xFF10: this.ch1.sweep = value & 0x7F; break;
      case 0xFF11:
        this.ch1.duty = (value >> 6) & 0x03;
        this.ch1.lengthCounter = 64 - (value & 0x3F);
        break;
      case 0xFF12:
        this.ch1.envelope = value;
        if ((value & 0xF8) === 0) this.ch1.enabled = false; // DAC off
        break;
      case 0xFF13:
        this.ch1.freqLo = value;
        break;
      case 0xFF14:
        this.ch1.freqHi = value;
        if (value & 0x80) this._triggerCh1();
        break;

      // ── Channel 2: Square ──
      case 0xFF16:
        this.ch2.duty = (value >> 6) & 0x03;
        this.ch2.lengthCounter = 64 - (value & 0x3F);
        break;
      case 0xFF17:
        this.ch2.envelope = value;
        if ((value & 0xF8) === 0) this.ch2.enabled = false;
        break;
      case 0xFF18:
        this.ch2.freqLo = value;
        break;
      case 0xFF19:
        this.ch2.freqHi = value;
        if (value & 0x80) this._triggerCh2();
        break;

      // ── Channel 3: Wave ──
      case 0xFF1A:
        this.ch3.dacOn = (value & 0x80) !== 0;
        if (!this.ch3.dacOn) this.ch3.enabled = false;
        break;
      case 0xFF1B:
        this.ch3.lengthCounter = 256 - value;
        break;
      case 0xFF1C:
        this.ch3.volume = (value >> 5) & 0x03;
        break;
      case 0xFF1D:
        this.ch3.freqLo = value;
        break;
      case 0xFF1E:
        this.ch3.freqHi = value;
        if (value & 0x80) this._triggerCh3();
        break;

      // ── Channel 4: Noise ──
      case 0xFF20:
        this.ch4.lengthCounter = 64 - (value & 0x3F);
        break;
      case 0xFF21:
        this.ch4.envelope = value;
        if ((value & 0xF8) === 0) this.ch4.enabled = false;
        break;
      case 0xFF22:
        this.ch4.poly = value;
        break;
      case 0xFF23:
        this.ch4.control = value;
        if (value & 0x80) this._triggerCh4();
        break;

      // ── Master ──
      case 0xFF24: this.nr50 = value; break;
      case 0xFF25: this.nr51 = value; break;
      case 0xFF26:
        this.nr52 = (this.nr52 & 0x0F) | (value & 0x80);
        if (!(value & 0x80)) this._powerOff();
        break;

      default:
        // Wave RAM
        if (address >= 0xFF30 && address <= 0xFF3F) {
          this.waveRAM[address - 0xFF30] = value;
        }
        break;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Tick (called from main loop with T-cycle count)
  // ═══════════════════════════════════════════════════════════════

  tick(ticks) {
    if (!(this.nr52 & 0x80)) return;

    // Frame sequencer (512 Hz = every 8192 T-cycles)
    this._frameSeqCycles += ticks;
    while (this._frameSeqCycles >= FRAME_SEQ_RATE) {
      this._frameSeqCycles -= FRAME_SEQ_RATE;
      this._clockFrameSequencer();
    }

    // Tick channel frequency timers
    this._tickChannels(ticks);

    // Generate samples
    this._cycleFraction += ticks;
    while (this._cycleFraction >= CYCLES_PER_SAMPLE) {
      this._cycleFraction -= CYCLES_PER_SAMPLE;
      this._generateSample();
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Channel trigger (NRx4 bit 7)
  // ═══════════════════════════════════════════════════════════════

  _triggerCh1() {
    const ch = this.ch1;
    ch.enabled = (ch.envelope & 0xF8) !== 0;
    if (ch.lengthCounter === 0) ch.lengthCounter = 64;
    const freq = ch.freqLo | ((ch.freqHi & 0x07) << 8);
    ch.freqTimer = (2048 - freq) * 4;
    ch.volume = (ch.envelope >> 4) & 0x0F;
    ch.envTimer = ch.envelope & 0x07;
    ch.dutyPos = 0;

    // Sweep
    ch.shadowFreq = freq;
    const sweepPeriod = (ch.sweep >> 4) & 0x07;
    const sweepShift = ch.sweep & 0x07;
    ch.sweepTimer = sweepPeriod || 8;
    ch.sweepEnabled = sweepPeriod > 0 || sweepShift > 0;
    if (sweepShift > 0) this._calcSweep();
  }

  _triggerCh2() {
    const ch = this.ch2;
    ch.enabled = (ch.envelope & 0xF8) !== 0;
    if (ch.lengthCounter === 0) ch.lengthCounter = 64;
    const freq = ch.freqLo | ((ch.freqHi & 0x07) << 8);
    ch.freqTimer = (2048 - freq) * 4;
    ch.volume = (ch.envelope >> 4) & 0x0F;
    ch.envTimer = ch.envelope & 0x07;
    ch.dutyPos = 0;
  }

  _triggerCh3() {
    const ch = this.ch3;
    ch.enabled = ch.dacOn;
    if (ch.lengthCounter === 0) ch.lengthCounter = 256;
    const freq = ch.freqLo | ((ch.freqHi & 0x07) << 8);
    ch.freqTimer = (2048 - freq) * 2;
    ch.position = 0;
  }

  _triggerCh4() {
    const ch = this.ch4;
    ch.enabled = (ch.envelope & 0xF8) !== 0;
    if (ch.lengthCounter === 0) ch.lengthCounter = 64;
    ch.volume = (ch.envelope >> 4) & 0x0F;
    ch.envTimer = ch.envelope & 0x07;
    ch.lfsr = 0x7FFF;
    this._updateCh4Timer();
  }

  // ═══════════════════════════════════════════════════════════════
  // Frame sequencer (clocked at 512 Hz)
  // Step:  0  1  2  3  4  5  6  7
  // Len:   x     x     x     x
  // Env:               x
  // Sweep: x           x
  // ═══════════════════════════════════════════════════════════════

  _clockFrameSequencer() {
    const step = this._frameSeqStep;

    // Length counter (steps 0, 2, 4, 6)
    if ((step & 1) === 0) {
      this._clockLength(this.ch1, this.ch1.freqHi);
      this._clockLength(this.ch2, this.ch2.freqHi);
      this._clockLengthCh3();
      this._clockLength(this.ch4, this.ch4.control);
    }

    // Envelope (step 7)
    if (step === 7) {
      this._clockEnvelope(this.ch1);
      this._clockEnvelope(this.ch2);
      this._clockEnvelope(this.ch4);
    }

    // Sweep (steps 2, 6)
    if (step === 2 || step === 6) {
      this._clockSweep();
    }

    this._frameSeqStep = (step + 1) & 7;
  }

  _clockLength(ch, controlReg) {
    if ((controlReg & 0x40) && ch.lengthCounter > 0) {
      ch.lengthCounter--;
      if (ch.lengthCounter === 0) ch.enabled = false;
    }
  }

  _clockLengthCh3() {
    if ((this.ch3.freqHi & 0x40) && this.ch3.lengthCounter > 0) {
      this.ch3.lengthCounter--;
      if (this.ch3.lengthCounter === 0) this.ch3.enabled = false;
    }
  }

  _clockEnvelope(ch) {
    const period = ch.envelope & 0x07;
    if (period === 0) return;
    if (ch.envTimer > 0) ch.envTimer--;
    if (ch.envTimer === 0) {
      ch.envTimer = period;
      if ((ch.envelope & 0x08) && ch.volume < 15) {
        ch.volume++;
      } else if (!(ch.envelope & 0x08) && ch.volume > 0) {
        ch.volume--;
      }
    }
  }

  _clockSweep() {
    const ch = this.ch1;
    if (!ch.sweepEnabled) return;
    if (ch.sweepTimer > 0) ch.sweepTimer--;
    if (ch.sweepTimer === 0) {
      const period = (ch.sweep >> 4) & 0x07;
      ch.sweepTimer = period || 8;
      if (period > 0) {
        const newFreq = this._calcSweep();
        if (newFreq <= 2047 && (ch.sweep & 0x07) > 0) {
          ch.shadowFreq = newFreq;
          ch.freqLo = newFreq & 0xFF;
          ch.freqHi = (ch.freqHi & 0xF8) | ((newFreq >> 8) & 0x07);
          this._calcSweep(); // overflow check
        }
      }
    }
  }

  _calcSweep() {
    const ch = this.ch1;
    const shift = ch.sweep & 0x07;
    let newFreq = ch.shadowFreq >> shift;
    newFreq = (ch.sweep & 0x08) ? ch.shadowFreq - newFreq : ch.shadowFreq + newFreq;
    if (newFreq > 2047) ch.enabled = false;
    return newFreq;
  }

  // ═══════════════════════════════════════════════════════════════
  // Channel frequency timers
  // ═══════════════════════════════════════════════════════════════

  _tickChannels(ticks) {
    // Channel 1
    if (this.ch1.enabled) {
      this.ch1.timer -= ticks;
      while (this.ch1.timer <= 0) {
        const freq = this.ch1.freqLo | ((this.ch1.freqHi & 0x07) << 8);
        this.ch1.timer += (2048 - freq) * 4;
        this.ch1.dutyPos = (this.ch1.dutyPos + 1) & 7;
      }
    }

    // Channel 2
    if (this.ch2.enabled) {
      this.ch2.timer -= ticks;
      while (this.ch2.timer <= 0) {
        const freq = this.ch2.freqLo | ((this.ch2.freqHi & 0x07) << 8);
        this.ch2.timer += (2048 - freq) * 4;
        this.ch2.dutyPos = (this.ch2.dutyPos + 1) & 7;
      }
    }

    // Channel 3
    if (this.ch3.enabled) {
      this.ch3.timer -= ticks;
      while (this.ch3.timer <= 0) {
        const freq = this.ch3.freqLo | ((this.ch3.freqHi & 0x07) << 8);
        this.ch3.timer += (2048 - freq) * 2;
        this.ch3.position = (this.ch3.position + 1) & 31;
      }
    }

    // Channel 4
    if (this.ch4.enabled) {
      this.ch4.timer -= ticks;
      while (this.ch4.timer <= 0) {
        this._updateCh4Timer();
        this.ch4.timer += this.ch4.freqTimer;
        // Clock LFSR
        const xor = (this.ch4.lfsr & 1) ^ ((this.ch4.lfsr >> 1) & 1);
        this.ch4.lfsr = (this.ch4.lfsr >> 1) | (xor << 14);
        if (this.ch4.poly & 0x08) {
          // 7-bit mode
          this.ch4.lfsr &= ~(1 << 6);
          this.ch4.lfsr |= (xor << 6);
        }
      }
    }
  }

  _updateCh4Timer() {
    const poly = this.ch4.poly;
    const divisor = [8, 16, 32, 48, 64, 80, 96, 112][poly & 0x07];
    const shift = (poly >> 4) & 0x0F;
    this.ch4.freqTimer = divisor << shift;
  }

  // ═══════════════════════════════════════════════════════════════
  // Sample generation
  // ═══════════════════════════════════════════════════════════════

  _generateSample() {
    let left = 0, right = 0;

    // Channel 1 output
    const ch1Out = this.ch1.enabled
      ? DUTY_TABLE[this.ch1.duty][this.ch1.dutyPos] * this.ch1.volume
      : 0;

    // Channel 2 output
    const ch2Out = this.ch2.enabled
      ? DUTY_TABLE[this.ch2.duty][this.ch2.dutyPos] * this.ch2.volume
      : 0;

    // Channel 3 output
    let ch3Out = 0;
    if (this.ch3.enabled && this.ch3.dacOn) {
      const byteIndex = this.ch3.position >> 1;
      const nibble = (this.ch3.position & 1)
        ? this.waveRAM[byteIndex] & 0x0F
        : (this.waveRAM[byteIndex] >> 4) & 0x0F;
      const shift = [4, 0, 1, 2][this.ch3.volume]; // 0=mute, 1=100%, 2=50%, 3=25%
      ch3Out = nibble >> shift;
    }

    // Channel 4 output
    const ch4Out = this.ch4.enabled
      ? (~this.ch4.lfsr & 1) * this.ch4.volume
      : 0;

    // Mix channels into L/R based on NR51 panning
    const nr51 = this.nr51;
    if (nr51 & 0x01) right += ch1Out;
    if (nr51 & 0x02) right += ch2Out;
    if (nr51 & 0x04) right += ch3Out;
    if (nr51 & 0x08) right += ch4Out;
    if (nr51 & 0x10) left  += ch1Out;
    if (nr51 & 0x20) left  += ch2Out;
    if (nr51 & 0x40) left  += ch3Out;
    if (nr51 & 0x80) left  += ch4Out;

    // Master volume (NR50 bits 0-2 = right, bits 4-6 = left)
    const volRight = ((this.nr50 & 0x07) + 1) / 8;
    const volLeft  = (((this.nr50 >> 4) & 0x07) + 1) / 8;

    // Normalize: max per channel = 15, 4 channels, scale to -1..1
    const scale = 1 / 60;
    left  = left  * volLeft  * scale;
    right = right * volRight * scale;

    // Write to ring buffer (drop if full)
    if (this._count < this._bufSize) {
      this._bufL[this._wPos] = left;
      this._bufR[this._wPos] = right;
      this._wPos = (this._wPos + 1) % this._bufSize;
      this._count++;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Web Audio callback
  // ═══════════════════════════════════════════════════════════════

  _audioCallback(event) {
    const outL = event.outputBuffer.getChannelData(0);
    const outR = event.outputBuffer.getChannelData(1);
    const len = outL.length;

    // If too much buffered, skip ahead to keep latency low (~33ms)
    const maxBuffered = (SAMPLE_RATE / 15) | 0; // ~66ms max
    if (this._count > maxBuffered) {
      const skip = this._count - ((SAMPLE_RATE / 30) | 0);
      this._rPos = (this._rPos + skip) % this._bufSize;
      this._count -= skip;
    }

    for (let i = 0; i < len; i++) {
      if (this._count > 0) {
        outL[i] = this._bufL[this._rPos];
        outR[i] = this._bufR[this._rPos];
        this._rPos = (this._rPos + 1) % this._bufSize;
        this._count--;
      } else {
        // Underrun: hold last value
        outL[i] = outL[i > 0 ? i - 1 : 0];
        outR[i] = outR[i > 0 ? i - 1 : 0];
      }
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // Power off / Reset
  // ═══════════════════════════════════════════════════════════════

  _powerOff() {
    this.ch1.enabled = false;
    this.ch2.enabled = false;
    this.ch3.enabled = false;
    this.ch4.enabled = false;
    this.nr50 = 0;
    this.nr51 = 0;
  }

  reset() {
    this._powerOff();
    this.nr52 = 0;
    this.waveRAM.fill(0);
    this._wPos = 0;
    this._rPos = 0;
    this._count = 0;
    this._cycleFraction = 0;
    this._frameSeqCycles = 0;
    this._frameSeqStep = 0;
  }
}
