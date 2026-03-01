/**
 * PPU — Pixel Processing Unit
 *
 * The Game Boy PPU renders 160x144 pixels at ~59.7 fps.
 * Each frame takes 70224 clock ticks (T-cycles).
 *
 * Scanline timing (456 T-cycles per line, 154 lines per frame):
 *   Mode 2 — OAM Scan      :  80 dots
 *   Mode 3 — Drawing        : 172 dots (variable, 172-289)
 *   Mode 0 — H-Blank        : 204 dots (variable)
 *   Mode 1 — V-Blank        :  10 lines (lines 144-153)
 *
 * I/O Registers:
 *   0xFF40  LCDC — LCD Control
 *     Bit 7: LCD enable
 *     Bit 6: Window tile map   (0=9800, 1=9C00)
 *     Bit 5: Window enable
 *     Bit 4: BG/Win tile data  (0=8800 signed, 1=8000 unsigned)
 *     Bit 3: BG tile map       (0=9800, 1=9C00)
 *     Bit 2: OBJ size          (0=8x8, 1=8x16)
 *     Bit 1: OBJ enable
 *     Bit 0: BG/Win enable
 *
 *   0xFF41  STAT — LCD Status
 *   0xFF42  SCY  — Scroll Y
 *   0xFF43  SCX  — Scroll X
 *   0xFF44  LY   — Current scanline (read-only)
 *   0xFF45  LYC  — LY Compare
 *   0xFF47  BGP  — BG Palette data
 *   0xFF48  OBP0 — Object Palette 0
 *   0xFF49  OBP1 — Object Palette 1
 *   0xFF4A  WY   — Window Y
 *   0xFF4B  WX   — Window X
 *
 * Tile data format (2 bits per pixel):
 *   Each tile is 8x8 pixels, 16 bytes.
 *   For each row: 2 bytes (lo, hi). Pixel color = bit from hi << 1 | bit from lo.
 */

const MODE_HBLANK = 0;
const MODE_VBLANK = 1;
const MODE_OAM    = 2;
const MODE_DRAW   = 3;

const SCREEN_WIDTH  = 160;
const SCREEN_HEIGHT = 144;
const DOTS_PER_LINE = 456;
const LINES_PER_FRAME = 154;

/** Available color palettes */
export const PALETTES = {
  dmg: [
    [0x9B, 0xBC, 0x0F, 0xFF],
    [0x8B, 0xAC, 0x0F, 0xFF],
    [0x30, 0x62, 0x30, 0xFF],
    [0x0F, 0x38, 0x0F, 0xFF],
  ],
  grayscale: [
    [0xFF, 0xFF, 0xFF, 0xFF],
    [0xAA, 0xAA, 0xAA, 0xFF],
    [0x55, 0x55, 0x55, 0xFF],
    [0x00, 0x00, 0x00, 0xFF],
  ],
  pocket: [
    [0xC4, 0xCF, 0xA1, 0xFF],
    [0x8B, 0x95, 0x6D, 0xFF],
    [0x4D, 0x53, 0x3C, 0xFF],
    [0x1F, 0x1F, 0x1F, 0xFF],
  ],
  autumn: [
    [0xF8, 0xE8, 0xC0, 0xFF],
    [0xD8, 0x98, 0x48, 0xFF],
    [0xA0, 0x48, 0x20, 0xFF],
    [0x30, 0x18, 0x08, 0xFF],
  ],
  ocean: [
    [0xE0, 0xF8, 0xF0, 0xFF],
    [0x60, 0xB8, 0xD0, 0xFF],
    [0x20, 0x60, 0x98, 0xFF],
    [0x08, 0x18, 0x40, 0xFF],
  ],
  cherry: [
    [0xF8, 0xE0, 0xE8, 0xFF],
    [0xD8, 0x80, 0xA0, 0xFF],
    [0x98, 0x38, 0x68, 0xFF],
    [0x30, 0x10, 0x20, 0xFF],
  ],
};

export class PPU {
  /**
   * @param {import('../bus/Bus.js').Bus} bus
   */
  constructor(bus) {
    this.bus = bus;

    this.mode = MODE_OAM;
    this.dot = 0;
    this.ly = 0;
    this.lyc = 0;           // 0xFF45 — LY Compare
    this._stat = 0;         // 0xFF41 — STAT register (bits 3-6 are interrupt enables)
    this.lineRendered = false;
    this.vblankTriggered = false;

    // Active color palette
    this.colors = PALETTES.dmg;

    // Track previous STAT interrupt line for edge detection
    this._statIRQLine = false;

    // Frame buffer: RGBA data for 160x144
    this.framebuffer = new Uint8ClampedArray(SCREEN_WIDTH * SCREEN_HEIGHT * 4);

    // Per-scanline BG color index buffer (used for sprite priority)
    this._bgColorLine = new Uint8Array(SCREEN_WIDTH);

    this._clearFramebuffer();
  }

  // ─── STAT register access ──────────────────────────────────

  /**
   * Read STAT (0xFF41).
   * Bits 0-1: mode flag (read-only, from PPU state)
   * Bit 2:    LYC=LY coincidence flag (read-only)
   * Bits 3-6: interrupt enable flags (read/write)
   * Bit 7:    always 1
   */
  readSTAT() {
    const coincidence = (this.ly === this.lyc) ? 0x04 : 0;
    return 0x80 | (this._stat & 0x78) | coincidence | (this.mode & 0x03);
  }

  /**
   * Write STAT (0xFF41). Only bits 3-6 are writable.
   */
  writeSTAT(value) {
    this._stat = value & 0x78; // keep bits 3-6 only
  }

  // ─── I/O register reads (shorthand) ─────────────────────────

  get lcdc() { return this.bus.read(0xFF40); }
  get scy()  { return this.bus.read(0xFF42); }
  get scx()  { return this.bus.read(0xFF43); }
  get bgp()  { return this.bus.read(0xFF47); }
  get wy()   { return this.bus.read(0xFF4A); }
  get wx()   { return this.bus.read(0xFF4B); }

  /** LCD enabled? (LCDC bit 7) */
  get lcdEnabled() { return (this.lcdc & 0x80) !== 0; }

  // ─── STAT interrupt check ──────────────────────────────────

  /**
   * Evaluate the STAT interrupt line. The Game Boy uses edge detection:
   * an interrupt is only requested when the line goes from LOW to HIGH.
   * Multiple sources are OR'd together into a single line.
   */
  _checkSTATInterrupt() {
    let line = false;

    // Mode 0 (H-Blank) interrupt — STAT bit 3
    if ((this._stat & 0x08) && this.mode === MODE_HBLANK) line = true;

    // Mode 1 (V-Blank) interrupt — STAT bit 4
    if ((this._stat & 0x10) && this.mode === MODE_VBLANK) line = true;

    // Mode 2 (OAM) interrupt — STAT bit 5
    if ((this._stat & 0x20) && this.mode === MODE_OAM) line = true;

    // LYC=LY coincidence interrupt — STAT bit 6
    if ((this._stat & 0x40) && this.ly === this.lyc) line = true;

    // Edge detection: only fire on rising edge (LOW → HIGH)
    if (line && !this._statIRQLine) {
      const ifReg = this.bus.read(0xFF0F);
      this.bus.write(0xFF0F, ifReg | 0x02); // IF bit 1 = LCD STAT
    }

    this._statIRQLine = line;
  }

  // ─── Tick ─────────────────────────────────────────────────────

  /**
   * Advance the PPU by the given number of T-cycles.
   * @param {number} ticks
   */
  tick(ticks) {
    if (!this.lcdEnabled) return;

    this.dot += ticks;

    const prevMode = this.mode;

    // Mode transitions within a scanline
    if (this.ly < SCREEN_HEIGHT) {
      if (this.dot < 80) {
        this.mode = MODE_OAM;
      } else if (this.dot < 252) {
        this.mode = MODE_DRAW;
      } else {
        // H-Blank: render the scanline once when we enter mode 0
        if (!this.lineRendered) {
          this._renderScanline();
          this.lineRendered = true;
        }
        this.mode = MODE_HBLANK;
      }
    } else {
      // Request VBlank interrupt once when entering VBlank (line 144)
      if (!this.vblankTriggered) {
        this.vblankTriggered = true;
        // Set IF bit 0 (VBlank)
        const ifReg = this.bus.read(0xFF0F);
        this.bus.write(0xFF0F, ifReg | 0x01);
      }
      this.mode = MODE_VBLANK;
    }

    // Check STAT interrupt on mode change
    if (this.mode !== prevMode) {
      this._checkSTATInterrupt();
    }

    // End of scanline
    if (this.dot >= DOTS_PER_LINE) {
      this.dot -= DOTS_PER_LINE;
      this.ly++;
      this.lineRendered = false;

      // Write LY to the I/O register so the CPU can read it
      this.bus.mmu.memory[0xFF44] = this.ly;

      if (this.ly >= LINES_PER_FRAME) {
        this.ly = 0;
        this.bus.mmu.memory[0xFF44] = 0;
        this.mode = MODE_OAM;
        this.vblankTriggered = false;
      }

      // Check STAT interrupt for LYC=LY on new scanline
      this._checkSTATInterrupt();
    }
  }

  // ─── Scanline rendering ───────────────────────────────────────

  _renderScanline() {
    const lcdc = this.lcdc;

    // Clear BG color index buffer
    this._bgColorLine.fill(0);

    // BG/Window enabled? (LCDC bit 0)
    if (lcdc & 0x01) {
      this._renderBGLine();
    }

    // Window enabled? (LCDC bit 5)
    if ((lcdc & 0x20) && this.ly >= this.wy) {
      this._renderWindowLine();
    }

    // Sprites enabled? (LCDC bit 1)
    if (lcdc & 0x02) {
      this._renderSpriteLine();
    }
  }

  /**
   * Render one scanline of the background layer.
   */
  _renderBGLine() {
    const lcdc = this.lcdc;
    const scy = this.scy;
    const scx = this.scx;
    const bgp = this.bgp;

    // Which tile map? (LCDC bit 3): 0 → 0x9800, 1 → 0x9C00
    const tileMapBase = (lcdc & 0x08) ? 0x9C00 : 0x9800;

    // Which tile data area? (LCDC bit 4): 1 → 0x8000 (unsigned), 0 → 0x8800 (signed)
    const unsignedAddr = (lcdc & 0x10) !== 0;

    const y = (this.ly + scy) & 0xFF;
    const tileRow = (y >> 3) & 31; // which row of tiles (0-31)
    const pixelY = y & 7;          // which row within the tile (0-7)

    for (let screenX = 0; screenX < SCREEN_WIDTH; screenX++) {
      const x = (screenX + scx) & 0xFF;
      const tileCol = (x >> 3) & 31;
      const pixelX = x & 7;

      // Read tile index from the tile map
      const tileIndex = this.bus.read(tileMapBase + tileRow * 32 + tileCol);

      // Calculate tile data address
      let tileAddr;
      if (unsignedAddr) {
        tileAddr = 0x8000 + tileIndex * 16;
      } else {
        // Signed: tile 0 is at 0x9000
        tileAddr = 0x9000 + (((tileIndex << 24) >> 24) * 16);
      }

      // Each row of a tile is 2 bytes
      const byteOffset = tileAddr + pixelY * 2;
      const lo = this.bus.read(byteOffset);
      const hi = this.bus.read(byteOffset + 1);

      // Extract the 2-bit color index for this pixel (bit 7 = leftmost)
      const bit = 7 - pixelX;
      const colorIndex = ((hi >> bit) & 1) << 1 | ((lo >> bit) & 1);

      // Store raw color index for sprite priority checks
      this._bgColorLine[screenX] = colorIndex;

      // Apply BGP palette
      const shade = (bgp >> (colorIndex * 2)) & 0x03;

      this._setPixel(screenX, this.ly, shade);
    }
  }

  /**
   * Render one scanline of the window layer.
   */
  _renderWindowLine() {
    const lcdc = this.lcdc;
    const bgp = this.bgp;
    const wxAdj = this.wx - 7; // WX=7 means window starts at screen x=0

    if (wxAdj >= SCREEN_WIDTH) return;

    // Window tile map (LCDC bit 6): 0 → 0x9800, 1 → 0x9C00
    const tileMapBase = (lcdc & 0x40) ? 0x9C00 : 0x9800;
    const unsignedAddr = (lcdc & 0x10) !== 0;

    const windowY = this.ly - this.wy;
    const tileRow = (windowY >> 3) & 31;
    const pixelY = windowY & 7;

    for (let screenX = Math.max(0, wxAdj); screenX < SCREEN_WIDTH; screenX++) {
      const windowX = screenX - wxAdj;
      const tileCol = (windowX >> 3) & 31;
      const pixelX = windowX & 7;

      const tileIndex = this.bus.read(tileMapBase + tileRow * 32 + tileCol);

      let tileAddr;
      if (unsignedAddr) {
        tileAddr = 0x8000 + tileIndex * 16;
      } else {
        tileAddr = 0x9000 + (((tileIndex << 24) >> 24) * 16);
      }

      const byteOffset = tileAddr + pixelY * 2;
      const lo = this.bus.read(byteOffset);
      const hi = this.bus.read(byteOffset + 1);

      const bit = 7 - pixelX;
      const colorIndex = ((hi >> bit) & 1) << 1 | ((lo >> bit) & 1);
      this._bgColorLine[screenX] = colorIndex;

      const shade = (bgp >> (colorIndex * 2)) & 0x03;

      this._setPixel(screenX, this.ly, shade);
    }
  }

  // ─── Sprite rendering ─────────────────────────────────────────

  /**
   * Render sprites (OBJ) for the current scanline.
   *
   * OAM (0xFE00-0xFE9F): 40 entries, 4 bytes each:
   *   Byte 0: Y position (screen Y + 16)
   *   Byte 1: X position (screen X + 8)
   *   Byte 2: Tile index
   *   Byte 3: Attributes
   *     Bit 7: BG priority (0=above BG, 1=behind BG colors 1-3)
   *     Bit 6: Y flip
   *     Bit 5: X flip
   *     Bit 4: Palette (0=OBP0, 1=OBP1)
   *
   * Max 10 sprites per scanline. Lower X or lower OAM index = higher priority.
   */
  _renderSpriteLine() {
    const lcdc = this.lcdc;
    const spriteHeight = (lcdc & 0x04) ? 16 : 8; // LCDC bit 2
    const ly = this.ly;

    // Collect sprites visible on this scanline (max 10)
    const sprites = [];
    for (let i = 0; i < 40 && sprites.length < 10; i++) {
      const oamAddr = 0xFE00 + i * 4;
      const yPos = this.bus.read(oamAddr) - 16;
      const xPos = this.bus.read(oamAddr + 1) - 8;

      if (ly >= yPos && ly < yPos + spriteHeight) {
        sprites.push({ oamIndex: i, x: xPos, y: yPos, addr: oamAddr });
      }
    }

    // Sort by X position ascending, then by OAM index (lower = higher priority)
    // DMG: lower X has priority; ties broken by lower OAM index
    sprites.sort((a, b) => a.x === b.x ? a.oamIndex - b.oamIndex : a.x - b.x);

    // Render in reverse order so higher-priority sprites overwrite lower
    for (let i = sprites.length - 1; i >= 0; i--) {
      const { x: xPos, y: yPos, addr: oamAddr } = sprites[i];

      let tileIndex = this.bus.read(oamAddr + 2);
      const attrs   = this.bus.read(oamAddr + 3);

      const bgPriority = (attrs & 0x80) !== 0;
      const yFlip      = (attrs & 0x40) !== 0;
      const xFlip      = (attrs & 0x20) !== 0;
      const palNum     = (attrs & 0x10) ? 0xFF49 : 0xFF48;
      const palette    = this.bus.read(palNum);

      // In 8x16 mode, bit 0 of tile index is ignored
      if (spriteHeight === 16) {
        tileIndex &= 0xFE;
      }

      // Which row of the sprite are we rendering?
      let row = ly - yPos;
      if (yFlip) {
        row = spriteHeight - 1 - row;
      }

      // Sprite tiles always start at 0x8000
      const tileAddr = 0x8000 + tileIndex * 16 + row * 2;
      const lo = this.bus.read(tileAddr);
      const hi = this.bus.read(tileAddr + 1);

      for (let px = 0; px < 8; px++) {
        const screenX = xPos + px;
        if (screenX < 0 || screenX >= SCREEN_WIDTH) continue;

        const bit = xFlip ? px : (7 - px);
        const colorIndex = ((hi >> bit) & 1) << 1 | ((lo >> bit) & 1);

        // Color 0 is transparent for sprites
        if (colorIndex === 0) continue;

        // BG priority: if set, sprite is hidden behind BG colors 1-3
        if (bgPriority && this._bgColorLine[screenX] !== 0) continue;

        const shade = (palette >> (colorIndex * 2)) & 0x03;
        this._setPixel(screenX, ly, shade);
      }
    }
  }

  // ─── Pixel output ─────────────────────────────────────────────

  _setPixel(x, y, shade) {
    const offset = (y * SCREEN_WIDTH + x) * 4;
    const color = this.colors[shade];
    this.framebuffer[offset]     = color[0];
    this.framebuffer[offset + 1] = color[1];
    this.framebuffer[offset + 2] = color[2];
    this.framebuffer[offset + 3] = color[3];
  }

  _clearFramebuffer() {
    const [r, g, b, a] = this.colors[0];
    for (let i = 0; i < SCREEN_WIDTH * SCREEN_HEIGHT; i++) {
      const offset = i * 4;
      this.framebuffer[offset]     = r;
      this.framebuffer[offset + 1] = g;
      this.framebuffer[offset + 2] = b;
      this.framebuffer[offset + 3] = a;
    }
  }

  /** Change the active color palette */
  setPalette(name) {
    if (PALETTES[name]) {
      this.colors = PALETTES[name];
    }
  }

  reset() {
    this.mode = MODE_OAM;
    this.dot = 0;
    this.ly = 0;
    this.lyc = 0;
    this._stat = 0;
    this.lineRendered = false;
    this.vblankTriggered = false;
    this._statIRQLine = false;
    this._clearFramebuffer();
  }

  exportState() {
    return { mode: this.mode, dot: this.dot, ly: this.ly, lyc: this.lyc,
             _stat: this._stat, lineRendered: this.lineRendered,
             vblankTriggered: this.vblankTriggered, _statIRQLine: this._statIRQLine };
  }

  importState(s) {
    this.mode = s.mode; this.dot = s.dot; this.ly = s.ly;
    this.lyc = s.lyc ?? 0; this._stat = s._stat ?? 0;
    this.lineRendered = s.lineRendered; this.vblankTriggered = s.vblankTriggered;
    this._statIRQLine = s._statIRQLine ?? false;
  }
}
