/**
 * MMU — Memory Management Unit (64 KB address space)
 *
 * Game Boy Memory Map
 * ───────────────────────────────────────────────────
 * 0x0000 - 0x3FFF  │ 16 KB ROM Bank 0 (fixed)
 * 0x4000 - 0x7FFF  │ 16 KB ROM Bank 1..N (switchable via MBC)
 * 0x8000 - 0x9FFF  │  8 KB Video RAM (VRAM)
 * 0xA000 - 0xBFFF  │  8 KB External RAM (cartridge, switchable)
 * 0xC000 - 0xCFFF  │  4 KB Work RAM Bank 0 (WRAM)
 * 0xD000 - 0xDFFF  │  4 KB Work RAM Bank 1 (WRAM)
 * 0xE000 - 0xFDFF  │  Mirror of 0xC000-0xDDFF (Echo RAM)
 * 0xFE00 - 0xFE9F  │  Sprite Attribute Table (OAM)
 * 0xFEA0 - 0xFEFF  │  Not usable
 * 0xFF00 - 0xFF7F  │  I/O Registers
 * 0xFF80 - 0xFFFE  │  High RAM (HRAM)
 * 0xFFFF           │  Interrupt Enable Register (IE)
 * ───────────────────────────────────────────────────
 *
 * ROM header (relevant bytes):
 *   0x0147 — Cartridge type (determines MBC)
 *   0x0148 — ROM size code
 *   0x0149 — RAM size code
 */
import { NoMBC } from './NoMBC.js';
import { MBC1 } from './MBC1.js';
import { MBC3 } from './MBC3.js';
import { MBC5 } from './MBC5.js';

/** ROM size code → number of banks (16 KB each) */
const ROM_BANKS = {
  0x00: 2,   0x01: 4,   0x02: 8,   0x03: 16,
  0x04: 32,  0x05: 64,  0x06: 128, 0x07: 256, 0x08: 512,
};

/** RAM size code → bytes */
const RAM_SIZES = {
  0x00: 0,
  0x01: 2048,
  0x02: 8192,
  0x03: 32768,
  0x04: 131072,
  0x05: 65536,
};

export class MMU {
  constructor() {
    this.memory = new Uint8Array(0x10000); // 64 KB address space
    this.mbc = null;     // assigned on ROM load
    this.romTitle = '';   // parsed from header
    this.hasBattery = false;
  }

  /**
   * Read a byte from the given address.
   * @param {number} address
   * @returns {number} 8-bit value
   */
  read8(address) {
    // ROM area: delegate to MBC
    if (address < 0x8000) {
      return this.mbc ? this.mbc.readROM(address) : this.memory[address];
    }

    // External RAM: delegate to MBC
    if (address >= 0xA000 && address <= 0xBFFF) {
      return this.mbc ? this.mbc.readRAM(address) : 0xFF;
    }

    // Echo RAM
    if (address >= 0xE000 && address <= 0xFDFF) {
      return this.memory[address - 0x2000];
    }

    return this.memory[address];
  }

  /**
   * Write a byte to the given address.
   * @param {number} address
   * @param {number} value
   */
  write8(address, value) {
    // ROM area: MBC intercepts writes for bank switching
    if (address < 0x8000) {
      if (this.mbc) this.mbc.writeROM(address, value);
      return;
    }

    // External RAM: delegate to MBC
    if (address >= 0xA000 && address <= 0xBFFF) {
      if (this.mbc) this.mbc.writeRAM(address, value);
      return;
    }

    // Echo RAM
    if (address >= 0xE000 && address <= 0xFDFF) {
      this.memory[address - 0x2000] = value;
      return;
    }

    // Unusable region
    if (address >= 0xFEA0 && address <= 0xFEFF) {
      return;
    }

    this.memory[address] = value;
  }

  /**
   * Load a ROM (ArrayBuffer) into memory.
   * Parses the header, selects the right MBC, and stores the full ROM data.
   * @param {ArrayBuffer} buffer
   */
  loadROM(buffer) {
    const rom = new Uint8Array(buffer);

    // Parse header
    const cartType = rom[0x0147];
    const romSizeCode = rom[0x0148];
    const ramSizeCode = rom[0x0149];

    const romBanks = ROM_BANKS[romSizeCode] || 2;
    const ramSize = RAM_SIZES[ramSizeCode] || 0;

    // Parse title (0x0134-0x0143)
    let title = '';
    for (let i = 0x0134; i <= 0x0143; i++) {
      if (rom[i] === 0) break;
      title += String.fromCharCode(rom[i]);
    }

    this.romTitle = title;
    this.hasBattery = [0x03, 0x06, 0x09, 0x0D, 0x0F, 0x10, 0x13, 0x1B, 0x1E, 0x22, 0xFF].includes(cartType);

    console.log(`ROM: "${title}" | Type: 0x${cartType.toString(16).padStart(2, '0')} | ${romBanks} ROM banks | ${(ramSize / 1024).toFixed(0)} KB RAM | Battery: ${this.hasBattery}`);

    // Select MBC
    this.mbc = this._createMBC(cartType, rom, romBanks, ramSize);

    // Load battery save if available
    if (this.hasBattery && this.mbc.ram && this.mbc.ram.length > 0) {
      this._loadBatterySave();
    }

    // Copy bank 0 + bank 1 into flat memory for DMA and other direct accesses
    const len = Math.min(rom.length, 0x8000);
    this.memory.set(rom.subarray(0, len), 0x0000);
  }

  /**
   * Create the appropriate MBC based on cartridge type byte.
   * @param {number} type — 0x0147 value
   * @param {Uint8Array} rom
   * @param {number} romBanks
   * @param {number} ramSize
   */
  _createMBC(type, rom, romBanks, ramSize) {
    switch (type) {
      case 0x00:                         // ROM ONLY
        return new NoMBC(rom);

      case 0x01: case 0x02: case 0x03:  // MBC1 / MBC1+RAM / MBC1+RAM+BATTERY
        return new MBC1(rom, romBanks, ramSize);

      case 0x0F: case 0x10:             // MBC3+TIMER / MBC3+TIMER+RAM+BATTERY
      case 0x11: case 0x12: case 0x13:  // MBC3 / MBC3+RAM / MBC3+RAM+BATTERY
        return new MBC3(rom, romBanks, ramSize);

      case 0x19: case 0x1A: case 0x1B:  // MBC5 / MBC5+RAM / MBC5+RAM+BATTERY
      case 0x1C: case 0x1D: case 0x1E:  // MBC5+RUMBLE / +RUMBLE+RAM / +RUMBLE+RAM+BATTERY
        return new MBC5(rom, romBanks, ramSize);

      default:
        console.warn(`Unknown cartridge type 0x${type.toString(16).padStart(2, '0')}, falling back to NoMBC`);
        return new NoMBC(rom);
    }
  }

  reset() {
    this.memory.fill(0);
    this.mbc = null;
    this.romTitle = '';
    this.hasBattery = false;
    this._initIODefaults();
  }

  // ─── Battery saves (cartridge RAM persistence) ────────────────

  _saveKey() {
    return `gb_sram_${this.romTitle.replace(/[^a-zA-Z0-9]/g, '_')}`;
  }

  saveBattery() {
    if (!this.hasBattery || !this.mbc || !this.mbc.ram || this.mbc.ram.length === 0) return;
    try {
      const data = btoa(String.fromCharCode(...this.mbc.ram));
      localStorage.setItem(this._saveKey(), data);
    } catch (e) {
      console.warn('Failed to save battery RAM:', e);
    }
  }

  _loadBatterySave() {
    try {
      const data = localStorage.getItem(this._saveKey());
      if (!data) return;
      const bytes = atob(data);
      for (let i = 0; i < bytes.length && i < this.mbc.ram.length; i++) {
        this.mbc.ram[i] = bytes.charCodeAt(i);
      }
      console.log(`Battery save loaded for "${this.romTitle}"`);
    } catch (e) {
      console.warn('Failed to load battery save:', e);
    }
  }

  // ─── Save states (full snapshot) ──────────────────────────────

  _stateKey(slot) {
    return `gb_state_${this.romTitle.replace(/[^a-zA-Z0-9]/g, '_')}_${slot}`;
  }

  /** Export a full snapshot of MMU + MBC state. */
  exportState() {
    const state = {
      memory: Array.from(this.memory),
    };
    if (this.mbc && this.mbc.ram) {
      state.mbcRAM = Array.from(this.mbc.ram);
    }
    if (this.mbc) {
      state.mbcState = {};
      // Save all non-rom, non-ram MBC properties
      for (const key of Object.keys(this.mbc)) {
        if (key === 'rom' || key === 'ram') continue;
        state.mbcState[key] = this.mbc[key];
      }
    }
    return state;
  }

  /** Restore MMU + MBC state from a snapshot. */
  importState(state) {
    this.memory.set(state.memory);
    if (state.mbcRAM && this.mbc && this.mbc.ram) {
      this.mbc.ram.set(state.mbcRAM);
    }
    if (state.mbcState && this.mbc) {
      for (const [key, val] of Object.entries(state.mbcState)) {
        this.mbc[key] = val;
      }
    }
  }

  /** Set I/O registers to post-boot ROM values (DMG). */
  _initIODefaults() {
    const m = this.memory;
    m[0xFF00] = 0xCF; // P1 (joypad)
    m[0xFF01] = 0x00; // SB (serial data)
    m[0xFF02] = 0x7E; // SC (serial control)
    m[0xFF04] = 0xAB; // DIV
    m[0xFF05] = 0x00; // TIMA
    m[0xFF06] = 0x00; // TMA
    m[0xFF07] = 0xF8; // TAC
    m[0xFF0F] = 0xE1; // IF
    m[0xFF10] = 0x80; // NR10
    m[0xFF11] = 0xBF; // NR11
    m[0xFF12] = 0xF3; // NR12
    m[0xFF14] = 0xBF; // NR14
    m[0xFF16] = 0x3F; // NR21
    m[0xFF19] = 0xBF; // NR24
    m[0xFF1A] = 0x7F; // NR30
    m[0xFF1B] = 0xFF; // NR31
    m[0xFF1C] = 0x9F; // NR32
    m[0xFF1E] = 0xBF; // NR34
    m[0xFF20] = 0xFF; // NR41
    m[0xFF23] = 0xBF; // NR44
    m[0xFF24] = 0x77; // NR50
    m[0xFF25] = 0xF3; // NR51
    m[0xFF26] = 0xF1; // NR52
    m[0xFF40] = 0x91; // LCDC
    m[0xFF41] = 0x85; // STAT
    m[0xFF42] = 0x00; // SCY
    m[0xFF43] = 0x00; // SCX
    m[0xFF44] = 0x00; // LY
    m[0xFF45] = 0x00; // LYC
    m[0xFF47] = 0xFC; // BGP
    m[0xFF48] = 0xFF; // OBP0
    m[0xFF49] = 0xFF; // OBP1
    m[0xFF4A] = 0x00; // WY
    m[0xFF4B] = 0x00; // WX
    m[0xFFFF] = 0x00; // IE
  }
}
