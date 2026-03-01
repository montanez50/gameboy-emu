/**
 * Timer — Game Boy timer subsystem
 *
 * Registers:
 *   0xFF04  DIV  — Divider register (upper 8 bits of a 16-bit counter)
 *                  Increments at 16384 Hz (every 256 T-cycles).
 *                  Writing ANY value resets the entire internal counter to 0.
 *
 *   0xFF05  TIMA — Timer counter
 *                  Increments at the frequency selected by TAC.
 *                  On overflow (0xFF → 0x00), it reloads from TMA and
 *                  requests a Timer interrupt (IF bit 2).
 *
 *   0xFF06  TMA  — Timer modulo (reload value for TIMA on overflow)
 *
 *   0xFF07  TAC  — Timer control
 *     Bit 2: Timer enable (1 = running)
 *     Bits 1-0: Clock select
 *       00 → 4096 Hz   (every 1024 T-cycles)
 *       01 → 262144 Hz (every 16 T-cycles)
 *       10 → 65536 Hz  (every 64 T-cycles)
 *       11 → 16384 Hz  (every 256 T-cycles)
 */

/** T-cycle thresholds for each TAC clock select value */
const TAC_CLOCKS = [1024, 16, 64, 256];

export class Timer {
  constructor() {
    // Internal 16-bit counter. DIV = upper 8 bits (counter >> 8).
    this._divCounter = 0;

    this.tima = 0;   // 0xFF05
    this.tma = 0;    // 0xFF06
    this.tac = 0;    // 0xFF07

    this._timaCounter = 0; // tracks T-cycles for TIMA increments

    // Set by timer on TIMA overflow; the Bus checks and sets IF bit 2
    this.interruptRequested = false;
  }

  /** Read a timer register. */
  read(address) {
    switch (address) {
      case 0xFF04: return (this._divCounter >> 8) & 0xFF; // DIV
      case 0xFF05: return this.tima;
      case 0xFF06: return this.tma;
      case 0xFF07: return this.tac;
    }
    return 0xFF;
  }

  /** Write a timer register. */
  write(address, value) {
    switch (address) {
      case 0xFF04:
        // Writing ANY value to DIV resets the entire internal counter
        this._divCounter = 0;
        break;
      case 0xFF05:
        this.tima = value;
        break;
      case 0xFF06:
        this.tma = value;
        break;
      case 0xFF07:
        this.tac = value & 0x07;
        break;
    }
  }

  /**
   * Advance the timer by the given number of T-cycles.
   * @param {number} ticks
   */
  tick(ticks) {
    // DIV always counts (it's just the system clock)
    this._divCounter = (this._divCounter + ticks) & 0xFFFF;

    // TIMA only counts when enabled (TAC bit 2)
    if (!(this.tac & 0x04)) return;

    this._timaCounter += ticks;
    const threshold = TAC_CLOCKS[this.tac & 0x03];

    while (this._timaCounter >= threshold) {
      this._timaCounter -= threshold;
      this.tima++;

      if (this.tima > 0xFF) {
        // Overflow: reload from TMA and request interrupt
        this.tima = this.tma;
        this.interruptRequested = true;
      }
    }
  }

  reset() {
    this._divCounter = 0;
    this.tima = 0;
    this.tma = 0;
    this.tac = 0;
    this._timaCounter = 0;
    this.interruptRequested = false;
  }

  exportState() {
    return { _divCounter: this._divCounter, tima: this.tima, tma: this.tma,
             tac: this.tac, _timaCounter: this._timaCounter,
             interruptRequested: this.interruptRequested };
  }

  importState(s) {
    this._divCounter = s._divCounter; this.tima = s.tima; this.tma = s.tma;
    this.tac = s.tac; this._timaCounter = s._timaCounter;
    this.interruptRequested = s.interruptRequested;
  }
}
