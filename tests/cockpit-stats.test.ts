import { expect, test } from 'bun:test';

/**
 * The stats HUD writes its lines with innerHTML, so a line carrying markup
 * from a saved model must not become live HTML. These tests stub the two
 * document bits createCockpit touches and assert on the rendered markup.
 */

function stubDocument() {
  const created: {
    tagName: string;
    className: string;
    innerHTML: string;
    style: { setProperty: (name: string, value: string) => void };
    setAttribute: (name: string, value: string) => void;
    append: (...children: unknown[]) => void;
    getContext: () => unknown;
  }[] = [];
  const make = (tagName: string) => {
    const el = {
      tagName,
      className: '',
      innerHTML: '',
      style: { setProperty: () => {} },
      setAttribute: () => {},
      append: () => {},
      getContext: () => ({}),
    };
    created.push(el);
    return el;
  };
  const original = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { createElement: make },
  });
  return {
    created,
    restore() {
      if (original) Object.defineProperty(globalThis, 'document', original);
      else Reflect.deleteProperty(globalThis, 'document');
    },
  };
}

async function cockpit() {
  const { createCockpit } = await import('../src/utilities/cockpit');
  return createCockpit();
}

test('setStats escapes markup carried by a stats line', async () => {
  const dom = stubDocument();
  try {
    const hud = await cockpit();
    hud.setStats(['Net <img src=x onerror=alert(1)>', 'Score 12']);
    const stats = dom.created.find((el) => el.className === 'brain-stats');
    if (!stats) throw new Error('stats block was not created');
    expect(stats.innerHTML).not.toContain('<img');
    expect(stats.innerHTML).toContain('&lt;img');
    expect(stats.innerHTML).toContain('Score 12');
  } finally {
    dom.restore();
  }
});

test('setStats leaves plain lines untouched', async () => {
  const dom = stubDocument();
  try {
    const hud = await cockpit();
    hud.setStats(['Net 3-1-0', 'Mut 12.5%']);
    const stats = dom.created.find((el) => el.className === 'brain-stats');
    if (!stats) throw new Error('stats block was not created');
    expect(stats.innerHTML).toBe(
      '<span>Net 3-1-0</span><span>Mut 12.5%</span>',
    );
  } finally {
    dom.restore();
  }
});
