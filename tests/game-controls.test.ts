import { expect, test } from 'bun:test';
import { Controls as CircuitControls } from '../src/games/circuit/classes/Controls';
import { Controls as ClimbControls } from '../src/games/climb/classes/Controls';
import { Controls as HighwayControls } from '../src/games/highway/classes/Controls';
import { ControlType } from '../src/utilities/types';

/**
 * Characterization tests for the three Controls classes that had none: which
 * channels each game drives, and which keys and gamepad fill them. Cave has
 * its own file (cave-controls.test.ts).
 *
 * The channel list is part of the contract, not an implementation detail: a
 * brain's output count is derived from `Object.keys(controls)` (see
 * climb/classes/Player.ts), so every test here also pins that no helper
 * field ever joins the list.
 */

/** one synthetic standard-mapping gamepad the test mutates between frames */
interface PadStub {
  index: number;
  connected: boolean;
  id: string;
  mapping: string;
  axes: number[];
  buttons: { pressed: boolean; value: number }[];
}

/** send one key event to whoever is listening; true when it was swallowed */
type KeyPress = (
  type: 'keydown' | 'keyup',
  key: string,
  options?: { code?: string; repeat?: boolean },
) => boolean;

function withControls<T, C extends { dispose(): void }>(
  create: () => C,
  body: (controls: C, key: KeyPress, pad: PadStub) => T,
): T {
  const originalDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  );
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    'navigator',
  );
  const listeners = new Map<string, (event: KeyboardEvent) => void>();
  const pad: PadStub = {
    index: 0,
    connected: true,
    id: 'Standard controller',
    mapping: 'standard',
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 16 }, () => ({ pressed: false, value: 0 })),
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      addEventListener: (
        type: string,
        handler: (event: KeyboardEvent) => void,
      ) => listeners.set(type, handler),
      removeEventListener: (type: string) => listeners.delete(type),
    },
  });
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { getGamepads: () => [pad] },
  });
  const controls = create();
  try {
    return body(
      controls,
      (type, key, options = {}) => {
        let prevented = false;
        listeners.get(type)?.({
          code: options.code ?? key,
          key,
          target: null,
          repeat: options.repeat ?? false,
          preventDefault() {
            prevented = true;
          },
        } as unknown as KeyboardEvent);
        return prevented;
      },
      pad,
    );
  } finally {
    controls.dispose();
    for (const [name, descriptor] of [
      ['document', originalDocument],
      ['navigator', originalNavigator],
    ] as const) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
}

/** a full stick deflection, past the deadzone, rescales to exactly 1 */
const FULL_STICK = 1;

// ---------------------------------------------------------------- circuit

test('circuit: the drive channels are throttle, left and right', () => {
  withControls(
    () => new CircuitControls(ControlType.AI),
    (controls) => {
      expect(Object.keys(controls)).toEqual(['throttle', 'left', 'right']);
      expect(controls.throttle).toBe(0);
      expect(controls.left).toBe(0);
      expect(controls.right).toBe(0);
    },
  );
});

test('circuit: arrows and WASD drive, and each key clears only its own channel', () => {
  withControls(
    () => new CircuitControls(ControlType.KEYS),
    (controls, key) => {
      key('keydown', 'ArrowUp');
      expect(controls.throttle).toBe(1);
      key('keyup', 'ArrowUp');
      expect(controls.throttle).toBe(0);

      key('keydown', 'w');
      expect(controls.throttle).toBe(1);
      key('keyup', 'w');

      key('keydown', 'ArrowDown');
      expect(controls.throttle).toBe(-1);
      key('keyup', 'ArrowDown');

      key('keydown', 'a');
      expect(controls.left).toBe(1);
      key('keydown', 'd');
      // steering is not signed: both keys can be held at once
      expect(controls.left).toBe(1);
      expect(controls.right).toBe(1);
      key('keyup', 'a');
      expect(controls.left).toBe(0);
      expect(controls.right).toBe(1);
      key('keyup', 'd');
    },
  );
});

test('circuit: gas wins over reverse while both are held', () => {
  withControls(
    () => new CircuitControls(ControlType.KEYS),
    (controls, key) => {
      key('keydown', 'ArrowUp');
      key('keydown', 'ArrowDown');
      expect(controls.throttle).toBe(1);
      key('keyup', 'ArrowDown');
      expect(controls.throttle).toBe(1);
      key('keyup', 'ArrowUp');
      expect(controls.throttle).toBe(0);
    },
  );
});

test('circuit: a dummy control set drives straight ahead', () => {
  withControls(
    () => new CircuitControls(ControlType.DUMMY),
    (controls) => {
      expect(controls.throttle).toBe(1);
      expect(controls.left).toBe(0);
      expect(controls.right).toBe(0);
    },
  );
});

test('circuit: an AI control set listens to nothing', () => {
  withControls(
    () => new CircuitControls(ControlType.AI),
    (controls, key, pad) => {
      key('keydown', 'ArrowUp');
      pad.axes[0] = 1;
      controls.update();
      expect(controls.throttle).toBe(0);
      expect(controls.right).toBe(0);
    },
  );
});

test('circuit: the stick steers and the triggers drive', () => {
  withControls(
    () => new CircuitControls(ControlType.HUMAN),
    (controls, _key, pad) => {
      pad.axes[0] = -1;
      controls.update();
      expect(controls.left).toBe(FULL_STICK);
      expect(controls.right).toBe(0);

      pad.axes[0] = 1;
      controls.update();
      expect(controls.right).toBe(FULL_STICK);
      expect(controls.left).toBe(0);
      pad.axes[0] = 0;

      // the d-pad counts as steering too
      pad.buttons[14].pressed = true;
      pad.buttons[14].value = 1;
      controls.update();
      expect(controls.left).toBe(FULL_STICK);
      pad.buttons[14].pressed = false;
      pad.buttons[14].value = 0;

      // R2 accelerates, L2 brakes and then reverses
      pad.buttons[7].pressed = true;
      pad.buttons[7].value = 1;
      controls.update();
      expect(controls.throttle).toBe(1);
      pad.buttons[7].pressed = false;
      pad.buttons[7].value = 0;

      pad.buttons[6].pressed = true;
      pad.buttons[6].value = 1;
      controls.update();
      expect(controls.throttle).toBe(-1);
    },
  );
});

test('circuit: a control set stops listening once disposed', () => {
  const originalDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  );
  const removed: string[] = [];
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      addEventListener: () => {},
      removeEventListener: (type: string) => removed.push(type),
    },
  });
  try {
    const controls = new CircuitControls(ControlType.KEYS);
    controls.dispose();
  } finally {
    if (originalDocument)
      Object.defineProperty(globalThis, 'document', originalDocument);
    else Reflect.deleteProperty(globalThis, 'document');
  }
  expect(removed).toEqual(['keydown', 'keyup']);
});

// ------------------------------------------------------------------ climb

test('climb: the drive channels are left, right and jump', () => {
  withControls(
    () => new ClimbControls(ControlType.AI),
    (controls) => {
      expect(Object.keys(controls)).toEqual(['left', 'right', 'jump']);
      expect(controls.jump).toBe(0);
    },
  );
});

test('climb: arrows and WASD move, and each key clears only its own channel', () => {
  withControls(
    () => new ClimbControls(ControlType.KEYS),
    (controls, key) => {
      key('keydown', 'ArrowLeft');
      expect(controls.left).toBe(1);
      key('keydown', 'ArrowRight');
      expect(controls.left).toBe(1);
      expect(controls.right).toBe(1);
      key('keyup', 'ArrowLeft');
      expect(controls.left).toBe(0);
      expect(controls.right).toBe(1);

      key('keyup', 'ArrowRight');
      key('keydown', 'a');
      expect(controls.left).toBe(1);
      key('keyup', 'a');
      key('keydown', 'd');
      expect(controls.right).toBe(1);
      key('keyup', 'd');
    },
  );
});

test('climb: the jump channel reads held whatever drives it', () => {
  withControls(
    () => new ClimbControls(ControlType.HUMAN),
    (controls, key) => {
      expect(controls.jumpHeld).toBe(false);
      // a brain output above half counts as a press
      controls.writeJump(1);
      expect(controls.jump).toBe(1);
      expect(controls.jumpHeld).toBe(true);
      controls.writeJump(0);
      expect(controls.jumpHeld).toBe(false);

      key('keydown', ' ', { code: 'Space' });
      expect(controls.jumpHeld).toBe(true);
      key('keyup', ' ', { code: 'Space' });
      expect(controls.jumpHeld).toBe(false);
    },
  );
});

test('climb: playerActive flips on the first driving input', () => {
  withControls(
    () => new ClimbControls(ControlType.HUMAN),
    (controls, key) => {
      expect(controls.playerActive).toBe(false);
      key('keydown', 'ArrowLeft');
      expect(controls.playerActive).toBe(true);
      // the camera flag never joins the AI output channels
      expect(Object.keys(controls)).toEqual(['left', 'right', 'jump']);
    },
  );
  withControls(
    () => new ClimbControls(ControlType.HUMAN),
    (controls, _key, pad) => {
      expect(controls.playerActive).toBe(false);
      pad.buttons[0].pressed = true;
      controls.update();
      expect(controls.playerActive).toBe(true);
    },
  );
  expect(new ClimbControls(ControlType.AI).playerActive).toBe(false);
});

test('climb: the stick and the d-pad move', () => {
  withControls(
    () => new ClimbControls(ControlType.HUMAN),
    (controls, _key, pad) => {
      pad.axes[0] = -1;
      controls.update();
      expect(controls.left).toBe(FULL_STICK);
      pad.axes[0] = 0;

      pad.buttons[15].pressed = true;
      controls.update();
      expect(controls.right).toBe(1);
      // the primary button is a jump, not a move channel
      expect(controls.jump).toBe(0);
      pad.buttons[15].pressed = false;
    },
  );
});

// ---------------------------------------------------------------- highway

test('highway: the drive channels are forward, left, right and reverse', () => {
  withControls(
    () => new HighwayControls(ControlType.AI),
    (controls) => {
      expect(Object.keys(controls)).toEqual([
        'forward',
        'left',
        'right',
        'reverse',
      ]);
      expect(controls.forward).toBe(0);
      expect(controls.reverse).toBe(0);
    },
  );
});

test('highway: the arrow keys drive, and each clears only its own channel', () => {
  withControls(
    () => new HighwayControls(ControlType.KEYS),
    (controls, key) => {
      key('keydown', 'ArrowUp');
      expect(controls.forward).toBe(1);
      key('keyup', 'ArrowUp');
      expect(controls.forward).toBe(0);

      key('keydown', 'ArrowDown');
      expect(controls.reverse).toBe(1);
      key('keyup', 'ArrowDown');

      key('keydown', 'ArrowLeft');
      key('keydown', 'ArrowRight');
      expect(controls.left).toBe(1);
      expect(controls.right).toBe(1);
      key('keyup', 'ArrowLeft');
      expect(controls.left).toBe(0);
      expect(controls.right).toBe(1);
    },
  );
});

test('highway: WASD drives too, like in the other three games', () => {
  withControls(
    () => new HighwayControls(ControlType.KEYS),
    (controls, key) => {
      key('keydown', 'w');
      expect(controls.forward).toBe(1);
      key('keyup', 'w');
      expect(controls.forward).toBe(0);

      key('keydown', 's');
      expect(controls.reverse).toBe(1);
      key('keyup', 's');

      key('keydown', 'a');
      expect(controls.left).toBe(1);
      key('keyup', 'a');

      key('keydown', 'd');
      expect(controls.right).toBe(1);
      key('keyup', 'd');
      expect(controls.right).toBe(0);
    },
  );
});

test('highway: a dummy control set drives straight ahead', () => {
  withControls(
    () => new HighwayControls(ControlType.DUMMY),
    (controls) => {
      expect(controls.forward).toBe(1);
      expect(controls.left).toBe(0);
    },
  );
});
