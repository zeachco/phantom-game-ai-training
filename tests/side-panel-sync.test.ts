/**
 * Pins the shared panel pieces the four games drive: the per-frame sync
 * (sidePanel.syncFollowed, with the followed car, ball or player) and the
 * default follow-button accents. The sync must draw the brain (with its
 * teacher and live distill error) only while the panel is open, record the
 * displayed group for the "all" readouts even while the panel is closed, and
 * stay null-safe when nothing is followed. The accents must come from the one
 * shared groupColor, not from per-game callbacks.
 */
import { describe, expect, test } from 'bun:test';
import { DistillState } from '../src/ai/distill';
import { MixedNetwork } from '../src/ai/Mixed';
import type { Visualizer } from '../src/ai/v2/Visualizer';
import { installLocalStorage, makeStorage, seededBrain } from './testEnv';

/**
 * Minimal DOM and storage stubs for sidePanel.ts: the canvas gets a proxy
 * context that accepts any method, elements carry the dataset, style and
 * classList surface the panel touches, and document/window answer the
 * key-binding calls with no-ops.
 */
interface AnyEl {
  // biome-ignore lint/suspicious/noExplicitAny: the proxy stub accepts any DOM access, typing it would defeat the stub
  [key: string]: any;
}

function makeCtx(): AnyEl {
  const state: Record<string, unknown> = {};
  return new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop in state) return state[prop];
        return () => {};
      },
      set(_target, prop: string, value: unknown) {
        state[prop] = value;
        return true;
      },
    },
  ) as AnyEl;
}

function makeElement(tag: string, ctx: AnyEl): AnyEl {
  const classes = new Set<string>();
  const el: AnyEl = {
    tagName: tag.toUpperCase(),
    className: '',
    textContent: '',
    title: '',
    hidden: false,
    disabled: false,
    value: '',
    length: 0,
    type: '',
    id: '',
    htmlFor: '',
    dataset: {} as Record<string, string>,
    styles: {} as Record<string, string>,
    style: {
      setProperty: (name: string, value: string) => {
        el.styles[name] = value;
      },
    },
    children: [] as AnyEl[],
    parentElement: null as AnyEl | null,
    clientWidth: 0,
    clientHeight: 0,
    width: 0,
    height: 0,
    classList: {
      add: (...tokens: string[]) => {
        for (const token of tokens) classes.add(token);
        el.className = Array.from(classes).join(' ');
      },
      remove: (...tokens: string[]) => {
        for (const token of tokens) classes.delete(token);
      },
      contains: (token: string) => classes.has(token),
      toggle: (token: string, force?: boolean) => {
        const on = force ?? !classes.has(token);
        if (on) classes.add(token);
        else classes.delete(token);
      },
    },
    appendChild: (child: AnyEl) => {
      el.children.push(child);
      child.parentElement = el;
      return child;
    },
    append: (...items: AnyEl[]) => {
      for (const item of items) {
        if (item && typeof item === 'object') {
          el.children.push(item);
          item.parentElement = el;
        }
      }
    },
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: () => {},
    getContext: () => (tag === 'canvas' ? ctx : null),
  };
  return el;
}

function stubEnvironment(): () => void {
  const ctx = makeCtx();
  const restoreStorage = installLocalStorage(makeStorage().storage);
  const origDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => makeElement(tag, ctx),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  });
  const origWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      addEventListener: () => {},
      removeEventListener: () => {},
      // env.ts reads the demo flag from the query string at module load
      location: { search: '' },
      // contentWidth() sizes the game canvas against this
      innerWidth: 1280,
    },
  });
  return () => {
    restoreStorage();
    if (origDocument)
      Object.defineProperty(globalThis, 'document', origDocument);
    else Reflect.deleteProperty(globalThis, 'document');
    if (origWindow) Object.defineProperty(globalThis, 'window', origWindow);
    else Reflect.deleteProperty(globalThis, 'window');
  };
}

/** the panel options every test starts from: a minimal group-actions set */
function panelOptions() {
  return {
    game: 'highway',
    io: {
      importModels: () => [],
      discardModel: () => {},
      discardGameModels: () => {},
    },
    // the "all" readouts name the displayed group through this label
    label: (v: number | 'mixed') => `G${String(v)}`,
    seedBest: () => null,
    globalBest: () => null,
    resetLocal: () => false,
    reinitialize: () => {},
    groups: [1, 2, 3, 'mixed'],
    trainFrom: () => null,
    setTrainFrom: () => {},
    teacherScore: () => null,
  };
}

/** a visualizer stand-in recording every renderNetwork call */
function makeVisualizer() {
  const drawn: Array<{
    network: unknown;
    guide: unknown;
    errors: unknown;
  }> = [];
  const visualizer = {
    renderNetwork(
      _ctx: unknown,
      network: unknown,
      guide: unknown,
      errors: unknown,
    ) {
      drawn.push({ network, guide, errors });
    },
  };
  return { drawn, visualizer: visualizer as unknown as Visualizer };
}

/** the panel's toggle button, the way a click reaches it */
function toggleButton(panel: { el: HTMLElement }): AnyEl {
  const el = panel.el as AnyEl;
  const toggle = el.children.find(
    (child: AnyEl) => child.className === 'side-panel-toggle',
  );
  expect(toggle).toBeDefined();
  return toggle;
}

/** every text the panel holds, the readouts included */
function collectTexts(el: AnyEl, out: string[] = []): string[] {
  if (typeof el.textContent === 'string' && el.textContent !== '')
    out.push(el.textContent);
  for (const child of el.children ?? []) collectTexts(child, out);
  return out;
}

/** every follow button the panel holds, the dataset.follow key included */
function collectFollowButtons(el: AnyEl, out: AnyEl[] = []): AnyEl[] {
  if (el.dataset && el.dataset.follow !== undefined) out.push(el);
  for (const child of el.children ?? []) collectFollowButtons(child, out);
  return out;
}

describe('side panel syncFollowed', () => {
  test('draws the followed brain with its teacher only while open', async () => {
    const restore = stubEnvironment();
    try {
      const { createSidePanel } = await import('../src/utilities/sidePanel');
      const { drawn, visualizer } = makeVisualizer();
      const panel = createSidePanel({
        groupActions: panelOptions(),
        content: document.createElement('div'),
      });

      const brain = seededBrain(7, 4, 2, 1);
      const teacher = seededBrain(11, 4, 2, 1);
      const distill = new DistillState();
      distill.teacher = teacher;
      // a live run attaches its driver; the errors stay null until a sample
      distill.attach(brain, [
        [-1, 1],
        [-1, 1],
      ]);
      const target = { brain, brainLayers: 3, distill };

      // closed: no brain is drawn, but the follow still costs nothing
      panel.syncFollowed(visualizer, target);
      expect(drawn).toHaveLength(0);

      toggleButton(panel).onclick();
      panel.syncFollowed(visualizer, target);
      expect(drawn).toHaveLength(1);
      expect(drawn[0].network).toBe(brain);
      expect(drawn[0].guide).toBe(teacher);
      // the two output ranges bound the attached driver
      expect(drawn[0].errors).toBe(distill.distillErrors);
      expect(drawn[0].errors).toBeNull();

      // nothing followed: no draw, and the previous frame stays up
      panel.syncFollowed(visualizer, null);
      expect(drawn).toHaveLength(1);
    } finally {
      restore();
    }
  });

  test('records the displayed group for the all readouts', async () => {
    const restore = stubEnvironment();
    try {
      const { createSidePanel } = await import('../src/utilities/sidePanel');
      const { visualizer } = makeVisualizer();
      const panel = createSidePanel({
        groupActions: panelOptions(),
        content: document.createElement('div'),
        initialOpen: true,
      });
      const readouts = () => collectTexts(panel.groupPanel.el as AnyEl);

      const brain = seededBrain(7, 4, 2, 1);
      panel.syncFollowed(visualizer, { brain, brainLayers: 3, distill: null });
      panel.groupPanel.apply(0);
      expect(readouts()).toContain('G3');

      const mixed = new MixedNetwork(
        4,
        2,
        [seededBrain(13, 4, 2, 1), seededBrain(17, 4, 2, 1)],
        { hiddenNodes: 3 },
      );
      panel.syncFollowed(visualizer, {
        brain: mixed,
        brainLayers: 1,
        distill: null,
      });
      panel.groupPanel.apply(0);
      expect(readouts()).toContain('Gmixed');
    } finally {
      restore();
    }
  });

  test('records the displayed group even while the panel is closed', async () => {
    const restore = stubEnvironment();
    try {
      const { createSidePanel } = await import('../src/utilities/sidePanel');
      const { visualizer } = makeVisualizer();
      const panel = createSidePanel({
        groupActions: panelOptions(),
        content: document.createElement('div'),
      });

      // the group is recorded while closed (highway and circuit used to skip
      // it, leaving a stale group in the readouts after a follow change),
      // and opening the panel names it right away
      panel.syncFollowed(visualizer, {
        brain: seededBrain(7, 4, 2, 1),
        brainLayers: 5,
        distill: null,
      });
      toggleButton(panel).onclick();
      expect(collectTexts(panel.groupPanel.el as AnyEl)).toContain('G5');
    } finally {
      restore();
    }
  });

  test('contentWidth gives the game the window minus the opened panel', async () => {
    const restore = stubEnvironment();
    try {
      const { createSidePanel } = await import('../src/utilities/sidePanel');
      const panel = createSidePanel({
        groupActions: panelOptions(),
        content: document.createElement('div'),
      });

      // closed: the game keeps the whole window
      expect(panel.contentWidth()).toBe(1280);

      toggleButton(panel).onclick();
      // open: the panel takes min(75% of 1280, 640) = 640
      expect(panel.panelWidth()).toBe(640);
      expect(panel.contentWidth()).toBe(1280 - 640);
    } finally {
      restore();
    }
  });
});

describe('side panel follow buttons', () => {
  test('paints the shared default accents for every group', async () => {
    const restore = stubEnvironment();
    try {
      const { createSidePanel } = await import('../src/utilities/sidePanel');
      const { layerColor, MIXED_COLOR } = await import(
        '../src/utilities/ai/colors'
      );
      const panel = createSidePanel({
        groupActions: panelOptions(),
        content: document.createElement('div'),
      });

      const buttons = new Map(
        collectFollowButtons(panel.el as AnyEl).map((btn) => [
          btn.dataset.follow,
          btn,
        ]),
      );

      // a numbered brain wears its layer identity color
      expect(buttons.get('3')?.styles['--btn-color']).toBe(layerColor(3, 9));
      // the mixed button wears the mixed identity color; the four games
      // used to carry their own callback and disagreed on it
      expect(buttons.get('mixed')?.styles['--btn-color']).toBe(MIXED_COLOR);
      // "all" stays white whatever the game passes
      expect(buttons.get('0')?.styles['--btn-color']).toBe('#ffffff');
      // every colored button keeps a readable text accent
      for (const key of ['1', '3', 'mixed']) {
        expect(buttons.get(key)?.styles['--btn-text']).toBeDefined();
      }
    } finally {
      restore();
    }
  });
});
