/**
 * Bus — Central data mediator
 *
 * All components (CPU, PPU, etc.) read/write through the Bus.
 * The Bus routes requests to the appropriate device (MMU, I/O, VRAM…).
 * This keeps each component decoupled from every other.
 *
 * I/O routing (0xFF00–0xFF7F):
 *   0xFF04-0xFF07  → Timer (DIV, TIMA, TMA, TAC)
 *   0xFF0F         → IF (Interrupt Flag)
 *   0xFF40-0xFF4B  → PPU (LCDC, STAT, SCY, SCX, LY, LYC, BGP, OBP0/1, WY, WX)
 *   0xFFFF         → IE (Interrupt Enable)
 *   Everything else falls through to MMU.
 */
export class Bus {
  /**
   * @param {import('../mmu/MMU.js').MMU} mmu
   */
  constructor(mmu) {
    this.mmu = mmu;
    this.ppu = null;    // attached later
    this.timer = null;  // attached later
    this.joypad = null; // attached later
    this.apu = null;    // attached later
  }

  /**
   * Read a byte from the 16-bit address space.
   * @param {number} address
   * @returns {number} 8-bit value
   */
  read(address) {
    // Joypad
    if (address === 0xFF00 && this.joypad) {
      return this.joypad.read();
    }

    // Timer registers
    if (address >= 0xFF04 && address <= 0xFF07 && this.timer) {
      return this.timer.read(address);
    }

    // APU registers (0xFF10-0xFF26) + Wave RAM (0xFF30-0xFF3F)
    if (this.apu && ((address >= 0xFF10 && address <= 0xFF26) || (address >= 0xFF30 && address <= 0xFF3F))) {
      return this.apu.read(address);
    }

    // PPU registers
    if (this.ppu) {
      if (address === 0xFF41) return this.ppu.readSTAT();
      if (address === 0xFF44) return this.ppu.ly;
      if (address === 0xFF45) return this.ppu.lyc;
    }

    return this.mmu.read8(address);
  }

  /**
   * Write a byte to the 16-bit address space.
   * @param {number} address
   * @param {number} value — 8-bit
   */
  write(address, value) {
    // Joypad
    if (address === 0xFF00 && this.joypad) {
      this.joypad.write(value);
      return;
    }

    // Timer registers
    if (address >= 0xFF04 && address <= 0xFF07 && this.timer) {
      this.timer.write(address, value);
      return;
    }

    // APU registers + Wave RAM
    if (this.apu && ((address >= 0xFF10 && address <= 0xFF26) || (address >= 0xFF30 && address <= 0xFF3F))) {
      this.apu.write(address, value);
      return;
    }

    // PPU registers
    if (this.ppu) {
      if (address === 0xFF41) { this.ppu.writeSTAT(value); return; }
      if (address === 0xFF44) { return; } // LY is read-only
      if (address === 0xFF45) { this.ppu.lyc = value; return; }
    }

    // OAM DMA Transfer — writing to 0xFF46 triggers a copy of 160 bytes
    // from source (value * 0x100) into OAM (0xFE00-0xFE9F).
    // On real hardware this takes 160 M-cycles, but we do it instantly.
    if (address === 0xFF46) {
      const source = value << 8; // e.g. value=0xC0 → source=0xC000
      for (let i = 0; i < 160; i++) {
        this.mmu.memory[0xFE00 + i] = this.mmu.read8(source + i);
      }
      this.mmu.memory[0xFF46] = value;
      return;
    }

    this.mmu.write8(address, value);
  }

  /**
   * Read a 16-bit little-endian word (low byte first).
   * @param {number} address
   * @returns {number} 16-bit value
   */
  read16(address) {
    const lo = this.read(address);
    const hi = this.read(address + 1);
    return (hi << 8) | lo;
  }

  /**
   * Write a 16-bit little-endian word.
   * @param {number} address
   * @param {number} value — 16-bit
   */
  write16(address, value) {
    this.write(address, value & 0xFF);
    this.write(address + 1, (value >> 8) & 0xFF);
  }
}
