/**
 * Pins the shared fullscreen toggle (bindFullscreenToggle in dom.ts): the
 * chip is added only when the Fullscreen API exists, a click enters or
 * exits fullscreen depending on the current state, and the pressed state
 * follows fullscreenchange (Esc exits without a click).
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { bindFullscreenToggle } from '../src/utilities/dom';

interface StubButton {
  type: string;
  className: string;
  textContent: string;
  title: string;
  setAttribute(name: string, value: string): void;
  getAttribute(name: string): string | undefined;
  click(): void;
}

/** One stubbed environment: a document with a mutable fullscreenElement,
 *  the stage the chip is appended to, and the handles the assertions
 *  drive (bind, click, setFullscreen, fireChange). */
function stubEnvironment(hasFullscreenApi: boolean) {
  const calls = { request: 0, exit: 0 };
  let fullscreenElement: unknown = null;
  let changeHandler: (() => void) | null = null;

  const makeButton = (): StubButton => {
    const attrs: Record<string, string> = {};
    let clickHandler: (() => void) | null = null;
    return {
      type: '',
      className: '',
      textContent: '',
      title: '',
      setAttribute: (name, value) => {
        attrs[name] = value;
      },
      getAttribute: (name) => attrs[name],
      click: () => clickHandler?.(),
      // the binder wires the click listener through addEventListener
      addEventListener: (_type: string, handler: () => void) => {
        clickHandler = handler;
      },
    } as StubButton;
  };

  const doc = {
    documentElement: hasFullscreenApi
      ? {
          requestFullscreen: () => {
            calls.request += 1;
            return Promise.resolve();
          },
        }
      : {},
    get fullscreenElement() {
      return fullscreenElement;
    },
    exitFullscreen: () => {
      calls.exit += 1;
      return Promise.resolve();
    },
    createElement: makeButton,
    addEventListener: (_type: string, handler: () => void) => {
      changeHandler = handler;
    },
  };

  const stageChildren: StubButton[] = [];
  const stage = {
    appendChild: (child: StubButton) => stageChildren.push(child),
  };

  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: doc,
  });
  afterEach(() => {
    if (original) Object.defineProperty(globalThis, 'document', original);
    else Reflect.deleteProperty(globalThis, 'document');
  });

  return {
    calls,
    stageChildren,
    bind: () => bindFullscreenToggle(stage as unknown as HTMLElement),
    setFullscreen: (element: unknown) => {
      fullscreenElement = element;
    },
    fireChange: () => changeHandler?.(),
  };
}

describe('bindFullscreenToggle', () => {
  test('adds the chip to the stage when the Fullscreen API exists', () => {
    const env = stubEnvironment(true);
    env.bind();
    expect(env.stageChildren).toHaveLength(1);
    const button = env.stageChildren[0];
    expect(button.className).toBe('fullscreen-toggle');
    expect(button.title).toBe('Toggle fullscreen');
    expect(button.getAttribute('aria-label')).toBe('Toggle fullscreen');
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });

  test('adds no chip when requestFullscreen is missing (iOS Safari)', () => {
    const env = stubEnvironment(false);
    env.bind();
    expect(env.stageChildren).toHaveLength(0);
  });

  test('a click enters fullscreen while the page is windowed', () => {
    const env = stubEnvironment(true);
    env.bind();
    env.setFullscreen(null);
    env.stageChildren[0].click();
    expect(env.calls.request).toBe(1);
    expect(env.calls.exit).toBe(0);
  });

  test('a click exits fullscreen while a fullscreen element is active', () => {
    const env = stubEnvironment(true);
    env.bind();
    env.setFullscreen({}); // any element stands for "we are fullscreen"
    env.stageChildren[0].click();
    expect(env.calls.exit).toBe(1);
    expect(env.calls.request).toBe(0);
  });

  test('the pressed state follows fullscreenchange, not the click', () => {
    const env = stubEnvironment(true);
    env.bind();
    const button = env.stageChildren[0];
    env.setFullscreen({});
    env.fireChange();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    env.setFullscreen(null);
    env.fireChange();
    expect(button.getAttribute('aria-pressed')).toBe('false');
  });
});
