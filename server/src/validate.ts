// Payload validation for the phantom-ai-training API.

export const GAMES = ['highway', 'circuit', 'cave', 'climb'] as const;
export type Game = (typeof GAMES)[number];

export function isGame(value: unknown): value is Game {
  return (
    typeof value === 'string' && (GAMES as readonly string[]).includes(value)
  );
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

// Slot ids look like "9.3" (layer.rank, see expertSlotIds() in
// src/ai/Mixed.ts). The caps keep a hand-crafted body from stuffing
// megabytes of strings into expertIds.
const MAX_SLOT_IDS = 64;
const MAX_SLOT_ID_LENGTH = 64;

// The games build at most MAX_NETWORK_LAYERS + 1 levels (circuit: 9 hidden
// layers, see src/games/circuit/classes/Config.ts) and at most 64-wide
// matrices (the mixed brain's experts, bounded by MAX_SLOT_IDS above). The
// caps leave headroom over those real shapes and reject hand-crafted
// payloads that would otherwise store megabytes of weights per brain, then
// re-serve them in full on every GET /api/models.
const MAX_LEVELS = 16;
const MAX_MATRIX_DIM = 128;

function isSlotId(id: unknown): boolean {
  if (isFiniteNumber(id)) return true;
  return (
    typeof id === 'string' && id.length > 0 && id.length <= MAX_SLOT_ID_LENGTH
  );
}

function isWeightMatrix(weights: unknown): boolean {
  if (!Array.isArray(weights) || weights.length === 0) return false;
  if (weights.length > MAX_MATRIX_DIM) return false;
  let rowLength = -1;
  for (const row of weights) {
    if (!Array.isArray(row) || row.length === 0) return false;
    if (row.length > MAX_MATRIX_DIM) return false;
    if (rowLength === -1) rowLength = row.length;
    else if (row.length !== rowLength) return false;
    for (const cell of row) if (!isFiniteNumber(cell)) return false;
  }
  return true;
}

// Shape of one saved brain — same as what the games persist to localStorage
// (see src/ai/Network.ts and compactModel() in src/ai/utils.ts):
// { version, score, mutationFactor, mutationIndex, diff, date, kind,
//   levels: [{ weights: number[][] }], expertIds? }
// Mixed brains carry expertIds: string[] of "layer.rank" slot ids (see
// expertSlotIds() in src/ai/Mixed.ts); finite numbers are tolerated too.
export function isSavedModel(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const model = value as Record<string, unknown>;

  const levels = model.levels;
  if (!Array.isArray(levels) || levels.length === 0) return false;
  if (levels.length > MAX_LEVELS) return false;
  for (let i = 0; i < levels.length; i++) {
    const level = levels[i] as Record<string, unknown>;
    if (
      typeof level !== 'object' ||
      level === null ||
      !isWeightMatrix(level.weights)
    )
      return false;
    // Consecutive levels must chain: out(i) === in(i+1).
    if (i + 1 < levels.length) {
      const next = levels[i + 1] as Record<string, unknown>;
      const out = (level.weights as unknown[][])[0].length;
      const nextIn = (next.weights as unknown[][]).length;
      if (out !== nextIn) return false;
    }
  }

  // Scalar metadata must be finite numbers when present. These fields reach
  // the browser HUD (brain id, stats block), where a string would be rendered
  // as markup instead of computed, so a non-number here is rejected at the door.
  for (const field of [
    'version',
    'score',
    'mutationIndex',
    'mutationFactor',
    'diff',
  ] as const) {
    const fieldValue = model[field];
    if (fieldValue !== undefined && !isFiniteNumber(fieldValue)) return false;
  }

  const kind = model.kind === undefined ? 'neural' : model.kind;
  if (kind !== 'neural' && kind !== 'mixed') return false;
  if (kind === 'mixed') {
    const expertIds = model.expertIds;
    if (
      !Array.isArray(expertIds) ||
      expertIds.length === 0 ||
      expertIds.length > MAX_SLOT_IDS ||
      expertIds.some((id) => !isSlotId(id))
    ) {
      return false;
    }
  }
  return true;
}
