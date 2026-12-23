import { isGamePaused, setGamePaused } from './gameClock';

/** Escapes the three characters that can break out of an HTML text node or
 *  a double-quoted attribute. Every innerHTML write that interpolates a
 *  value which did not come from this codebase goes through it. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function createCanvas() {
  const can = document.createElement('canvas');
  document.body.appendChild(can);
  return can;
}

/**
 * The 2d context of a canvas. getContext only returns null when the context
 * type is unsupported or already taken by another type, which cannot happen
 * for a canvas this code just created; throwing here beats a null deref
 * deep inside a render loop.
 */
export function ctx2d(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('canvas 2d context unavailable');
  return ctx;
}

/**
 * The stage overlays the rendered game canvas. The canvas and every HTML HUD
 * element live inside it, so they track the canvas edges instead of the
 * viewport: an open side panel or a letterboxed window no longer leaves HUDs
 * floating over the wrong pixels. See .game-stage in style.css.
 */
export function createStage() {
  const stage = document.createElement('div');
  stage.className = 'game-stage';
  document.body.appendChild(stage);
  return stage;
}

/**
 * The stage element index.ts creates before any game starts. Games mount
 * their canvas and HUD inside it; a missing stage means the game module ran
 * outside index.ts, which is a setup error, so throw with a clear message
 * instead of failing on a null deref later.
 */
export function gameStage(): HTMLDivElement {
  const stage = document.querySelector<HTMLDivElement>('.game-stage');
  if (!stage)
    throw new Error(
      'missing .game-stage element: start the game through index.ts',
    );
  return stage;
}

/**
 * P toggles the pause in every game: the game loop halts (see GameLoop and
 * gameClock) and a PAUSED banner sits in the middle of the stage.
 */
export function bindPauseToggle(stage: HTMLElement) {
  const banner = document.createElement('div');
  banner.className = 'pause-overlay';
  banner.textContent = 'PAUSED';
  banner.hidden = true;
  stage.appendChild(banner);
  const onKey = (e: KeyboardEvent) => {
    if (e.repeat || e.isComposing || e.code !== 'KeyP') return;
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    setGamePaused(!isGamePaused());
    banner.hidden = !isGamePaused();
  };
  window.addEventListener('keydown', onKey);
}

/**
 * Opens or closes the side panel on F12, like its tab button does. F12 is
 * swallowed so the browser devtools don't steal the key; repeats and typing
 * into form fields are ignored.
 */
export function bindSidePanelToggle(onToggle: () => void) {
  const onKey = (e: KeyboardEvent) => {
    if (e.repeat) return;
    if (e.code !== 'F12') return;
    if (isEditableTarget(e.target)) return;
    e.preventDefault();
    onToggle();
  };
  window.addEventListener('keydown', onKey);
}

/**
 * The fullscreen toggle: a small chip at the stage's bottom-right corner
 * (above the frame counter). It fullscreens the whole page, so the side
 * panel and the game dock stay exactly where windowed mode puts them.
 * The button is only added when the Fullscreen API exists (iOS Safari
 * lacks it for non-video elements), and a refused request (an embedding
 * page without allowfullscreen) only warns.
 */
export function bindFullscreenToggle(stage: HTMLElement) {
  const root = document.documentElement;
  if (typeof root.requestFullscreen !== 'function') return;

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'fullscreen-toggle';
  button.textContent = '⛶';
  button.title = 'Toggle fullscreen';
  button.setAttribute('aria-label', 'Toggle fullscreen');
  button.setAttribute('aria-pressed', 'false');
  stage.appendChild(button);

  button.addEventListener('click', () => {
    const action = document.fullscreenElement
      ? document.exitFullscreen()
      : root.requestFullscreen();
    action.catch(() => {
      console.warn('the fullscreen request was refused');
    });
  });

  // Esc and the browser's own exit paths do not go through the button,
  // so the pressed state follows the document, not the click.
  document.addEventListener('fullscreenchange', () => {
    button.setAttribute('aria-pressed', String(!!document.fullscreenElement));
  });
}

/**
 * The side panel's live frame counter: `tick(now)` is called once per
 * simulation frame and counts them, but the text only repaints once per
 * second, so a steady loop costs a single comparison per frame.
 */
export function createFrameMeter() {
  const el = document.createElement('div');
  el.className = 'side-panel-frames';
  el.title = 'frames the simulation has been running';
  let frames = 0;
  let lastSecond = -1;

  const tick = (now: number) => {
    frames += 1;
    const second = Math.floor(now / 1000);
    if (second === lastSecond) return;
    lastSecond = second;
    el.textContent = `${frames.toLocaleString('en-US')} frames`;
  };

  return { el, tick };
}

/** A collapsible text section for the side panel: a small header line
 *  toggles the body, which starts collapsed and is never persisted. */
export function createCollapsibleSection(body: HTMLElement) {
  const section = document.createElement('div');
  section.className = 'side-panel-section';

  const header = document.createElement('button');
  header.type = 'button';
  header.className = 'side-panel-section-toggle';
  header.textContent = '▸ more';
  header.setAttribute('aria-expanded', 'false');

  const wrap = document.createElement('div');
  wrap.className = 'side-panel-section-body';
  wrap.hidden = true;
  wrap.append(body);

  const setOpen = (open: boolean) => {
    wrap.hidden = !open;
    header.textContent = open ? '▾ less' : '▸ more';
    header.setAttribute('aria-expanded', String(open));
  };
  header.onclick = () => setOpen(wrap.hidden);

  section.append(header, wrap);
  return section;
}

/** Returns true only when an update is due, limiting callers to the given FPS. */
export function createUpdateLimiter(fps: number) {
  const interval = 1000 / fps;
  let lastUpdate = -Infinity;

  return (now: number) => {
    if (now - lastUpdate < interval) return false;
    lastUpdate = now;
    return true;
  };
}

/** expensive to call as it redraws all node's links */
export function resizeCanvas(
  canvas: HTMLCanvasElement,
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
) {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    return true;
  }

  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, width, height);
  ctx.restore();
  return false;
}

/** true when the event target is (or sits inside) a form field or an
 *  editable region — game shortcuts must not fire while typing there */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement))
    return false;
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable ||
    !!target.closest('input, textarea, select')
  );
}

/** A legend block for the side panel: one span per line, the first line
 *  styled as the title. */
export function createLegend(lines: string[]): HTMLDivElement {
  const legend = document.createElement('div');
  legend.className = 'side-panel-legend';
  lines.forEach((line, i) => {
    const el = document.createElement('span');
    el.textContent = line;
    if (i === 0) el.className = 'legend-title';
    legend.append(el);
  });
  return legend;
}
