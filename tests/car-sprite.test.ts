import { expect, test } from 'bun:test';
import { CarSprite } from '../src/utilities/carSprite';

/**
 * The sprite shared by the highway and circuit cars: the colour mask paint,
 * the pre-rendered label and the blit order. The canvas stubs record every
 * operation so the test can pin what each path draws.
 */
interface Recording {
  ops: string[];
}

function makeCtx(): { ctx: CanvasRenderingContext2D; rec: Recording } {
  const rec: Recording = { ops: [] };
  const store: Record<string, unknown> = {
    globalCompositeOperation: 'source-over',
  };
  const methods: Record<string, (...args: unknown[]) => void> = {
    drawImage: (src: unknown, ...rest: number[]) =>
      rec.ops.push(`drawImage(${String(src)}, ${rest.join(', ')})`),
    fillText: (t: unknown, x: number, y: number) =>
      rec.ops.push(`fillText(${String(t)}, ${x}, ${y})`),
    clearRect: (...a: number[]) => rec.ops.push(`clearRect(${a.join(', ')})`),
    fillRect: (...a: number[]) => rec.ops.push(`fillRect(${a.join(', ')})`),
  };
  const ctx = new Proxy(store, {
    get(target, prop: string) {
      return prop in methods ? methods[prop] : target[prop];
    },
    set(target, prop: string, value) {
      target[prop] = value;
      rec.ops.push(`${prop}=${String(value)}`);
      return true;
    },
  });
  return { ctx: ctx as unknown as CanvasRenderingContext2D, rec };
}

function stubEnv() {
  const canvases: { canvas: HTMLCanvasElement; rec: Recording }[] = [];
  const original = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    Image: Object.getOwnPropertyDescriptor(globalThis, 'Image'),
  };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => {
        if (tag !== 'canvas') return {};
        const { ctx, rec } = makeCtx();
        const canvas = { width: 0, height: 0, getContext: () => ctx };
        canvases.push({ canvas: canvas as unknown as HTMLCanvasElement, rec });
        return canvas;
      },
    },
  });
  class FakeImage {
    src = '';
    onload: (() => void) | null = null;
    complete = true;
  }
  Object.defineProperty(globalThis, 'Image', {
    configurable: true,
    value: FakeImage,
  });
  return {
    canvases,
    restore() {
      for (const [key, descriptor] of Object.entries(original) as [
        string,
        PropertyDescriptor | undefined,
      ][]) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
    },
  };
}

test('the sprite paints the mask with its colour and pre-renders the label', () => {
  const env = stubEnv();
  try {
    const sprite = new CarSprite(30, 50, '#ff0000', 'grp1');
    // mask first, label canvas second, the label grows 20px below the sprite
    expect(env.canvases).toHaveLength(2);
    expect(env.canvases[0]!.canvas.height).toBe(50);
    expect(env.canvases[1]!.canvas.height).toBe(70);

    // the complete image paints the mask on construction
    const mask = env.canvases[0]!.rec.ops;
    expect(mask).toContain('fillStyle=#ff0000');
    expect(mask).toContain('fillRect(0, 0, 30, 50)');
    expect(mask).toContain('globalCompositeOperation=destination-atop');

    // the label is rendered once, at canvas space (width/2, height + 3),
    // which maps to (0, height - 22) once blitted half a sprite height up
    const label = env.canvases[1]!.rec.ops;
    expect(label).toContain('fillText(grp1, 15, 53)');
    expect(sprite.label).toBe('grp1');
  } finally {
    env.restore();
  }
});

test('the same colour does not repaint, a new one does', () => {
  const env = stubEnv();
  try {
    const sprite = new CarSprite(30, 50, '#ff0000', '');
    const mask = env.canvases[0]!.rec;
    mask.ops.length = 0;

    sprite.setColor('#ff0000');
    expect(mask.ops).toHaveLength(0);

    sprite.setColor('#00ff00');
    expect(mask.ops).toContain('fillStyle=#00ff00');
    expect(sprite.color).toBe('#00ff00');
  } finally {
    env.restore();
  }
});

test('a relabel re-renders the label canvas', () => {
  const env = stubEnv();
  try {
    const sprite = new CarSprite(30, 50, '#ff0000', 'old');
    const label = env.canvases[1]!.rec;
    label.ops.length = 0;

    sprite.setLabel('new');
    expect(label.ops).toContain('clearRect(0, 0, 30, 70)');
    expect(label.ops).toContain('fillText(new, 15, 53)');
    expect(sprite.label).toBe('new');
  } finally {
    env.restore();
  }
});

test('the blit paints mask, multiply, image and label; damage skips the mask', () => {
  const env = stubEnv();
  try {
    const sprite = new CarSprite(30, 50, '#ff0000', 'grp1');
    const { ctx, rec } = makeCtx();

    sprite.draw(ctx, false);
    // healthy: the tinted mask, then multiply, then the image, then the label
    expect(rec.ops.filter((op) => op.startsWith('drawImage'))).toHaveLength(3);
    expect(rec.ops).toContain('globalCompositeOperation=multiply');

    rec.ops.length = 0;
    sprite.draw(ctx, true);
    // damaged: no mask tint and no multiply, just the image and the label
    expect(rec.ops.filter((op) => op.startsWith('drawImage'))).toHaveLength(2);
    expect(rec.ops).not.toContain('globalCompositeOperation=multiply');
  } finally {
    env.restore();
  }
});
