/**
 * Environment checks shared by every game.
 */

/** `?demo=true` is the light showcase profile: the hosted demo skips the
 *  model panel entirely and runs a small population. */
export const isDemo =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('demo') === 'true';

/** `clear` anywhere in the URL is the debug wipe: the game drops its local
 *  saves at startup. Every game's storage boot reads this one flag. */
export const clearStorageRequested =
  typeof window !== 'undefined' && /clear/.test(window.location.href);

/** The mobile layout query. KEEP IN SYNC with the @media rules in style.css:
 *  a narrow window or a touch-first device (phone, tablet) gets the mobile
 *  layout — the score board is hidden, the trainer panel starts collapsed and
 *  a note points at the desktop. The matchMedia guard keeps headless test
 *  environments, whose window stub has no matchMedia, on the desktop path. */
const MOBILE_QUERY = '(max-width: 560px), (pointer: coarse)';

export const isMobile =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia(MOBILE_QUERY).matches;

/** True on machines where the default population would stutter: few cores
 *  or little memory (Chromium only reports the latter). */
export function likelyLagsOnHeavyJs(): boolean {
  if (typeof window === 'undefined') return true;
  if (isDemo) return true;
  const cores = navigator.hardwareConcurrency ?? 8; // undefined on very old browsers
  const memory =
    (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? 8; // Chromium only, GiB, rounded to 0.25..8
  return cores <= 4 || memory <= 4;
}
