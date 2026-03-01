/**
 * Joypad — Game Boy button input
 *
 * Register 0xFF00 (P1/JOYP):
 *
 *   Bit 5: Select action buttons    (0 = selected)
 *   Bit 4: Select direction buttons (0 = selected)
 *   Bit 3: Down  or Start   (0 = pressed)
 *   Bit 2: Up    or Select  (0 = pressed)
 *   Bit 1: Left  or B       (0 = pressed)
 *   Bit 0: Right or A       (0 = pressed)
 *
 * Note: bits are active-LOW (0 = pressed/selected).
 *
 * Default keyboard mapping:
 *   Arrow keys → D-pad (Up, Down, Left, Right)
 *   Z          → A
 *   X          → B
 *   Enter      → Start
 *   Shift      → Select
 */
export class Joypad {
  constructor() {
    // Column select (written by the game via P1 bits 4-5)
    this._select = 0x30; // nothing selected

    // Button state: true = pressed
    this.right  = false;
    this.left   = false;
    this.up     = false;
    this.down   = false;
    this.a      = false;
    this.b      = false;
    this.start  = false;
    this.select = false;

    this._bindKeys();
  }

  /**
   * Read P1 register (0xFF00).
   * Returns the current state based on which column is selected.
   */
  read() {
    let result = this._select | 0xCF; // bits 6-7 always 1, bits 0-3 default to 1 (unpressed)

    if (!(this._select & 0x10)) {
      // Direction buttons selected (bit 4 = 0)
      if (this.right) result &= ~0x01;
      if (this.left)  result &= ~0x02;
      if (this.up)    result &= ~0x04;
      if (this.down)  result &= ~0x08;
    }

    if (!(this._select & 0x20)) {
      // Action buttons selected (bit 5 = 0)
      if (this.a)      result &= ~0x01;
      if (this.b)      result &= ~0x02;
      if (this.select) result &= ~0x04;
      if (this.start)  result &= ~0x08;
    }

    return result;
  }

  /**
   * Write to P1 register (0xFF00).
   * Only bits 4-5 are writable (column select).
   */
  write(value) {
    this._select = value & 0x30;
  }

  _bindKeys() {
    if (typeof window === 'undefined') return;

    window.addEventListener('keydown', (e) => {
      const mapped = this._mapKey(e.key);
      if (mapped) {
        e.preventDefault();
        this[mapped] = true;
      }
    });

    window.addEventListener('keyup', (e) => {
      const mapped = this._mapKey(e.key);
      if (mapped) {
        e.preventDefault();
        this[mapped] = false;
      }
    });
  }

  /**
   * Map a keyboard key to a Game Boy button name.
   * @param {string} key — KeyboardEvent.key
   * @returns {string|null} button property name or null
   */
  _mapKey(key) {
    switch (key) {
      case 'ArrowRight': return 'right';
      case 'ArrowLeft':  return 'left';
      case 'ArrowUp':    return 'up';
      case 'ArrowDown':  return 'down';
      case 'z': case 'Z': return 'a';
      case 'x': case 'X': return 'b';
      case 'Enter':       return 'start';
      case 'Shift':       return 'select';
      default: return null;
    }
  }

  reset() {
    this._select = 0x30;
    this.right = this.left = this.up = this.down = false;
    this.a = this.b = this.start = this.select = false;
  }
}
