/**
 * MBC1 — Memory Bank Controller 1
 *
 * Cartridge types: 0x01, 0x02, 0x03
 * Supports up to 2 MB ROM (128 banks) and 32 KB RAM (4 banks).
 *
 * Memory regions and write behavior:
 *   0x0000-0x1FFF  → RAM Enable     (write 0x0A to enable, else disable)
 *   0x2000-0x3FFF  → ROM Bank Number (lower 5 bits, 0x01-0x1F)
 *   0x4000-0x5FFF  → RAM Bank / Upper ROM bits (2 bits)
 *   0x6000-0x7FFF  → Banking Mode   (0 = ROM mode, 1 = RAM mode)
 *
 * Read behavior:
 *   0x0000-0x3FFF  → ROM Bank 0 (fixed in mode 0; bankable in mode 1)
 *   0x4000-0x7FFF  → ROM Bank N (selected by register)
 *   0xA000-0xBFFF  → External RAM (if enabled)
 */
export class MBC1 {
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
    this.romBank = 1;       // 5-bit register (1-31)
    this.ramBank = 0;       // 2-bit register (0-3)
    this.bankingMode = 0;   // 0 = ROM mode, 1 = RAM mode
  }

  readROM(address) {
    if (address < 0x4000) {
      // Bank 0 (in mode 1 with large ROMs, upper bits apply)
      if (this.bankingMode === 1) {
        const bank = (this.ramBank << 5) % this.romBanks;
        return this.rom[bank * 0x4000 + address] || 0;
      }
      return this.rom[address] || 0;
    }

    // 0x4000-0x7FFF: switchable bank
    const bank = this._effectiveROMBank();
    const offset = bank * 0x4000 + (address - 0x4000);
    return this.rom[offset] || 0;
  }

  writeROM(address, value) {
    if (address < 0x2000) {
      // RAM Enable
      this.ramEnabled = (value & 0x0F) === 0x0A;
    } else if (address < 0x4000) {
      // ROM Bank Number (lower 5 bits)
      let bank = value & 0x1F;
      if (bank === 0) bank = 1; // bank 0 maps to bank 1
      this.romBank = bank;
    } else if (address < 0x6000) {
      // RAM Bank / Upper ROM bits
      this.ramBank = value & 0x03;
    } else {
      // Banking Mode Select
      this.bankingMode = value & 0x01;
    }
  }

  readRAM(address) {
    if (!this.ramEnabled || this.ram.length === 0) return 0xFF;

    const bank = this.bankingMode === 1 ? this.ramBank : 0;
    const offset = bank * 0x2000 + (address - 0xA000);
    return this.ram[offset % this.ram.length] || 0;
  }

  writeRAM(address, value) {
    if (!this.ramEnabled || this.ram.length === 0) return;

    const bank = this.bankingMode === 1 ? this.ramBank : 0;
    const offset = bank * 0x2000 + (address - 0xA000);
    this.ram[offset % this.ram.length] = value;
  }

  /** Calculate the effective ROM bank for 0x4000-0x7FFF reads. */
  _effectiveROMBank() {
    let bank = (this.ramBank << 5) | this.romBank;
    return bank % this.romBanks;
  }
}
