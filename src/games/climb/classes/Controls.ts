import { DriveControls } from '../../../utilities/inputs/DriveControls';
import { moveDirectionOf } from '../../../utilities/inputs/moveKeys';
import { applyDeadzone } from '../../../utilities/math';

/**
 * Climb controls: left, right and jump. Arrows/WASD and the left stick move,
 * Space / the primary button jumps. An AI brain writes the three channels;
 * the class has only those three enumerable fields on purpose — a brain's
 * output count is derived from `Object.keys(controls)`.
 */
export class Controls extends DriveControls {
  /** move left, 0..1 from the keys or a brain output */
  public left: number = 0;
  /** move right, 0..1 from the keys or a brain output */
  public right: number = 0;
  /** the jump channel: 1 while held, by a brain output or a live press */
  public jump: number = 0;
  #keyboardLeft = 0;
  #keyboardRight = 0;
  #gamepadLeft = 0;
  #gamepadRight = 0;
  #spaceHeld = false;
  #primaryHeld = false;
  #brainJumpHeld = false;
  /** set once the player drives with the keyboard or gamepad; main.ts reads
   *  it to decide whether the camera stays on the human player */
  #playerActive = false;

  /** True once the player has given any driving input. The camera follows
   *  the best-scoring player until then, and the human player afterwards. */
  public get playerActive() {
    return this.#playerActive;
  }

  /** Whether the jump channel is currently held, whatever drives it. The HUD
   *  timeline samples this once per rendered frame. */
  public get jumpHeld() {
    return this.jump > 0.5 || this.#spaceHeld || this.#primaryHeld;
  }

  /** A brain writes its jump output here: held above 0.5 counts as pressed.
   *  Player.ts edge-detects it against the previous frame. */
  public writeJump(pressed: number) {
    this.#brainJumpHeld = pressed > 0.5;
    this.jump = this.#brainJumpHeld ? 1 : 0;
  }

  #syncOutputs() {
    this.left = Math.max(
      0,
      Math.min(1, this.#keyboardLeft + this.#gamepadLeft),
    );
    this.right = Math.max(
      0,
      Math.min(1, this.#keyboardRight + this.#gamepadRight),
    );
  }

  /** Polling is intentional: Gamepad API values are stateful and must be read
   *  during the simulation frame rather than inferred from browser events. */
  public update() {
    if (!this.gamepadEnabled) return;

    const pad = this.pollGamepad();
    if (!pad) {
      this.#gamepadLeft = 0;
      this.#gamepadRight = 0;
      this.#primaryHeld = false;
      this.#syncOutputs();
      return;
    }

    // standard mapping: left stick is axes 0 (x) and 1 (y, positive down)
    const axis = applyDeadzone(pad.axes[0] || 0);
    const dpadLeft = pad.buttons[14]?.pressed ? 1 : 0;
    const dpadRight = pad.buttons[15]?.pressed ? 1 : 0;
    this.#gamepadLeft = Math.max(axis < 0 ? -axis : 0, dpadLeft);
    this.#gamepadRight = Math.max(Math.max(axis, 0), dpadRight);

    const primary = pad.buttons[0]?.pressed ?? false;
    if (primary && !this.#primaryHeld) this.#playerActive = true;
    this.#primaryHeld = primary;
    if (this.#gamepadLeft !== 0 || this.#gamepadRight !== 0 || primary)
      this.#playerActive = true;
    this.#syncOutputs();
  }

  /** what a movement key sets: climb only steers, so up and down are no-ops */
  #keyToAxis(key: string): 'left' | 'right' | undefined {
    const direction = moveDirectionOf(key);
    return direction === 'left' || direction === 'right'
      ? direction
      : undefined;
  }

  /** Arrows/WASD move; Space jumps without repeating while held. */
  protected onKeyDown(event: KeyboardEvent) {
    if (event.code === 'Space' || event.key === ' ') {
      event.preventDefault();
      this.#playerActive = true;
      this.#spaceHeld = true;
      return;
    }
    const axis = this.#keyToAxis(event.key);
    if (axis === undefined) return;
    event.preventDefault();
    this.#playerActive = true;
    if (axis === 'left') this.#keyboardLeft = 1;
    else this.#keyboardRight = 1;
    this.#syncOutputs();
  }

  protected onKeyUp(event: KeyboardEvent) {
    if (event.code === 'Space' || event.key === ' ') {
      this.#spaceHeld = false;
      return;
    }
    const axis = this.#keyToAxis(event.key);
    if (axis === undefined) return;
    if (axis === 'left') this.#keyboardLeft = 0;
    else this.#keyboardRight = 0;
    this.#syncOutputs();
  }

  protected onDispose() {
    this.#spaceHeld = false;
    this.#primaryHeld = false;
    this.#brainJumpHeld = false;
    this.jump = 0;
    this.#gamepadLeft = 0;
    this.#gamepadRight = 0;
    this.#keyboardLeft = 0;
    this.#keyboardRight = 0;
    this.#syncOutputs();
  }
}
