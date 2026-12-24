import { isEditableTarget } from '../dom';
import { ControlType } from '../types';
import { findStandardGamepad } from './gamepadApi';

/**
 * The input skeleton every game's control set shares: the keyboard binding
 * and its teardown, the standard gamepad and its index cache, and the rule
 * that a key typed in a form field never drives anything.
 *
 * A subclass owns the channels it exposes and what each movement key sets.
 * The channel list is a contract — a brain's output count is derived from
 * `Object.keys(controls)` — so this class must never add an enumerable field
 * of its own. Every piece of shared state is a real private, which
 * `Object.keys` does not see, and the hooks are prototype methods.
 */
export abstract class DriveControls {
  /** the bound handlers, kept so dispose() can remove them again */
  #keydown: ((event: KeyboardEvent) => void) | undefined;
  #keyup: ((event: KeyboardEvent) => void) | undefined;
  /** the pad found last frame, so a controller that moves port keeps driving */
  #gamepadIndex: number | undefined;
  #gamepadEnabled = false;

  /** Public on purpose: a subclass that declares no constructor of its own
   *  inherits this one, visibility and all, and `abstract` already stops
   *  anyone constructing the base directly. */
  constructor(type: ControlType) {
    this.#gamepadEnabled = type === ControlType.HUMAN;
    if (type === ControlType.KEYS || type === ControlType.HUMAN)
      this.#bindKeyboard();
  }

  /** True when a human keyboard or gamepad may drive this control set. */
  protected get gamepadEnabled(): boolean {
    return this.#gamepadEnabled;
  }

  /** Read the browser's standard gamepad mapping, sticking to the pad found
   *  last frame. Undefined when none is connected; the cache is cleared then,
   *  so the next frame starts over. */
  protected pollGamepad(): Gamepad | undefined {
    const found = findStandardGamepad(this.#gamepadIndex);
    if (!found) {
      this.#gamepadIndex = undefined;
      return undefined;
    }
    this.#gamepadIndex = found.index;
    return found.pad;
  }

  #bindKeyboard() {
    const down = (event: KeyboardEvent) => {
      // typing in a form field never drives the game
      if (isEditableTarget(event.target)) return;
      this.onKeyDown(event);
    };
    const up = (event: KeyboardEvent) => {
      // no editable-target guard here on purpose: a key released after the
      // focus moved into a form field must still clear its channel
      this.onKeyUp(event);
    };
    this.#keydown = down;
    this.#keyup = up;
    document.addEventListener('keydown', down);
    document.addEventListener('keyup', up);
  }

  /** One movement key went down, outside a form field. */
  protected abstract onKeyDown(event: KeyboardEvent): void;

  /** One movement key came up, wherever the focus is. */
  protected abstract onKeyUp(event: KeyboardEvent): void;

  /** The control set is going away. The listeners and the pad cache are
   *  already gone; a subclass clears its own channels here. */
  protected onDispose(): void {}

  public dispose() {
    if (this.#keydown) document.removeEventListener('keydown', this.#keydown);
    if (this.#keyup) document.removeEventListener('keyup', this.#keyup);
    this.#keydown = undefined;
    this.#keyup = undefined;
    this.#gamepadIndex = undefined;
    this.onDispose();
  }
}
