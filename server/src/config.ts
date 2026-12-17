// Environment configuration. Bun auto-loads .env from the server/ directory.

/**
 * Parses an env value as a finite number, falling back when the value is
 * missing, blank, or malformed. A NaN here would silently break the server
 * (port) or disable the replay check (tolerance), so bad input never
 * reaches the constants below.
 */
export function envNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) ? n : fallback;
}

export const PORT = envNumber(process.env.PORT, 3000);

export const MONGO_URL = (process.env.MONGO_URL ?? '').trim();

// The database name is taken from the MONGO_URL path when present,
// otherwise it defaults to the project name. The server creates the
// collections (clients / models / scores) on first use.
export const DB_NAME = (() => {
  if (!MONGO_URL) return 'phantom-ai-training';
  try {
    const path = new URL(MONGO_URL).pathname.replace(/^\//, '');
    return path || 'phantom-ai-training';
  } catch {
    return 'phantom-ai-training';
  }
})();

// Relative tolerance used when a verifier process replays a claimed score.
// The replayed score must reach at least claimed * (1 - VERIFY_TOLERANCE).
// Clamped to [0, 1]: a tolerance above 1 would let any replay pass.
export const VERIFY_TOLERANCE = Math.min(
  Math.max(envNumber(process.env.VERIFY_TOLERANCE, 0.05), 0),
  1,
);
