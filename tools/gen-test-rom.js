/**
 * Generates a test ROM that draws visible tiles on screen.
 * Run: node tools/gen-test-rom.js
 * Output: test.gb
 *
 * What this ROM does:
 * 1. Sets up the stack pointer
 * 2. Writes 4 tile patterns into VRAM (0x8000)
 * 3. Fills the BG tile map (0x9800) with a checkerboard pattern
 * 4. Configures the BGP palette
 * 5. Enables the LCD
 * 6. Loops forever
 */
const fs = require('fs');

const rom = new Uint8Array(0x8000);
let pc = 0x0100;

function emit(b)    { rom[pc++] = b; }
function emit16(w)  { emit(w & 0xFF); emit((w >> 8) & 0xFF); }

// ── LD SP, 0xFFFE ──
emit(0x31); emit16(0xFFFE);

// ════════════════════════════════════════════════════
// Step 1: Write tile data to VRAM (0x8000)
// Each tile = 16 bytes (8 rows, 2 bytes per row)
// ════════════════════════════════════════════════════

// Tile 0: Solid lightest (all 0s) — 16 bytes of 0x00
emit(0x21); emit16(0x8000);   // LD HL, 0x8000
emit(0x06); emit(16);         // LD B, 16 (counter)
// loop_tile0:
const loopTile0 = pc;
emit(0x3E); emit(0x00);       // LD A, 0x00
emit(0x22);                    // LD (HL+), A
emit(0x05);                    // DEC B
emit(0x20);                    // JR NZ, loop_tile0
emit((loopTile0 - (pc + 1)) & 0xFF);

// Tile 1: Checkerboard pattern
// Row pattern alternates: 0xAA/0x55 gives a nice checker
const tile1Addr = pc;
emit(0x06); emit(4);          // LD B, 4 (4 pairs of rows)
// loop_tile1:
const loopTile1 = pc;
// Even row: lo=0xAA, hi=0x55
emit(0x3E); emit(0xAA);       // LD A, 0xAA
emit(0x22);                    // LD (HL+), A
emit(0x3E); emit(0x55);       // LD A, 0x55
emit(0x22);                    // LD (HL+), A
// Odd row: lo=0x55, hi=0xAA
emit(0x3E); emit(0x55);       // LD A, 0x55
emit(0x22);                    // LD (HL+), A
emit(0x3E); emit(0xAA);       // LD A, 0xAA
emit(0x22);                    // LD (HL+), A
emit(0x05);                    // DEC B
emit(0x20);                    // JR NZ, loop_tile1
emit((loopTile1 - (pc + 1)) & 0xFF);

// Tile 2: Horizontal stripes (alternating dark/light rows)
emit(0x06); emit(4);          // LD B, 4
// loop_tile2:
const loopTile2 = pc;
emit(0x3E); emit(0xFF);       // LD A, 0xFF (dark row)
emit(0x22);                    // LD (HL+), A
emit(0x22);                    // LD (HL+), A
emit(0x3E); emit(0x00);       // LD A, 0x00 (light row)
emit(0x22);                    // LD (HL+), A
emit(0x22);                    // LD (HL+), A
emit(0x05);                    // DEC B
emit(0x20);                    // JR NZ, loop_tile2
emit((loopTile2 - (pc + 1)) & 0xFF);

// Tile 3: Solid darkest (all 0xFF)
emit(0x06); emit(16);         // LD B, 16
// loop_tile3:
const loopTile3 = pc;
emit(0x3E); emit(0xFF);       // LD A, 0xFF
emit(0x22);                    // LD (HL+), A
emit(0x05);                    // DEC B
emit(0x20);                    // JR NZ, loop_tile3
emit((loopTile3 - (pc + 1)) & 0xFF);

// ════════════════════════════════════════════════════
// Step 2: Fill BG tile map (0x9800) — 32x32 = 1024 tiles
// Checkerboard using tiles 0-3
// ════════════════════════════════════════════════════

emit(0x21); emit16(0x9800);   // LD HL, 0x9800
emit(0x11); emit16(0x9C00);   // LD DE, 0x9C00 (end of tile map)

// loop_map:
const loopMap = pc;

// Calculate checkerboard: alternate based on (row + col)
// Simple approach: alternate tile 1 and tile 2 every other tile
// Use C as row counter, we'll use a simpler pattern

// For even positions: tile 1, for odd: tile 2
// We use L (low byte of HL) to determine even/odd
emit(0x7D);                    // LD A, L
emit(0xE6); emit(0x01);       // AND 0x01 — check bit 0
emit(0x28); emit(0x04);       // JR Z, +4 (even → tile 1)
// Odd:
emit(0x3E); emit(0x02);       // LD A, 2
emit(0x18); emit(0x02);       // JR +2 (skip even)
// Even:
emit(0x3E); emit(0x01);       // LD A, 1

emit(0x22);                    // LD (HL+), A

// Check if HL reached DE (0x9C00)
emit(0x7C);                    // LD A, H
emit(0xBA);                    // CP D
emit(0x20); emit((loopMap - (pc + 1)) & 0xFF); // JR NZ, loop_map
emit(0x7D);                    // LD A, L
emit(0xBB);                    // CP E
emit(0x20); emit((loopMap - (pc + 1)) & 0xFF); // JR NZ, loop_map

// ════════════════════════════════════════════════════
// Step 3: Set palette BGP (0xFF47)
// Standard palette: 0=lightest, 3=darkest → 0xE4 = 11 10 01 00
// ════════════════════════════════════════════════════

emit(0x3E); emit(0xE4);       // LD A, 0xE4
emit(0xE0); emit(0x47);       // LDH (0xFF47), A

// ════════════════════════════════════════════════════
// Step 4: Set scroll to 0,0
// ════════════════════════════════════════════════════

emit(0x3E); emit(0x00);       // LD A, 0
emit(0xE0); emit(0x42);       // LDH (0xFF42), A  — SCY = 0
emit(0xE0); emit(0x43);       // LDH (0xFF43), A  — SCX = 0

// ════════════════════════════════════════════════════
// Step 5: Enable LCD — LCDC = 0x91
// Bit 7: LCD on
// Bit 4: BG tile data at 0x8000 (unsigned)
// Bit 0: BG enabled
// ════════════════════════════════════════════════════

emit(0x3E); emit(0x91);       // LD A, 0x91
emit(0xE0); emit(0x40);       // LDH (0xFF40), A

// ════════════════════════════════════════════════════
// Step 6: Infinite loop
// ════════════════════════════════════════════════════

emit(0x18); emit(0xFE);       // JR -2 (loop forever)

fs.writeFileSync('test.gb', rom);
console.log(`Test ROM written: test.gb (${rom.length} bytes)`);
console.log(`Code: 0x0100 — 0x${(pc - 1).toString(16).padStart(4, '0')}`);
console.log('');
console.log('What it does:');
console.log('  1. Writes 4 tile patterns to VRAM 0x8000');
console.log('  2. Fills BG map 0x9800 with checkerboard');
console.log('  3. Sets BGP palette = 0xE4');
console.log('  4. Enables LCD (LCDC = 0x91)');
console.log('  5. Loops forever');
