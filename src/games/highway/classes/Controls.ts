import { DriveControls } from '../../../utilities/inputs/DriveControls';
import {
  type MoveDirection,
  moveDirectionOf,
} from '../../../utilities/inputs/moveKeys';
import { ControlType } from '../../../utilities/types';

/**
 * Highway controls: four drive channels, no gamepad — the game never assigns
 * a human control set. Arrows and WASD drive; an AI brain writes the four
 * channels, and the class has only those four enumerable fields on purpose:
 * a brain's output count is derived from `Object.keys(controls)`.
 */
export class Controls extends DriveControls {
  public forward: number = 0;
  public left: number = 0;
  public right: number = 0;
  public reverse: number = 0;

  constructor(type: ControlType) {
    super(type);
    if (type === ControlType.DUMMY) this.forward = 1;
  }

  /** one direction, held or released */
  #apply(direction: MoveDirection, value: number) {
    if (direction === 'up') this.forward = value;
    else if (direction === 'down') this.reverse = value;
    else if (direction === 'left') this.left = value;
    else this.right = value;
  }

  protected onKeyDown(event: KeyboardEvent) {
    const direction = moveDirectionOf(event.key);
    if (direction === undefined) return;
    event.preventDefault();
    this.#apply(direction, 1);
  }

  protected onKeyUp(event: KeyboardEvent) {
    const direction = moveDirectionOf(event.key);
    if (direction === undefined) return;
    this.#apply(direction, 0);
  }
}
