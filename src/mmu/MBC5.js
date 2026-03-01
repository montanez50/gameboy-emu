/**
 * MBC5 — Memory Bank Controller 5
 *
 * Cartridge types: 0x19-0x1E
 * Supports up to 8 MB ROM (512 banks) and 128 KB RAM (16 banks).
 *
 * Write behavior:
 *   0x0000-0x1FFF → RAM Enable (0x0A = enable)
 *   0x2000-0x2FFF → ROM Bank Number (lower 8 bits)
 *   0x3000-0x3FFF → ROM Bank Number (bit 8, the 9th bit)
 *   0x4000-0x5FFF → RAM Bank Number (0x00-0x0F)
 *
 * Read behavior:
 *   0x0000-0x3FFF → ROM Bank 0 (always fixed)
 *   0x4000-0x7FFF → ROM Bank N (selected by register, bank 0 IS valid)
 *   0xA000-0xBFFF → External RAM (if enabled)
 */
export class MBC5 {
  /**
   * @param {Uint8Array} rom
   * @param {number} romBanks — total number of 16 KB ROM banks
   * @param {number} ramSize  — total external RAM in bytes
   */
  constructor(rom, romBanks, ramSize) {
    this.rom = rom;
    this.romBanks = romBanks;
    this.ram = new Uint8Array(ramSize || 0);

    this.ramEnabled = false;
    this.romBankLo = 1;   // lower 8 bits of ROM bank (0x00-0xFF)
    this.romBankHi = 0;   // bit 8 of ROM bank (0 or 1)
    this.ramBank = 0;     // 4-bit register (0x00-0x0F)
  }

  readROM(address) {
    if (address < 0x4000) {
      return this.rom[address] || 0;
    }

    // 0x4000-0x7FFF: switchable bank
    const bank = ((this.romBankHi << 8) | this.romBankLo) % this.romBanks;
    const offset = bank * 0x4000 + (address - 0x4000);
    return this.rom[offset] || 0;
  }

  writeROM(address, value) {
    if (address < 0x2000) {
      this.ramEnabled = (value & 0x0F) === 0x0A;
    } else if (address < 0x3000) {
      this.romBankLo = value;
    } else if (address < 0x4000) {
      this.romBankHi = value & 0x01;
    } else if (address < 0x6000) {
      this.ramBank = value & 0x0F;
    }
  }

  readRAM(address) {
    if (!this.ramEnabled || this.ram.length === 0) return 0xFF;

    const offset = this.ramBank * 0x2000 + (address - 0xA000);
    return this.ram[offset % this.ram.length] || 0;
  }

  writeRAM(address, value) {
    if (!this.ramEnabled || this.ram.length === 0) return;

    const offset = this.ramBank * 0x2000 + (address - 0xA000);
    this.ram[offset % this.ram.length] = value;
  }
}
