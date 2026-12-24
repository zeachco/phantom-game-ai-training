import { DriveControls } from '../../../utilities/inputs/DriveControls';
import { moveDirectionOf } from '../../../utilities/inputs/moveKeys';
import { applyDeadzone, clamp } from '../../../utilities/math';
import { ControlType } from '../../../utilities/types';

export class Controls extends DriveControls {
  /** signed throttle: > 0 gas, < 0 brake / reverse, 0 neutral — floats welcome */
  public throttle: number = 0;
  public left: number = 0;
  public right: number = 0;
  /** held throttle directions: releasing one key must not clear the other */
  #gasHeld = false;
  #reverseHeld = false;
  #keyboardLeft = 0;
  #keyboardRight = 0;
  #gamepadThrottle = 0;
  #gamepadLeft = 0;
  #gamepadRight = 0;

  constructor(type: ControlType) {
    super(type);
    if (type === ControlType.DUMMY) this.throttle = 1;
  }

  #syncOutputs() {
    const gas = Math.max(
      this.#gasHeld ? 1 : 0,
      Math.max(this.#gamepadThrottle, 0),
    );
    const reverse = Math.max(
      this.#reverseHeld ? 1 : 0,
      this.#gamepadThrottle < 0 ? -this.#gamepadThrottle : 0,
    );
    this.throttle = gas > 0 ? gas : reverse > 0 ? -reverse : 0;
    this.left = Math.max(this.#keyboardLeft, this.#gamepadLeft);
    this.right = Math.max(this.#keyboardRight, this.#gamepadRight);
  }

  #buttonValue(pad: Gamepad, index: number) {
    const button = pad.buttons[index];
    if (!button) return 0;
    return clamp(button.value || (button.pressed ? 1 : 0), 0, 1);
  }

  /** Polling is intentional: Gamepad API values are stateful and must be read
   *  during the simulation frame rather than inferred from browser events. */
  public update() {
    if (!this.gamepadEnabled) return;

    const pad = this.pollGamepad();
    if (!pad) {
      this.#gamepadThrottle = 0;
      this.#gamepadLeft = 0;
      this.#gamepadRight = 0;
      this.#syncOutputs();
      return;
    }

    const axis = applyDeadzone(pad.axes[0] || 0);
    const dpadLeft = this.#buttonValue(pad, 14);
    const dpadRight = this.#buttonValue(pad, 15);
    this.#gamepadLeft = Math.max(axis < 0 ? -axis : 0, dpadLeft);
    this.#gamepadRight = Math.max(Math.max(axis, 0), dpadRight);

    // Standard mapping: button 6 is L2 and button 7 is R2. R2 accelerates;
    // L2 brakes and then reverses, matching the keyboard's down/S behavior.
    const reverse = this.#buttonValue(pad, 6);
    const gas = this.#buttonValue(pad, 7);
    this.#gamepadThrottle = gas > 0 ? gas : reverse > 0 ? -reverse : 0;
    this.#syncOutputs();
  }

  /** what a movement key sets: throttle keys carry their sign, undefined when
   *  the direction is not a drive channel */
  #keyToOutput(
    key: string,
  ): 'throttle+' | 'throttle-' | 'left' | 'right' | undefined {
    switch (moveDirectionOf(key)) {
      case 'up':
        return 'throttle+';
      case 'down':
        return 'throttle-';
      case 'left':
        return 'left';
      case 'right':
        return 'right';
    }
  }

  /** arrows or WASD drive the car, exactly those keys are captured */
  protected onKeyDown(event: KeyboardEvent) {
    const map = this.#keyToOutput(event.key);
    if (map === undefined) return;
    event.preventDefault();
    if (map === 'throttle+') this.#gasHeld = true;
    else if (map === 'throttle-') this.#reverseHeld = true;
    else if (map === 'left') this.#keyboardLeft = 1;
    else this.#keyboardRight = 1;
    this.#syncOutputs();
  }

  protected onKeyUp(event: KeyboardEvent) {
    const map = this.#keyToOutput(event.key);
    if (map === undefined) return;
    if (map === 'throttle+') this.#gasHeld = false;
    else if (map === 'throttle-') this.#reverseHeld = false;
    else if (map === 'left') this.#keyboardLeft = 0;
    else this.#keyboardRight = 0;
    this.#syncOutputs();
  }

  protected onDispose() {
    this.#gamepadThrottle = 0;
    this.#gamepadLeft = 0;
    this.#gamepadRight = 0;
    this.#syncOutputs();
  }
}
