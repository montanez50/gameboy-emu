/**
 * NoMBC — ROM Only (cartridge type 0x00)
 *
 * No bank switching. Up to 32 KB ROM, no external RAM.
 * Used by simple games like Tetris, Dr. Mario.
 */
export class NoMBC {
  /**
   * @param {Uint8Array} rom — full ROM data
   */
  constructor(rom) {
    this.rom = rom;
  }

  readROM(address) {
    return this.rom[address] || 0;
  }

  writeROM(_address, _value) {
    // No bank switching — writes are ignored
  }

  readRAM(_address) {
    return 0xFF; // no external RAM
  }

  writeRAM(_address, _value) {
    // no external RAM
  }
}
