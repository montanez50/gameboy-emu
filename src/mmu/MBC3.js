/**
 * MBC3 — Memory Bank Controller 3
 *
 * Cartridge types: 0x0F, 0x10, 0x11, 0x12, 0x13
 * Supports up to 2 MB ROM (128 banks), 32 KB RAM (4 banks), and optional RTC.
 * Used by Pokemon Gold/Silver/Crystal, Zelda: Oracle games, etc.
 *
 * Write regions:
 *   0x0000-0x1FFF  → RAM/RTC Enable (0x0A = enable, else disable)
 *   0x2000-0x3FFF  → ROM Bank Number (7 bits, 0x01-0x7F)
 *   0x4000-0x5FFF  → RAM Bank (0x00-0x03) or RTC Register Select (0x08-0x0C)
 *   0x6000-0x7FFF  → Latch Clock Data (write 0x00 then 0x01)
 *
 * Read behavior:
 *   0x0000-0x3FFF  → ROM Bank 0 (always fixed)
 *   0x4000-0x7FFF  → ROM Bank N
 *   0xA000-0xBFFF  → External RAM bank or RTC register
 */
export class MBC3 {
  /**
   * @param {Uint8Array} rom
   * @param {number} romBanks
   * @param {number} ramSize
   */
  constructor(rom, romBanks, ramSize) {
    this.rom = rom;
    this.romBanks = romBanks;
    this.ram = new Uint8Array(ramSize || 0);

    this.ramEnabled = false;
    this.romBank = 1;        // 7-bit (1-127)
    this.ramBank = 0;        // 0-3 for RAM, 0x08-0x0C for RTC

    // RTC registers
    this.rtcSeconds = 0;
    this.rtcMinutes = 0;
    this.rtcHours   = 0;
    this.rtcDaysLo  = 0;
    this.rtcDaysHi  = 0;     // bit 0: day counter MSB, bit 6: halt, bit 7: day overflow

    this._latchReady = false;
  }

  readROM(address) {
    if (address < 0x4000) {
      return this.rom[address] || 0;
    }

    // 0x4000-0x7FFF
    const bank = this.romBank % this.romBanks;
    const offset = bank * 0x4000 + (address - 0x4000);
    return this.rom[offset] || 0;
  }

  writeROM(address, value) {
    if (address < 0x2000) {
      // RAM/RTC Enable
      this.ramEnabled = (value & 0x0F) === 0x0A;
    } else if (address < 0x4000) {
      // ROM Bank Number
      let bank = value & 0x7F;
      if (bank === 0) bank = 1;
      this.romBank = bank;
    } else if (address < 0x6000) {
      // RAM Bank or RTC Register Select
      this.ramBank = value;
    } else {
      // Latch Clock Data: write 0x00 then 0x01
      if (value === 0x00) {
        this._latchReady = true;
      } else if (value === 0x01 && this._latchReady) {
        this._latchReady = false;
        this._latchRTC();
      }
    }
  }

  readRAM(address) {
    if (!this.ramEnabled) return 0xFF;

    // RTC register mapped
    if (this.ramBank >= 0x08 && this.ramBank <= 0x0C) {
      return this._readRTC(this.ramBank);
    }

    // Normal RAM
    if (this.ram.length === 0) return 0xFF;
    const bank = this.ramBank & 0x03;
    const offset = bank * 0x2000 + (address - 0xA000);
    return this.ram[offset % this.ram.length] || 0;
  }

  writeRAM(address, value) {
    if (!this.ramEnabled) return;

    // RTC register mapped
    if (this.ramBank >= 0x08 && this.ramBank <= 0x0C) {
      this._writeRTC(this.ramBank, value);
      return;
    }

    // Normal RAM
    if (this.ram.length === 0) return;
    const bank = this.ramBank & 0x03;
    const offset = bank * 0x2000 + (address - 0xA000);
    this.ram[offset % this.ram.length] = value;
  }

  _readRTC(reg) {
    switch (reg) {
      case 0x08: return this.rtcSeconds;
      case 0x09: return this.rtcMinutes;
      case 0x0A: return this.rtcHours;
      case 0x0B: return this.rtcDaysLo;
      case 0x0C: return this.rtcDaysHi;
      default:   return 0xFF;
    }
  }

  _writeRTC(reg, value) {
    switch (reg) {
      case 0x08: this.rtcSeconds = value & 0x3F; break;
      case 0x09: this.rtcMinutes = value & 0x3F; break;
      case 0x0A: this.rtcHours   = value & 0x1F; break;
      case 0x0B: this.rtcDaysLo  = value; break;
      case 0x0C: this.rtcDaysHi  = value & 0xC1; break;
    }
  }

  /** Latch current time into RTC registers. */
  _latchRTC() {
    const now = new Date();
    this.rtcSeconds = now.getSeconds();
    this.rtcMinutes = now.getMinutes();
    this.rtcHours   = now.getHours();
    // Days counter is persistent across sessions — simplified to 0 for now
  }
}
