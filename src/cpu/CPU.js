/**
 * CPU — Sharp LR35902 (Game Boy DMG)
 *
 * Registers (8-bit): A, B, C, D, E, H, L, F
 * Register pairs:    AF, BC, DE, HL (16-bit views)
 * Special:           PC (16-bit Program Counter)
 *                    SP (16-bit Stack Pointer)
 *
 * Flags register (F) bit layout:
 *   Bit 7 — Z  (Zero)
 *   Bit 6 — N  (Subtract)
 *   Bit 5 — H  (Half Carry)
 *   Bit 4 — C  (Carry)
 *   Bits 3-0 are always 0.
 *
 * Clock: 4.194304 MHz  (each "machine cycle" = 4 clock ticks)
 */
export class CPU {
  /** Flag bit masks */
  static FLAG_Z = 0x80; // Zero
  static FLAG_N = 0x40; // Subtract
  static FLAG_H = 0x20; // Half Carry
  static FLAG_C = 0x10; // Carry

  /**
   * @param {import('../bus/Bus.js').Bus} bus
   */
  constructor(bus) {
    this.bus = bus;

    // --- 8-bit registers (backed by Uint8Array for auto-masking) ---
    this._reg = new Uint8Array(8);
    // Index mapping for readability
    this._A = 0;
    this._F = 1;
    this._B = 2;
    this._C = 3;
    this._D = 4;
    this._E = 5;
    this._H = 6;
    this._L = 7;

    // --- 16-bit registers (backed by Uint16Array for auto-masking) ---
    this._reg16 = new Uint16Array(2);
    this._PC = 0;
    this._SP = 1;

    // Tracks clock ticks consumed by the last instruction
    this.cycles = 0;

    // Halted / stopped state
    this.halted = false;
    this.stopped = false;

    // Interrupt Master Enable
    this.ime = false;
    this.imeScheduled = false;

    // Debug: log the first N instructions
    this.debug = false;
    this._instrCount = 0;

    // Build the opcode jump table (256 entries, 0x00–0xFF)
    this._opcodes = this._buildOpcodeTable();

    this.reset();
  }

  // ─── Register accessors ───────────────────────────────────────

  get A()  { return this._reg[this._A]; }
  set A(v) { this._reg[this._A] = v; }

  get F()  { return this._reg[this._F]; }
  set F(v) { this._reg[this._F] = v & 0xF0; } // lower nibble always 0

  get B()  { return this._reg[this._B]; }
  set B(v) { this._reg[this._B] = v; }

  get C()  { return this._reg[this._C]; }
  set C(v) { this._reg[this._C] = v; }

  get D()  { return this._reg[this._D]; }
  set D(v) { this._reg[this._D] = v; }

  get E()  { return this._reg[this._E]; }
  set E(v) { this._reg[this._E] = v; }

  get H()  { return this._reg[this._H]; }
  set H(v) { this._reg[this._H] = v; }

  get L()  { return this._reg[this._L]; }
  set L(v) { this._reg[this._L] = v; }

  // --- 16-bit paired register accessors ---

  get AF()  { return (this.A << 8) | this.F; }
  set AF(v) { this.A = (v >> 8) & 0xFF; this.F = v & 0xFF; }

  get BC()  { return (this.B << 8) | this.C; }
  set BC(v) { this.B = (v >> 8) & 0xFF; this.C = v & 0xFF; }

  get DE()  { return (this.D << 8) | this.E; }
  set DE(v) { this.D = (v >> 8) & 0xFF; this.E = v & 0xFF; }

  get HL()  { return (this.H << 8) | this.L; }
  set HL(v) { this.H = (v >> 8) & 0xFF; this.L = v & 0xFF; }

  get PC()  { return this._reg16[this._PC]; }
  set PC(v) { this._reg16[this._PC] = v; }

  get SP()  { return this._reg16[this._SP]; }
  set SP(v) { this._reg16[this._SP] = v; }

  // ─── Flag helpers ─────────────────────────────────────────────

  getFlag(mask)    { return (this.F & mask) !== 0 ? 1 : 0; }
  setFlag(mask)    { this.F |= mask; }
  clearFlag(mask)  { this.F &= ~mask; }

  /**
   * Set or clear a flag based on a boolean condition.
   * @param {number}  mask
   * @param {boolean} condition
   */
  updateFlag(mask, condition) {
    if (condition) this.setFlag(mask); else this.clearFlag(mask);
  }

  // ─── Reset ────────────────────────────────────────────────────

  reset() {
    // Post-boot register values (after the boot ROM runs)
    this.AF = 0x01B0;
    this.BC = 0x0013;
    this.DE = 0x00D8;
    this.HL = 0x014D;
    this.SP = 0xFFFE;
    this.PC = 0x0100; // entry point after boot ROM
    this.cycles = 0;
    this.halted = false;
    this.stopped = false;
    this.ime = false;
    this.imeScheduled = false;
  }

  exportState() {
    return {
      reg: Array.from(this._reg),
      reg16: Array.from(this._reg16),
      cycles: this.cycles, halted: this.halted, stopped: this.stopped,
      ime: this.ime, imeScheduled: this.imeScheduled,
    };
  }

  importState(s) {
    this._reg.set(s.reg);
    this._reg16.set(s.reg16);
    this.cycles = s.cycles;
    this.halted = s.halted;
    this.stopped = s.stopped;
    this.ime = s.ime;
    this.imeScheduled = s.imeScheduled;
  }

  // ─── Interrupt constants ──────────────────────────────────────
  //
  // IF (0xFF0F) / IE (0xFFFF) bit layout:
  //   Bit 0 — VBlank   → vector 0x0040
  //   Bit 1 — LCD STAT → vector 0x0048
  //   Bit 2 — Timer    → vector 0x0050
  //   Bit 3 — Serial   → vector 0x0058
  //   Bit 4 — Joypad   → vector 0x0060

  static INT_VBLANK = 0;
  static INT_STAT   = 1;
  static INT_TIMER  = 2;
  static INT_SERIAL = 3;
  static INT_JOYPAD = 4;
  static INT_VECTORS = [0x0040, 0x0048, 0x0050, 0x0058, 0x0060];

  // ─── Core cycle: Fetch → Decode → Execute ────────────────────

  /**
   * Execute one instruction and return the number of clock ticks consumed.
   * @returns {number} clock ticks (T-cycles, always multiples of 4)
   */
  step() {
    // Handle pending interrupts
    const intCycles = this._handleInterrupts();
    if (intCycles) return intCycles;

    if (this.halted) {
      return 4; // idle cycle while halted
    }

    // Fetch
    const pcBefore = this.PC;
    const opcode = this.fetch8();

    // Decode + Execute
    const handler = this._opcodes[opcode];
    if (handler) {
      handler();

      if (this.debug && this._instrCount < 20) {
        console.log(
          `[${this._instrCount}] PC=0x${pcBefore.toString(16).padStart(4, '0')}  ` +
          `OP=0x${opcode.toString(16).padStart(2, '0')}  ` +
          `AF=${this.AF.toString(16).padStart(4, '0')} BC=${this.BC.toString(16).padStart(4, '0')} ` +
          `DE=${this.DE.toString(16).padStart(4, '0')} HL=${this.HL.toString(16).padStart(4, '0')} ` +
          `SP=${this.SP.toString(16).padStart(4, '0')}`
        );
      }
    } else {
      if (this.debug && this._instrCount < 20) {
        console.warn(
          `[${this._instrCount}] UNIMPLEMENTED 0x${opcode.toString(16).padStart(2, '0')} ` +
          `at PC=0x${pcBefore.toString(16).padStart(4, '0')}`
        );
      }
      this.cycles = 4;
    }
    this._instrCount++;

    // EI takes effect after the instruction following it
    if (this.imeScheduled) {
      this.ime = true;
      this.imeScheduled = false;
    }

    return this.cycles;
  }

  // ─── Interrupt handling ───────────────────────────────────────

  /**
   * Request an interrupt (set a bit in IF register 0xFF0F).
   * @param {number} bit — interrupt bit (0-4)
   */
  requestInterrupt(bit) {
    const ifReg = this.bus.read(0xFF0F);
    this.bus.write(0xFF0F, ifReg | (1 << bit));
  }

  /**
   * Check and dispatch pending interrupts.
   * @returns {number} T-cycles consumed (20 if dispatched, 0 if not)
   */
  _handleInterrupts() {
    const ifReg = this.bus.read(0xFF0F);
    const ieReg = this.bus.read(0xFFFF);
    const pending = ifReg & ieReg & 0x1F;

    if (pending === 0) return 0;

    // Any pending interrupt wakes the CPU from HALT, even if IME is off
    this.halted = false;

    if (!this.ime) return 0;

    // Dispatch the highest-priority pending interrupt (lowest bit)
    for (let bit = 0; bit < 5; bit++) {
      if (pending & (1 << bit)) {
        this.ime = false;

        // Clear the IF bit
        this.bus.write(0xFF0F, ifReg & ~(1 << bit));

        // Push PC and jump to vector
        this.push16(this.PC);
        this.PC = CPU.INT_VECTORS[bit];

        return 20; // interrupt dispatch takes 20 T-cycles
      }
    }

    return 0;
  }

  // ─── Fetch helpers ────────────────────────────────────────────

  /** Read the byte at PC and advance PC by 1. */
  fetch8() {
    const value = this.bus.read(this.PC);
    this.PC++;
    return value;
  }

  /** Read a little-endian 16-bit word at PC and advance PC by 2. */
  fetch16() {
    const lo = this.fetch8();
    const hi = this.fetch8();
    return (hi << 8) | lo;
  }

  // ─── Stack helpers ─────────────────────────────────────────────

  /** Push a 16-bit value onto the stack. */
  push16(value) {
    this.SP = (this.SP - 1) & 0xFFFF;
    this.bus.write(this.SP, (value >> 8) & 0xFF);
    this.SP = (this.SP - 1) & 0xFFFF;
    this.bus.write(this.SP, value & 0xFF);
  }

  /** Pop a 16-bit value from the stack. */
  pop16() {
    const lo = this.bus.read(this.SP);
    this.SP = (this.SP + 1) & 0xFFFF;
    const hi = this.bus.read(this.SP);
    this.SP = (this.SP + 1) & 0xFFFF;
    return (hi << 8) | lo;
  }

  // ─── ALU helpers ──────────────────────────────────────────────

  /** ADD A, n — 8-bit add (sets Z, N=0, H, C) */
  _add(value) {
    const result = this.A + value;
    this.updateFlag(CPU.FLAG_Z, (result & 0xFF) === 0);
    this.clearFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, ((this.A & 0xF) + (value & 0xF)) > 0xF);
    this.updateFlag(CPU.FLAG_C, result > 0xFF);
    this.A = result & 0xFF;
  }

  /** ADC A, n — 8-bit add with carry */
  _adc(value) {
    const carry = this.getFlag(CPU.FLAG_C);
    const result = this.A + value + carry;
    this.updateFlag(CPU.FLAG_Z, (result & 0xFF) === 0);
    this.clearFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, ((this.A & 0xF) + (value & 0xF) + carry) > 0xF);
    this.updateFlag(CPU.FLAG_C, result > 0xFF);
    this.A = result & 0xFF;
  }

  /** SUB A, n — 8-bit subtract (sets Z, N=1, H, C) */
  _sub(value) {
    const result = this.A - value;
    this.updateFlag(CPU.FLAG_Z, (result & 0xFF) === 0);
    this.setFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, (this.A & 0xF) < (value & 0xF));
    this.updateFlag(CPU.FLAG_C, this.A < value);
    this.A = result & 0xFF;
  }

  /** SBC A, n — 8-bit subtract with carry */
  _sbc(value) {
    const carry = this.getFlag(CPU.FLAG_C);
    const result = this.A - value - carry;
    this.updateFlag(CPU.FLAG_Z, (result & 0xFF) === 0);
    this.setFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, (this.A & 0xF) < (value & 0xF) + carry);
    this.updateFlag(CPU.FLAG_C, this.A < value + carry);
    this.A = result & 0xFF;
  }

  /** AND A, n */
  _and(value) {
    this.A &= value;
    this.updateFlag(CPU.FLAG_Z, this.A === 0);
    this.clearFlag(CPU.FLAG_N);
    this.setFlag(CPU.FLAG_H);
    this.clearFlag(CPU.FLAG_C);
  }

  /** XOR A, n */
  _xor(value) {
    this.A ^= value;
    this.updateFlag(CPU.FLAG_Z, this.A === 0);
    this.clearFlag(CPU.FLAG_N);
    this.clearFlag(CPU.FLAG_H);
    this.clearFlag(CPU.FLAG_C);
  }

  /** OR A, n */
  _or(value) {
    this.A |= value;
    this.updateFlag(CPU.FLAG_Z, this.A === 0);
    this.clearFlag(CPU.FLAG_N);
    this.clearFlag(CPU.FLAG_H);
    this.clearFlag(CPU.FLAG_C);
  }

  /** CP A, n — compare (like SUB but result discarded) */
  _cp(value) {
    const result = this.A - value;
    this.updateFlag(CPU.FLAG_Z, (result & 0xFF) === 0);
    this.setFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, (this.A & 0xF) < (value & 0xF));
    this.updateFlag(CPU.FLAG_C, this.A < value);
  }

  /** INC 8-bit — returns incremented value, sets Z, N=0, H */
  _inc8(value) {
    const result = (value + 1) & 0xFF;
    this.updateFlag(CPU.FLAG_Z, result === 0);
    this.clearFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, (value & 0xF) === 0xF);
    return result;
  }

  /** DEC 8-bit — returns decremented value, sets Z, N=1, H */
  _dec8(value) {
    const result = (value - 1) & 0xFF;
    this.updateFlag(CPU.FLAG_Z, result === 0);
    this.setFlag(CPU.FLAG_N);
    this.updateFlag(CPU.FLAG_H, (value & 0xF) === 0x0);
    return result;
  }

  // ─── Opcode jump table ────────────────────────────────────────

  /**
   * Build the opcode lookup table.
   *
   * Pattern for adding new opcodes:
   *   table[0xXX] = () => { <implementation>; this.cycles = N; };
   *
   * @returns {Array<Function|null>}
   */
  _buildOpcodeTable() {
    const t = new Array(256).fill(null);

    // 0x00 — NOP
    t[0x00] = () => {
      // No operation
      this.cycles = 4;
    };

    // 0x01 — LD BC, d16  (load 16-bit immediate into BC)
    t[0x01] = () => {
      this.BC = this.fetch16();
      this.cycles = 12;
    };

    // 0x11 — LD DE, d16
    t[0x11] = () => {
      this.DE = this.fetch16();
      this.cycles = 12;
    };

    // 0x21 — LD HL, d16
    t[0x21] = () => {
      this.HL = this.fetch16();
      this.cycles = 12;
    };

    // 0x31 — LD SP, d16
    t[0x31] = () => {
      this.SP = this.fetch16();
      this.cycles = 12;
    };

    // ═══════════════════════════════════════════════════════════
    // 8-bit Loads: LD r, r'
    // ═══════════════════════════════════════════════════════════

    // LD B, r
    t[0x40] = () => { this.B = this.B; this.cycles = 4; };
    t[0x41] = () => { this.B = this.C; this.cycles = 4; };
    t[0x42] = () => { this.B = this.D; this.cycles = 4; };
    t[0x43] = () => { this.B = this.E; this.cycles = 4; };
    t[0x44] = () => { this.B = this.H; this.cycles = 4; };
    t[0x45] = () => { this.B = this.L; this.cycles = 4; };
    t[0x46] = () => { this.B = this.bus.read(this.HL); this.cycles = 8; };
    t[0x47] = () => { this.B = this.A; this.cycles = 4; };

    // LD C, r
    t[0x48] = () => { this.C = this.B; this.cycles = 4; };
    t[0x49] = () => { this.C = this.C; this.cycles = 4; };
    t[0x4A] = () => { this.C = this.D; this.cycles = 4; };
    t[0x4B] = () => { this.C = this.E; this.cycles = 4; };
    t[0x4C] = () => { this.C = this.H; this.cycles = 4; };
    t[0x4D] = () => { this.C = this.L; this.cycles = 4; };
    t[0x4E] = () => { this.C = this.bus.read(this.HL); this.cycles = 8; };
    t[0x4F] = () => { this.C = this.A; this.cycles = 4; };

    // LD D, r
    t[0x50] = () => { this.D = this.B; this.cycles = 4; };
    t[0x51] = () => { this.D = this.C; this.cycles = 4; };
    t[0x52] = () => { this.D = this.D; this.cycles = 4; };
    t[0x53] = () => { this.D = this.E; this.cycles = 4; };
    t[0x54] = () => { this.D = this.H; this.cycles = 4; };
    t[0x55] = () => { this.D = this.L; this.cycles = 4; };
    t[0x56] = () => { this.D = this.bus.read(this.HL); this.cycles = 8; };
    t[0x57] = () => { this.D = this.A; this.cycles = 4; };

    // LD E, r
    t[0x58] = () => { this.E = this.B; this.cycles = 4; };
    t[0x59] = () => { this.E = this.C; this.cycles = 4; };
    t[0x5A] = () => { this.E = this.D; this.cycles = 4; };
    t[0x5B] = () => { this.E = this.E; this.cycles = 4; };
    t[0x5C] = () => { this.E = this.H; this.cycles = 4; };
    t[0x5D] = () => { this.E = this.L; this.cycles = 4; };
    t[0x5E] = () => { this.E = this.bus.read(this.HL); this.cycles = 8; };
    t[0x5F] = () => { this.E = this.A; this.cycles = 4; };

    // LD H, r
    t[0x60] = () => { this.H = this.B; this.cycles = 4; };
    t[0x61] = () => { this.H = this.C; this.cycles = 4; };
    t[0x62] = () => { this.H = this.D; this.cycles = 4; };
    t[0x63] = () => { this.H = this.E; this.cycles = 4; };
    t[0x64] = () => { this.H = this.H; this.cycles = 4; };
    t[0x65] = () => { this.H = this.L; this.cycles = 4; };
    t[0x66] = () => { this.H = this.bus.read(this.HL); this.cycles = 8; };
    t[0x67] = () => { this.H = this.A; this.cycles = 4; };

    // LD L, r
    t[0x68] = () => { this.L = this.B; this.cycles = 4; };
    t[0x69] = () => { this.L = this.C; this.cycles = 4; };
    t[0x6A] = () => { this.L = this.D; this.cycles = 4; };
    t[0x6B] = () => { this.L = this.E; this.cycles = 4; };
    t[0x6C] = () => { this.L = this.H; this.cycles = 4; };
    t[0x6D] = () => { this.L = this.L; this.cycles = 4; };
    t[0x6E] = () => { this.L = this.bus.read(this.HL); this.cycles = 8; };
    t[0x6F] = () => { this.L = this.A; this.cycles = 4; };

    // LD (HL), r
    t[0x70] = () => { this.bus.write(this.HL, this.B); this.cycles = 8; };
    t[0x71] = () => { this.bus.write(this.HL, this.C); this.cycles = 8; };
    t[0x72] = () => { this.bus.write(this.HL, this.D); this.cycles = 8; };
    t[0x73] = () => { this.bus.write(this.HL, this.E); this.cycles = 8; };
    t[0x74] = () => { this.bus.write(this.HL, this.H); this.cycles = 8; };
    t[0x75] = () => { this.bus.write(this.HL, this.L); this.cycles = 8; };
    // 0x76 = HALT (below)
    t[0x77] = () => { this.bus.write(this.HL, this.A); this.cycles = 8; };

    // LD A, r
    t[0x78] = () => { this.A = this.B; this.cycles = 4; };
    t[0x79] = () => { this.A = this.C; this.cycles = 4; };
    t[0x7A] = () => { this.A = this.D; this.cycles = 4; };
    t[0x7B] = () => { this.A = this.E; this.cycles = 4; };
    t[0x7C] = () => { this.A = this.H; this.cycles = 4; };
    t[0x7D] = () => { this.A = this.L; this.cycles = 4; };
    t[0x7E] = () => { this.A = this.bus.read(this.HL); this.cycles = 8; };
    t[0x7F] = () => { this.A = this.A; this.cycles = 4; };

    // ═══════════════════════════════════════════════════════════
    // 8-bit Loads: LD r, d8 (immediate)
    // ═══════════════════════════════════════════════════════════

    t[0x06] = () => { this.B = this.fetch8(); this.cycles = 8; };
    t[0x0E] = () => { this.C = this.fetch8(); this.cycles = 8; };
    t[0x16] = () => { this.D = this.fetch8(); this.cycles = 8; };
    t[0x1E] = () => { this.E = this.fetch8(); this.cycles = 8; };
    t[0x26] = () => { this.H = this.fetch8(); this.cycles = 8; };
    t[0x2E] = () => { this.L = this.fetch8(); this.cycles = 8; };
    t[0x36] = () => { this.bus.write(this.HL, this.fetch8()); this.cycles = 12; };
    t[0x3E] = () => { this.A = this.fetch8(); this.cycles = 8; };

    // ═══════════════════════════════════════════════════════════
    // 8-bit Loads: LD A, (rr) / LD (rr), A
    // ═══════════════════════════════════════════════════════════

    // LD (BC), A
    t[0x02] = () => { this.bus.write(this.BC, this.A); this.cycles = 8; };
    // LD A, (BC)
    t[0x0A] = () => { this.A = this.bus.read(this.BC); this.cycles = 8; };
    // LD (DE), A
    t[0x12] = () => { this.bus.write(this.DE, this.A); this.cycles = 8; };
    // LD A, (DE)
    t[0x1A] = () => { this.A = this.bus.read(this.DE); this.cycles = 8; };

    // LD (HL+), A  — write A to (HL) then increment HL
    t[0x22] = () => { this.bus.write(this.HL, this.A); this.HL = (this.HL + 1) & 0xFFFF; this.cycles = 8; };
    // LD A, (HL+)
    t[0x2A] = () => { this.A = this.bus.read(this.HL); this.HL = (this.HL + 1) & 0xFFFF; this.cycles = 8; };
    // LD (HL-), A  — write A to (HL) then decrement HL
    t[0x32] = () => { this.bus.write(this.HL, this.A); this.HL = (this.HL - 1) & 0xFFFF; this.cycles = 8; };
    // LD A, (HL-)
    t[0x3A] = () => { this.A = this.bus.read(this.HL); this.HL = (this.HL - 1) & 0xFFFF; this.cycles = 8; };

    // LD (a16), A
    t[0xEA] = () => { this.bus.write(this.fetch16(), this.A); this.cycles = 16; };
    // LD A, (a16)
    t[0xFA] = () => { this.A = this.bus.read(this.fetch16()); this.cycles = 16; };

    // LDH (a8), A — write A to (0xFF00 + n)
    t[0xE0] = () => { this.bus.write(0xFF00 + this.fetch8(), this.A); this.cycles = 12; };
    // LDH A, (a8) — read from (0xFF00 + n)
    t[0xF0] = () => { this.A = this.bus.read(0xFF00 + this.fetch8()); this.cycles = 12; };
    // LD (C), A — write A to (0xFF00 + C)
    t[0xE2] = () => { this.bus.write(0xFF00 + this.C, this.A); this.cycles = 8; };
    // LD A, (C) — read from (0xFF00 + C)
    t[0xF2] = () => { this.A = this.bus.read(0xFF00 + this.C); this.cycles = 8; };

    // ═══════════════════════════════════════════════════════════
    // 16-bit Loads: LD (a16), SP / LD SP, HL
    // ═══════════════════════════════════════════════════════════

    // LD (a16), SP
    t[0x08] = () => { this.bus.write16(this.fetch16(), this.SP); this.cycles = 20; };
    // LD SP, HL
    t[0xF9] = () => { this.SP = this.HL; this.cycles = 8; };

    // ═══════════════════════════════════════════════════════════
    // PUSH / POP
    // ═══════════════════════════════════════════════════════════

    t[0xC5] = () => { this.push16(this.BC); this.cycles = 16; };
    t[0xD5] = () => { this.push16(this.DE); this.cycles = 16; };
    t[0xE5] = () => { this.push16(this.HL); this.cycles = 16; };
    t[0xF5] = () => { this.push16(this.AF); this.cycles = 16; };

    t[0xC1] = () => { this.BC = this.pop16(); this.cycles = 12; };
    t[0xD1] = () => { this.DE = this.pop16(); this.cycles = 12; };
    t[0xE1] = () => { this.HL = this.pop16(); this.cycles = 12; };
    t[0xF1] = () => { this.AF = this.pop16(); this.cycles = 12; };

    // ═══════════════════════════════════════════════════════════
    // ALU: ADD / ADC / SUB / SBC / AND / XOR / OR / CP  with A
    // ═══════════════════════════════════════════════════════════

    // ADD A, r
    t[0x80] = () => { this._add(this.B); this.cycles = 4; };
    t[0x81] = () => { this._add(this.C); this.cycles = 4; };
    t[0x82] = () => { this._add(this.D); this.cycles = 4; };
    t[0x83] = () => { this._add(this.E); this.cycles = 4; };
    t[0x84] = () => { this._add(this.H); this.cycles = 4; };
    t[0x85] = () => { this._add(this.L); this.cycles = 4; };
    t[0x86] = () => { this._add(this.bus.read(this.HL)); this.cycles = 8; };
    t[0x87] = () => { this._add(this.A); this.cycles = 4; };

    // ADC A, r
    t[0x88] = () => { this._adc(this.B); this.cycles = 4; };
    t[0x89] = () => { this._adc(this.C); this.cycles = 4; };
    t[0x8A] = () => { this._adc(this.D); this.cycles = 4; };
    t[0x8B] = () => { this._adc(this.E); this.cycles = 4; };
    t[0x8C] = () => { this._adc(this.H); this.cycles = 4; };
    t[0x8D] = () => { this._adc(this.L); this.cycles = 4; };
    t[0x8E] = () => { this._adc(this.bus.read(this.HL)); this.cycles = 8; };
    t[0x8F] = () => { this._adc(this.A); this.cycles = 4; };

    // SUB A, r
    t[0x90] = () => { this._sub(this.B); this.cycles = 4; };
    t[0x91] = () => { this._sub(this.C); this.cycles = 4; };
    t[0x92] = () => { this._sub(this.D); this.cycles = 4; };
    t[0x93] = () => { this._sub(this.E); this.cycles = 4; };
    t[0x94] = () => { this._sub(this.H); this.cycles = 4; };
    t[0x95] = () => { this._sub(this.L); this.cycles = 4; };
    t[0x96] = () => { this._sub(this.bus.read(this.HL)); this.cycles = 8; };
    t[0x97] = () => { this._sub(this.A); this.cycles = 4; };

    // SBC A, r
    t[0x98] = () => { this._sbc(this.B); this.cycles = 4; };
    t[0x99] = () => { this._sbc(this.C); this.cycles = 4; };
    t[0x9A] = () => { this._sbc(this.D); this.cycles = 4; };
    t[0x9B] = () => { this._sbc(this.E); this.cycles = 4; };
    t[0x9C] = () => { this._sbc(this.H); this.cycles = 4; };
    t[0x9D] = () => { this._sbc(this.L); this.cycles = 4; };
    t[0x9E] = () => { this._sbc(this.bus.read(this.HL)); this.cycles = 8; };
    t[0x9F] = () => { this._sbc(this.A); this.cycles = 4; };

    // AND A, r
    t[0xA0] = () => { this._and(this.B); this.cycles = 4; };
    t[0xA1] = () => { this._and(this.C); this.cycles = 4; };
    t[0xA2] = () => { this._and(this.D); this.cycles = 4; };
    t[0xA3] = () => { this._and(this.E); this.cycles = 4; };
    t[0xA4] = () => { this._and(this.H); this.cycles = 4; };
    t[0xA5] = () => { this._and(this.L); this.cycles = 4; };
    t[0xA6] = () => { this._and(this.bus.read(this.HL)); this.cycles = 8; };
    t[0xA7] = () => { this._and(this.A); this.cycles = 4; };

    // XOR A, r
    t[0xA8] = () => { this._xor(this.B); this.cycles = 4; };
    t[0xA9] = () => { this._xor(this.C); this.cycles = 4; };
    t[0xAA] = () => { this._xor(this.D); this.cycles = 4; };
    t[0xAB] = () => { this._xor(this.E); this.cycles = 4; };
    t[0xAC] = () => { this._xor(this.H); this.cycles = 4; };
    t[0xAD] = () => { this._xor(this.L); this.cycles = 4; };
    t[0xAE] = () => { this._xor(this.bus.read(this.HL)); this.cycles = 8; };
    t[0xAF] = () => { this._xor(this.A); this.cycles = 4; };

    // OR A, r
    t[0xB0] = () => { this._or(this.B); this.cycles = 4; };
    t[0xB1] = () => { this._or(this.C); this.cycles = 4; };
    t[0xB2] = () => { this._or(this.D); this.cycles = 4; };
    t[0xB3] = () => { this._or(this.E); this.cycles = 4; };
    t[0xB4] = () => { this._or(this.H); this.cycles = 4; };
    t[0xB5] = () => { this._or(this.L); this.cycles = 4; };
    t[0xB6] = () => { this._or(this.bus.read(this.HL)); this.cycles = 8; };
    t[0xB7] = () => { this._or(this.A); this.cycles = 4; };

    // CP A, r
    t[0xB8] = () => { this._cp(this.B); this.cycles = 4; };
    t[0xB9] = () => { this._cp(this.C); this.cycles = 4; };
    t[0xBA] = () => { this._cp(this.D); this.cycles = 4; };
    t[0xBB] = () => { this._cp(this.E); this.cycles = 4; };
    t[0xBC] = () => { this._cp(this.H); this.cycles = 4; };
    t[0xBD] = () => { this._cp(this.L); this.cycles = 4; };
    t[0xBE] = () => { this._cp(this.bus.read(this.HL)); this.cycles = 8; };
    t[0xBF] = () => { this._cp(this.A); this.cycles = 4; };

    // ALU A, d8 (immediate)
    t[0xC6] = () => { this._add(this.fetch8()); this.cycles = 8; };
    t[0xCE] = () => { this._adc(this.fetch8()); this.cycles = 8; };
    t[0xD6] = () => { this._sub(this.fetch8()); this.cycles = 8; };
    t[0xDE] = () => { this._sbc(this.fetch8()); this.cycles = 8; };
    t[0xE6] = () => { this._and(this.fetch8()); this.cycles = 8; };
    t[0xEE] = () => { this._xor(this.fetch8()); this.cycles = 8; };
    t[0xF6] = () => { this._or(this.fetch8()); this.cycles = 8; };
    t[0xFE] = () => { this._cp(this.fetch8()); this.cycles = 8; };

    // ═══════════════════════════════════════════════════════════
    // INC / DEC  8-bit
    // ═══════════════════════════════════════════════════════════

    t[0x04] = () => { this.B = this._inc8(this.B); this.cycles = 4; };
    t[0x0C] = () => { this.C = this._inc8(this.C); this.cycles = 4; };
    t[0x14] = () => { this.D = this._inc8(this.D); this.cycles = 4; };
    t[0x1C] = () => { this.E = this._inc8(this.E); this.cycles = 4; };
    t[0x24] = () => { this.H = this._inc8(this.H); this.cycles = 4; };
    t[0x2C] = () => { this.L = this._inc8(this.L); this.cycles = 4; };
    t[0x34] = () => { this.bus.write(this.HL, this._inc8(this.bus.read(this.HL))); this.cycles = 12; };
    t[0x3C] = () => { this.A = this._inc8(this.A); this.cycles = 4; };

    t[0x05] = () => { this.B = this._dec8(this.B); this.cycles = 4; };
    t[0x0D] = () => { this.C = this._dec8(this.C); this.cycles = 4; };
    t[0x15] = () => { this.D = this._dec8(this.D); this.cycles = 4; };
    t[0x1D] = () => { this.E = this._dec8(this.E); this.cycles = 4; };
    t[0x25] = () => { this.H = this._dec8(this.H); this.cycles = 4; };
    t[0x2D] = () => { this.L = this._dec8(this.L); this.cycles = 4; };
    t[0x35] = () => { this.bus.write(this.HL, this._dec8(this.bus.read(this.HL))); this.cycles = 12; };
    t[0x3D] = () => { this.A = this._dec8(this.A); this.cycles = 4; };

    // ═══════════════════════════════════════════════════════════
    // INC / DEC  16-bit  (no flags affected)
    // ═══════════════════════════════════════════════════════════

    t[0x03] = () => { this.BC = (this.BC + 1) & 0xFFFF; this.cycles = 8; };
    t[0x13] = () => { this.DE = (this.DE + 1) & 0xFFFF; this.cycles = 8; };
    t[0x23] = () => { this.HL = (this.HL + 1) & 0xFFFF; this.cycles = 8; };
    t[0x33] = () => { this.SP = (this.SP + 1) & 0xFFFF; this.cycles = 8; };

    t[0x0B] = () => { this.BC = (this.BC - 1) & 0xFFFF; this.cycles = 8; };
    t[0x1B] = () => { this.DE = (this.DE - 1) & 0xFFFF; this.cycles = 8; };
    t[0x2B] = () => { this.HL = (this.HL - 1) & 0xFFFF; this.cycles = 8; };
    t[0x3B] = () => { this.SP = (this.SP - 1) & 0xFFFF; this.cycles = 8; };

    // ═══════════════════════════════════════════════════════════
    // ADD HL, rr  (16-bit add)
    // ═══════════════════════════════════════════════════════════

    const addHL = (value) => {
      const result = this.HL + value;
      this.clearFlag(CPU.FLAG_N);
      this.updateFlag(CPU.FLAG_H, ((this.HL & 0xFFF) + (value & 0xFFF)) > 0xFFF);
      this.updateFlag(CPU.FLAG_C, result > 0xFFFF);
      this.HL = result & 0xFFFF;
      this.cycles = 8;
    };
    t[0x09] = () => addHL(this.BC);
    t[0x19] = () => addHL(this.DE);
    t[0x29] = () => addHL(this.HL);
    t[0x39] = () => addHL(this.SP);

    // ═══════════════════════════════════════════════════════════
    // Jumps: JP / JR
    // ═══════════════════════════════════════════════════════════

    // JP a16
    t[0xC3] = () => { this.PC = this.fetch16(); this.cycles = 16; };

    // JP cc, a16
    t[0xC2] = () => { const addr = this.fetch16(); if (!this.getFlag(CPU.FLAG_Z)) { this.PC = addr; this.cycles = 16; } else { this.cycles = 12; } };
    t[0xCA] = () => { const addr = this.fetch16(); if (this.getFlag(CPU.FLAG_Z))  { this.PC = addr; this.cycles = 16; } else { this.cycles = 12; } };
    t[0xD2] = () => { const addr = this.fetch16(); if (!this.getFlag(CPU.FLAG_C)) { this.PC = addr; this.cycles = 16; } else { this.cycles = 12; } };
    t[0xDA] = () => { const addr = this.fetch16(); if (this.getFlag(CPU.FLAG_C))  { this.PC = addr; this.cycles = 16; } else { this.cycles = 12; } };

    // JP (HL)
    t[0xE9] = () => { this.PC = this.HL; this.cycles = 4; };

    // JR r8  (relative jump, signed offset)
    t[0x18] = () => {
      const offset = (this.fetch8() << 24) >> 24; // sign-extend
      this.PC = (this.PC + offset) & 0xFFFF;
      this.cycles = 12;
    };

    // JR cc, r8
    t[0x20] = () => { const o = (this.fetch8() << 24) >> 24; if (!this.getFlag(CPU.FLAG_Z)) { this.PC = (this.PC + o) & 0xFFFF; this.cycles = 12; } else { this.cycles = 8; } };
    t[0x28] = () => { const o = (this.fetch8() << 24) >> 24; if (this.getFlag(CPU.FLAG_Z))  { this.PC = (this.PC + o) & 0xFFFF; this.cycles = 12; } else { this.cycles = 8; } };
    t[0x30] = () => { const o = (this.fetch8() << 24) >> 24; if (!this.getFlag(CPU.FLAG_C)) { this.PC = (this.PC + o) & 0xFFFF; this.cycles = 12; } else { this.cycles = 8; } };
    t[0x38] = () => { const o = (this.fetch8() << 24) >> 24; if (this.getFlag(CPU.FLAG_C))  { this.PC = (this.PC + o) & 0xFFFF; this.cycles = 12; } else { this.cycles = 8; } };

    // ═══════════════════════════════════════════════════════════
    // CALL / RET / RST
    // ═══════════════════════════════════════════════════════════

    // CALL a16
    t[0xCD] = () => { const addr = this.fetch16(); this.push16(this.PC); this.PC = addr; this.cycles = 24; };

    // CALL cc, a16
    t[0xC4] = () => { const addr = this.fetch16(); if (!this.getFlag(CPU.FLAG_Z)) { this.push16(this.PC); this.PC = addr; this.cycles = 24; } else { this.cycles = 12; } };
    t[0xCC] = () => { const addr = this.fetch16(); if (this.getFlag(CPU.FLAG_Z))  { this.push16(this.PC); this.PC = addr; this.cycles = 24; } else { this.cycles = 12; } };
    t[0xD4] = () => { const addr = this.fetch16(); if (!this.getFlag(CPU.FLAG_C)) { this.push16(this.PC); this.PC = addr; this.cycles = 24; } else { this.cycles = 12; } };
    t[0xDC] = () => { const addr = this.fetch16(); if (this.getFlag(CPU.FLAG_C))  { this.push16(this.PC); this.PC = addr; this.cycles = 24; } else { this.cycles = 12; } };

    // RET
    t[0xC9] = () => { this.PC = this.pop16(); this.cycles = 16; };

    // RET cc
    t[0xC0] = () => { if (!this.getFlag(CPU.FLAG_Z)) { this.PC = this.pop16(); this.cycles = 20; } else { this.cycles = 8; } };
    t[0xC8] = () => { if (this.getFlag(CPU.FLAG_Z))  { this.PC = this.pop16(); this.cycles = 20; } else { this.cycles = 8; } };
    t[0xD0] = () => { if (!this.getFlag(CPU.FLAG_C)) { this.PC = this.pop16(); this.cycles = 20; } else { this.cycles = 8; } };
    t[0xD8] = () => { if (this.getFlag(CPU.FLAG_C))  { this.PC = this.pop16(); this.cycles = 20; } else { this.cycles = 8; } };

    // RETI — return and enable interrupts
    t[0xD9] = () => { this.PC = this.pop16(); this.ime = true; this.cycles = 16; };

    // RST n — push PC and jump to fixed address
    t[0xC7] = () => { this.push16(this.PC); this.PC = 0x00; this.cycles = 16; };
    t[0xCF] = () => { this.push16(this.PC); this.PC = 0x08; this.cycles = 16; };
    t[0xD7] = () => { this.push16(this.PC); this.PC = 0x10; this.cycles = 16; };
    t[0xDF] = () => { this.push16(this.PC); this.PC = 0x18; this.cycles = 16; };
    t[0xE7] = () => { this.push16(this.PC); this.PC = 0x20; this.cycles = 16; };
    t[0xEF] = () => { this.push16(this.PC); this.PC = 0x28; this.cycles = 16; };
    t[0xF7] = () => { this.push16(this.PC); this.PC = 0x30; this.cycles = 16; };
    t[0xFF] = () => { this.push16(this.PC); this.PC = 0x38; this.cycles = 16; };

    // ═══════════════════════════════════════════════════════════
    // Rotates & Shifts on A (fast versions, no Z flag)
    // ═══════════════════════════════════════════════════════════

    // RLCA — rotate A left, old bit 7 to carry
    t[0x07] = () => {
      const bit7 = (this.A >> 7) & 1;
      this.A = ((this.A << 1) | bit7) & 0xFF;
      this.F = bit7 ? CPU.FLAG_C : 0;
      this.cycles = 4;
    };

    // RLA — rotate A left through carry
    t[0x17] = () => {
      const oldCarry = this.getFlag(CPU.FLAG_C);
      const bit7 = (this.A >> 7) & 1;
      this.A = ((this.A << 1) | oldCarry) & 0xFF;
      this.F = bit7 ? CPU.FLAG_C : 0;
      this.cycles = 4;
    };

    // RRCA — rotate A right, old bit 0 to carry
    t[0x0F] = () => {
      const bit0 = this.A & 1;
      this.A = ((this.A >> 1) | (bit0 << 7)) & 0xFF;
      this.F = bit0 ? CPU.FLAG_C : 0;
      this.cycles = 4;
    };

    // RRA — rotate A right through carry
    t[0x1F] = () => {
      const oldCarry = this.getFlag(CPU.FLAG_C);
      const bit0 = this.A & 1;
      this.A = ((this.A >> 1) | (oldCarry << 7)) & 0xFF;
      this.F = bit0 ? CPU.FLAG_C : 0;
      this.cycles = 4;
    };

    // ═══════════════════════════════════════════════════════════
    // Misc
    // ═══════════════════════════════════════════════════════════

    // HALT
    t[0x76] = () => { this.halted = true; this.cycles = 4; };

    // STOP
    t[0x10] = () => { this.fetch8(); this.stopped = true; this.cycles = 4; };

    // DI — disable interrupts
    t[0xF3] = () => { this.ime = false; this.cycles = 4; };

    // EI — enable interrupts (takes effect after next instruction)
    t[0xFB] = () => { this.imeScheduled = true; this.cycles = 4; };

    // SCF — set carry flag
    t[0x37] = () => {
      this.clearFlag(CPU.FLAG_N);
      this.clearFlag(CPU.FLAG_H);
      this.setFlag(CPU.FLAG_C);
      this.cycles = 4;
    };

    // CCF — complement carry flag
    t[0x3F] = () => {
      this.clearFlag(CPU.FLAG_N);
      this.clearFlag(CPU.FLAG_H);
      this.updateFlag(CPU.FLAG_C, !this.getFlag(CPU.FLAG_C));
      this.cycles = 4;
    };

    // CPL — complement A (flip all bits)
    t[0x2F] = () => {
      this.A = ~this.A & 0xFF;
      this.setFlag(CPU.FLAG_N);
      this.setFlag(CPU.FLAG_H);
      this.cycles = 4;
    };

    // DAA — decimal adjust A
    t[0x27] = () => {
      let a = this.A;
      if (this.getFlag(CPU.FLAG_N)) {
        if (this.getFlag(CPU.FLAG_C)) a -= 0x60;
        if (this.getFlag(CPU.FLAG_H)) a -= 0x06;
      } else {
        if (this.getFlag(CPU.FLAG_C) || a > 0x99) { a += 0x60; this.setFlag(CPU.FLAG_C); }
        if (this.getFlag(CPU.FLAG_H) || (a & 0x0F) > 0x09) a += 0x06;
      }
      this.A = a & 0xFF;
      this.updateFlag(CPU.FLAG_Z, this.A === 0);
      this.clearFlag(CPU.FLAG_H);
      this.cycles = 4;
    };

    // LD HL, SP+r8
    t[0xF8] = () => {
      const offset = (this.fetch8() << 24) >> 24;
      const result = (this.SP + offset) & 0xFFFF;
      this.clearFlag(CPU.FLAG_Z);
      this.clearFlag(CPU.FLAG_N);
      this.updateFlag(CPU.FLAG_H, ((this.SP & 0xF) + (offset & 0xF)) > 0xF);
      this.updateFlag(CPU.FLAG_C, ((this.SP & 0xFF) + (offset & 0xFF)) > 0xFF);
      this.HL = result;
      this.cycles = 12;
    };

    // ADD SP, r8
    t[0xE8] = () => {
      const offset = (this.fetch8() << 24) >> 24;
      const result = (this.SP + offset) & 0xFFFF;
      this.clearFlag(CPU.FLAG_Z);
      this.clearFlag(CPU.FLAG_N);
      this.updateFlag(CPU.FLAG_H, ((this.SP & 0xF) + (offset & 0xF)) > 0xF);
      this.updateFlag(CPU.FLAG_C, ((this.SP & 0xFF) + (offset & 0xFF)) > 0xFF);
      this.SP = result;
      this.cycles = 16;
    };

    // ═══════════════════════════════════════════════════════════
    // CB prefix — extended opcodes (bit operations, rotates, shifts)
    // ═══════════════════════════════════════════════════════════

    t[0xCB] = () => {
      const cbOp = this.fetch8();
      this._executeCB(cbOp);
    };

    return t;
  }

  // ─── CB-prefix opcode execution ───────────────────────────────

  /**
   * Resolve an r index (0-7) from a CB opcode's low 3 bits.
   * 0=B, 1=C, 2=D, 3=E, 4=H, 5=L, 6=(HL), 7=A
   */
  _cbGetR(index) {
    switch (index) {
      case 0: return this.B;
      case 1: return this.C;
      case 2: return this.D;
      case 3: return this.E;
      case 4: return this.H;
      case 5: return this.L;
      case 6: return this.bus.read(this.HL);
      case 7: return this.A;
    }
  }

  _cbSetR(index, value) {
    switch (index) {
      case 0: this.B = value; break;
      case 1: this.C = value; break;
      case 2: this.D = value; break;
      case 3: this.E = value; break;
      case 4: this.H = value; break;
      case 5: this.L = value; break;
      case 6: this.bus.write(this.HL, value); break;
      case 7: this.A = value; break;
    }
  }

  _executeCB(op) {
    const r = op & 0x07;
    const isMem = r === 6;
    const val = this._cbGetR(r);
    const baseCycles = isMem ? 16 : 8;

    const group = op >> 6;
    if (group === 0) {
      // Rotates & shifts: 0x00-0x3F
      const type = (op >> 3) & 0x07;
      let result;
      switch (type) {
        case 0: { // RLC
          const bit7 = (val >> 7) & 1;
          result = ((val << 1) | bit7) & 0xFF;
          this.updateFlag(CPU.FLAG_C, bit7);
          break;
        }
        case 1: { // RRC
          const bit0 = val & 1;
          result = ((val >> 1) | (bit0 << 7)) & 0xFF;
          this.updateFlag(CPU.FLAG_C, bit0);
          break;
        }
        case 2: { // RL
          const carry = this.getFlag(CPU.FLAG_C);
          this.updateFlag(CPU.FLAG_C, (val >> 7) & 1);
          result = ((val << 1) | carry) & 0xFF;
          break;
        }
        case 3: { // RR
          const carry = this.getFlag(CPU.FLAG_C);
          this.updateFlag(CPU.FLAG_C, val & 1);
          result = ((val >> 1) | (carry << 7)) & 0xFF;
          break;
        }
        case 4: { // SLA
          this.updateFlag(CPU.FLAG_C, (val >> 7) & 1);
          result = (val << 1) & 0xFF;
          break;
        }
        case 5: { // SRA (arithmetic right shift, bit 7 stays)
          this.updateFlag(CPU.FLAG_C, val & 1);
          result = ((val >> 1) | (val & 0x80)) & 0xFF;
          break;
        }
        case 6: { // SWAP (swap upper and lower nibbles)
          result = ((val & 0x0F) << 4) | ((val & 0xF0) >> 4);
          this.clearFlag(CPU.FLAG_C);
          break;
        }
        case 7: { // SRL (logical right shift)
          this.updateFlag(CPU.FLAG_C, val & 1);
          result = (val >> 1) & 0xFF;
          break;
        }
      }
      this.updateFlag(CPU.FLAG_Z, result === 0);
      this.clearFlag(CPU.FLAG_N);
      this.clearFlag(CPU.FLAG_H);
      this._cbSetR(r, result);
      this.cycles = baseCycles;
    } else if (group === 1) {
      // BIT b, r — test bit
      const bit = (op >> 3) & 0x07;
      this.updateFlag(CPU.FLAG_Z, (val & (1 << bit)) === 0);
      this.clearFlag(CPU.FLAG_N);
      this.setFlag(CPU.FLAG_H);
      this.cycles = isMem ? 12 : 8;
    } else if (group === 2) {
      // RES b, r — reset bit
      const bit = (op >> 3) & 0x07;
      this._cbSetR(r, val & ~(1 << bit));
      this.cycles = baseCycles;
    } else {
      // SET b, r — set bit
      const bit = (op >> 3) & 0x07;
      this._cbSetR(r, val | (1 << bit));
      this.cycles = baseCycles;
    }
  }
}
