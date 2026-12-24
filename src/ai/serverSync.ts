/**
 * Sync between the browser games and the phantom-ai-training server.
 *
 * Base models flow down: at boot (and via the "Load base models" buttons)
 * the best community-submitted brain per group is fetched from the server
 * and written to localStorage; base models are ranked by globalScore (a
 * cross-track aggregate for circuit, plain score elsewhere). Trained brains
 * flow up: a submit only lands when its global score beats the group's stored
 * best, and circuit submits need at least MIN_TRACKS distinct tracks backing
 * the globalScore.
 */
import { readJson } from '../utilities/storage';
import { showToast } from '../utilities/toast';
import type { ModelsByLayerCount } from './utils';

// circuit eligibility gate — must match the server's MIN_CIRCUIT_TRACKS (server/src/acceptance.ts)
export const MIN_TRACKS = 10;

/** Live server (Railway, see .railway/railway.ts). The games are served from
 *  GitHub Pages, so these fetches cross origins (CORS is open on the server). */
export const SERVER_URL =
  'https://phantom-game-ai-training-production.up.railway.app';

const CLIENT_ID_KEY = 'phantom_client_id';
const LOAD_TIMEOUT_MS = 5000;
const SUBMIT_TIMEOUT_MS = 30000;
const SUBMITTED_CAP = 500;

/** Submit pacing: one POST in flight at a time, at most one per group per
 * cooldown, and exponential backoff (30s..5min) while the server fails. */
const PACE = {
  cooldownMs: 60_000,
  backoffStartMs: 30_000,
  backoffCapMs: 5 * 60_000,
};
export function setPaceForTests(p: Partial<typeof PACE>): void {
  Object.assign(PACE, p);
}

/** Clears all submit-machinery state (timers, queue, backoff) between tests. */
export function resetSubmitStateForTests(): void {
  chain = Promise.resolve();
  backoffUntil = 0;
  backoffStep = 0;
  lastSubmitAt.clear();
  inFlightSigs.clear();
  latestPending.clear();
  for (const t of retryTimers.values()) clearTimeout(t);
  retryTimers.clear();
  unloading = false;
}

/** Stable browser identity for this visitor, per the server's client protocol. */
export function clientId(): string {
  let id = localStorage.getItem(CLIENT_ID_KEY);
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem(CLIENT_ID_KEY, id);
  }
  return id;
}

/** the page is going away: qualifying submits go out on sendBeacon, because
 *  a fetch queued on the submit chain would be aborted by the unload */
let unloading = false;

/**
 * Flag the submit module for the unload flush: qualifying submits go out on
 * a sendBeacon, because a fetch queued on the submit chain would be aborted
 * by the unload. bindUnloadFlush sets it right before the final save pass.
 */
function beginUnload(): void {
  unloading = true;
}

/** The page came back (restored from the back/forward cache): the unload
 *  flush already ran, so submits go back through the fetch chain. */
function endUnload(): void {
  unloading = false;
}

/**
 * Wire one game's final flush. On pagehide — the unload event that fires on
 * every browser, including iOS Safari where beforeunload never fires — the
 * save pass runs and the submit module is flagged, so qualifying models go
 * out on a sendBeacon instead of dying in the fetch chain. pagehide also
 * fires when the page enters the back/forward cache; when the page is shown
 * again from that cache (pageshow with persisted), submits return to the
 * fetch chain.
 */
export function bindUnloadFlush(save: () => void): void {
  window.addEventListener('pagehide', () => {
    beginUnload();
    save();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) endUnload();
  });
}

function timedFetch(
  url: string,
  init: RequestInit = {},
  timeoutMs = LOAD_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...init, signal: controller.signal }).finally(() =>
    clearTimeout(timer),
  );
}

/**
 * A timed fetch whose body is parsed as JSON. Resolves to undefined when the
 * request failed (offline, timeout, non-OK) or the body did not parse; a
 * parsed null body is a real answer, so it resolves to null.
 */
async function timedJson(
  url: string,
  init: RequestInit = {},
  timeoutMs = LOAD_TIMEOUT_MS,
): Promise<unknown> {
  let res: Response;
  try {
    res = await timedFetch(url, init, timeoutMs);
  } catch {
    return undefined; // offline, or aborted by the timeout
  }
  if (!res.ok) return undefined;
  try {
    return await res.json();
  } catch {
    return undefined;
  }
}

/**
 * A saved-model document loose enough to use: an object with a levels array.
 * The per-level shape is checked again on the import side.
 */
function isLooseSavedModel<T extends { levels?: unknown }>(
  value: T | null | undefined,
): value is T & { levels: unknown[] } {
  return !!value && Array.isArray(value.levels);
}

function finiteScore(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

interface ModelDoc {
  group: string;
  score: number;
  model: unknown;
}

/**
 * The usable docs of a /api/models answer, normalized: the group key, the
 * ranking score (globalScore first, then score, then the model's own score),
 * and the model itself. Null when the request failed or answered no JSON;
 * an empty list when the server answered but held nothing usable.
 */
function parseModelDocs(data: unknown): ModelDoc[] | null {
  if (data === undefined) return null; // unreachable, or no JSON body
  const docs =
    data && typeof data === 'object'
      ? (data as { models?: unknown }).models
      : undefined;
  if (!Array.isArray(docs)) return [];
  const parsed: ModelDoc[] = [];
  for (const raw of docs) {
    if (!raw || typeof raw !== 'object') continue;
    const doc = raw as {
      group?: unknown;
      score?: unknown;
      globalScore?: unknown;
      model?: { levels?: unknown; score?: unknown };
    };
    if (typeof doc.group !== 'string') continue;
    if (!isLooseSavedModel(doc.model)) continue;
    parsed.push({
      group: doc.group,
      score:
        finiteScore(doc.globalScore) ??
        finiteScore(doc.score) ??
        finiteScore(doc.model.score) ??
        0,
      model: doc.model,
    });
  }
  return parsed;
}

/**
 * Best submitted brain per group key, or null when the server is
 * unreachable or answers non-OK. An empty record means the server answered
 * but has no (usable) model for this game yet. Each group keeps only its
 * top-scoring model — that is what a fresh visitor should start from.
 */
export async function fetchBaseModels(
  game: string,
): Promise<Record<string, { score: number; model: unknown }> | null> {
  const docs = parseModelDocs(
    await timedJson(
      `${SERVER_URL}/api/models?game=${encodeURIComponent(game)}&limit=200`,
    ),
  );
  if (docs === null) return null;
  const best: Record<string, { score: number; model: unknown }> = {};
  for (const doc of docs) {
    if (!doc.group.startsWith(`${game}_`)) continue;
    if (!best[doc.group] || doc.score > best[doc.group].score)
      best[doc.group] = { score: doc.score, model: doc.model };
  }
  return best;
}

const baseKey = (game: string): string => `phantom_base_${game}`;
const submittedKey = (game: string): string => `phantom_submitted_${game}`;
const syncKey = (game: string): string => `phantom_sync_${game}`;

/**
 * The server snapshot: the best score known per group key, from the last
 * successful server query or successful submit. `{}` is a valid snapshot —
 * the server was reachable and held nothing (yet), which is exactly the
 * state where a first submit is needed.
 */
export function recordBaseScores(
  game: string,
  scores: Record<string, number>,
): void {
  localStorage.setItem(baseKey(game), JSON.stringify(scores));
  stampSync(game);
}

/**
 * Timestamp (ms) of the last successful server sync for a game: base load,
 * upload, 409-not-better snapshot, remote reload or remote delete. Null when
 * the client never talked to the server for this game.
 */
export function lastSyncAt(game: string): number | null {
  const raw = localStorage.getItem(syncKey(game));
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function stampSync(game: string): void {
  localStorage.setItem(syncKey(game), String(Date.now()));
}

export function baseScores(game: string): Record<string, number> {
  const parsed = readJson<Record<string, number> | null>(baseKey(game), null);
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/**
 * Loads the base models from the server and writes them to localStorage.
 * There is no bundled preset fallback: when the server is unreachable, the
 * visitor's own localStorage saves are left as-is, no snapshot is recorded,
 * and `written` is empty. A reachable-but-empty server records an empty
 * snapshot (so first submits are not blocked) but writes nothing. `onlyMissing`
 * skips groups the visitor already has a save for, which is what the boot
 * call uses so local training is never overwritten.
 */
export async function loadBaseModels(
  game: string,
  io: { importModels(models: Record<string, unknown> | null): string[] },
  onlyMissing = false,
): Promise<{ source: 'server' | 'none'; written: string[]; synced: boolean }> {
  const models = await fetchBaseModels(game);
  if (models === null) return { source: 'none', written: [], synced: false };
  recordBaseScores(
    game,
    Object.fromEntries(Object.entries(models).map(([g, e]) => [g, e.score])),
  );
  if (!Object.keys(models).length)
    return { source: 'none', written: [], synced: true };
  const keys = onlyMissing
    ? Object.keys(models).filter((key) => !localStorage.getItem(key))
    : Object.keys(models);
  const toImport: Record<string, unknown[]> = {};
  for (const k of keys) {
    toImport[k] = [models[k].model];
  }
  return { source: 'server', written: io.importModels(toImport), synced: true };
}

// Games that already registered an 'online' retry listener: one listener
// per game, so a repeated boot load never stacks duplicates.
const onlineRetryRegistered = new Set<string>();

/**
 * Fire-and-forget boot load of the base models: fetches only the missing
 * server models, imports them into localStorage, and logs the written keys.
 * `onWritten` runs (typically a race re-initialization) when anything was
 * written; `onSynced` runs as soon as the latest server scores are known,
 * even when nothing was written, so a page can resubmit local champions.
 * `retryOnOnline` re-runs the whole load when the page reconnects. Errors
 * are logged, never thrown.
 */
export function loadBaseModelsThen(
  game: string,
  io: { importModels(models: Record<string, unknown> | null): string[] },
  onWritten?: () => void,
  onSynced?: () => void,
  retryOnOnline = false,
): void {
  const run = async () => {
    try {
      const { written, synced } = await loadBaseModels(game, io, true);
      if (written.length) {
        console.info(`Loaded base models: ${written.join(', ')}`);
        onWritten?.();
      }
      if (synced) onSynced?.();
    } catch (err) {
      console.warn(`Unable to load base ${game} models`, err);
    }
  };
  void run();
  // One 'online' retry per game: a second loadBaseModelsThen for the same
  // game must not stack a second listener that re-runs the load again.
  if (retryOnOnline && !onlineRetryRegistered.has(game)) {
    onlineRetryRegistered.add(game);
    window.addEventListener('online', () => void run());
  }
}

/**
 * Fetches the single best stored model of one group from the server.
 * Null when the server is unreachable, errors, or holds no model for it.
 */
async function fetchGroupModel(
  game: string,
  group: string,
): Promise<ModelDoc | null> {
  const docs = parseModelDocs(
    await timedJson(
      `${SERVER_URL}/api/models?game=${encodeURIComponent(game)}&group=${encodeURIComponent(group)}&limit=1`,
    ),
  );
  if (docs === null) return null;
  return docs.find((doc) => doc.group === group) ?? null;
}

/**
 * Fetches one group's best stored model from the server and imports it into
 * localStorage, overwriting the local save of that group. Also refreshes the
 * group's snapshot score and the sync stamp. Returns the server-side score,
 * or null when nothing could be imported (offline, no model, bad shape).
 */
export async function fetchRemoteModel(
  game: string,
  group: string,
  io: { importModels(models: Record<string, unknown> | null): string[] },
): Promise<number | null> {
  const found = await fetchGroupModel(game, group);
  if (!found) return null;
  const written = io.importModels({ [group]: [found.model] });
  if (!written.length) return null;
  const snapshot = baseScores(game);
  snapshot[group] = Math.max(finiteScore(snapshot[group]) ?? 0, found.score);
  recordBaseScores(game, snapshot);
  return found.score;
}

/**
 * Deletes all stored models of one group on the server, then clears the
 * group's local snapshot score and submitted signatures so it can be
 * re-uploaded from scratch. The local brain saves are kept. Returns the
 * number of server docs deleted, or null when the request failed.
 */
export async function deleteRemoteModels(
  game: string,
  group: string,
): Promise<number | null> {
  let res: Response;
  try {
    res = await timedFetch(
      `${SERVER_URL}/api/models?game=${encodeURIComponent(game)}&group=${encodeURIComponent(group)}`,
      { method: 'DELETE', headers: { 'x-client-id': clientId() } },
    );
  } catch {
    return null;
  }
  if (!res.ok) return null;
  let deleted = 0;
  try {
    const data = (await res.json()) as { deleted?: unknown };
    if (typeof data.deleted === 'number' && data.deleted >= 0)
      deleted = data.deleted;
  } catch {
    // the server always answers JSON; treat an unparseable body as 0 docs
  }
  const snapshot = baseScores(game);
  if (group in snapshot) {
    delete snapshot[group];
    localStorage.setItem(baseKey(game), JSON.stringify(snapshot));
  }
  const prefix = `${group}@`;
  const sigs = readSubmittedSigs(game);
  const kept = sigs.filter((sig) => !sig.startsWith(prefix));
  if (kept.length !== sigs.length)
    localStorage.setItem(submittedKey(game), JSON.stringify(kept));
  stampSync(game);
  return deleted;
}

interface SubmitResult {
  ok: boolean;
  /** the server already had a better model for this group */
  notBetter: boolean;
  /** the server's current best score, when notBetter */
  best: number;
  /** the server rejected the payload (a 4xx other than 409) */
  rejected: boolean;
  /** the rejection reason, when rejected */
  error?: string;
}

/**
 * The body of a rejected submit: the server's error string and, on a 409,
 * the best score it already holds. An unparseable body or a missing field
 * leaves the fields undefined; the caller applies its fallback.
 */
async function parseErrorBody(
  res: Response,
): Promise<{ best?: number; error?: string }> {
  try {
    const data = (await res.json()) as { best?: unknown; error?: unknown };
    return {
      best: typeof data.best === 'number' ? data.best : undefined,
      error: typeof data.error === 'string' ? data.error : undefined,
    };
  } catch {
    return {};
  }
}

/** The wire body of a submit, shared by the POST and the unload beacon. */
function submitPayload(item: Pending): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    game: item.game,
    group: item.group,
    model: item.model,
    score: item.score,
  };
  if (item.globalScore !== undefined) payload.globalScore = item.globalScore;
  if (item.trackCount !== undefined) payload.trackCount = item.trackCount;
  return payload;
}

/** Submits one brain to the server. */
async function submitModel(item: Pending): Promise<SubmitResult> {
  try {
    const res = await timedFetch(
      `${SERVER_URL}/api/models`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-client-id': clientId(),
        },
        body: JSON.stringify(submitPayload(item)),
      },
      SUBMIT_TIMEOUT_MS,
    );
    if (res.ok) return { ok: true, notBetter: false, best: 0, rejected: false };
    if (res.status === 409) {
      const body = await parseErrorBody(res);
      return {
        ok: false,
        notBetter: true,
        best: body.best ?? 0,
        rejected: true,
        error: body.error ?? '',
      };
    }
    if (res.status === 429) {
      // The server's write limiter fired: the payload is fine, so this goes
      // through the generic failure path (backoff + retry) instead of being
      // recorded as a terminal rejection that would drop the model.
      return { ok: false, notBetter: false, best: 0, rejected: false };
    }
    if (res.status >= 400 && res.status < 500) {
      const body = await parseErrorBody(res);
      return {
        ok: false,
        notBetter: false,
        best: 0,
        rejected: true,
        error: body.error ?? `HTTP ${res.status}`,
      };
    }
    return { ok: false, notBetter: false, best: 0, rejected: false };
  } catch {
    return { ok: false, notBetter: false, best: 0, rejected: false };
  }
}

function signature(
  group: string,
  model: { version?: number; mutationIndex?: number; score?: number },
  globalScore?: number,
): string {
  const score = finiteScore(model.score) ?? 0;
  const gStr = `:g${(finiteScore(globalScore) ?? 0).toFixed(4)}`;
  return `${group}@${model.version ?? 0}:${model.mutationIndex ?? 0}:${score.toFixed(4)}${gStr}`;
}

interface Pending {
  game: string;
  group: string;
  model: ModelsByLayerCount[number];
  score: number;
  globalScore?: number;
  trackCount?: number;
  sig: string;
}

const pairKey = (game: string, group: string): string => `${game}:${group}`;

function readSubmittedSigs(game: string): string[] {
  const parsed = readJson<unknown>(submittedKey(game), null);
  return Array.isArray(parsed) ? parsed : [];
}

function recordSubmittedSig(game: string, sig: string): void {
  const sigs = readSubmittedSigs(game);
  if (sigs.includes(sig)) return;
  localStorage.setItem(
    submittedKey(game),
    JSON.stringify([...sigs, sig].slice(-SUBMITTED_CAP)),
  );
}

/** The submit machinery: a single FIFO chain (one POST in flight at a
 * time), a per-group cooldown, and a global backoff after failures. */
let chain: Promise<void> = Promise.resolve();
let backoffUntil = 0;
let backoffStep = 0;
const lastSubmitAt = new Map<string, number>();
const inFlightSigs = new Set<string>();
const latestPending = new Map<string, Pending>();
const retryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleRetry(k: string, delayMs: number): void {
  const existing = retryTimers.get(k);
  if (existing) clearTimeout(existing);
  retryTimers.set(
    k,
    setTimeout(() => {
      retryTimers.delete(k);
      const item = latestPending.get(k);
      if (!item) return;
      consider(item.game, item.group, item);
    }, delayMs),
  );
}

/**
 * One submit result: a success or a terminal server answer records the
 * signature and the snapshot; a transport failure backs off and schedules a
 * retry of the same item.
 */
function handleResult(item: Pending, result: SubmitResult): void {
  const ranking = finiteScore(item.globalScore) ?? item.score;
  if (result.ok) {
    backoffUntil = 0;
    backoffStep = 0;
    recordSubmittedSig(item.game, item.sig);
    const snapshot = baseScores(item.game);
    snapshot[item.group] = Math.max(
      finiteScore(snapshot[item.group]) ?? ranking,
      ranking,
    );
    recordBaseScores(item.game, snapshot);
    const toastMsg =
      item.globalScore !== undefined
        ? `☁️ Uploaded ${item.group} · global ${ranking.toFixed(2)}`
        : `☁️ Uploaded ${item.group} · score ${item.score.toFixed(2)}`;
    showToast(toastMsg, { tone: 'success' });
    return;
  }
  if (result.notBetter) {
    recordSubmittedSig(item.game, item.sig);
    const snapshot = baseScores(item.game);
    snapshot[item.group] = Math.max(
      finiteScore(snapshot[item.group]) ?? Number.NEGATIVE_INFINITY,
      result.best,
      ranking,
    );
    recordBaseScores(item.game, snapshot);
    showToast(
      `☁️ Server already has a better ${item.group} · best ${result.best.toFixed(2)}`,
      { tone: 'info' },
    );
    return;
  }
  if (result.rejected) {
    recordSubmittedSig(item.game, item.sig);
    showToast(
      `☁️ Server rejected ${item.group}: ${result.error ?? 'request was invalid'}`,
      { tone: 'error' },
    );
    return;
  }
  backoffStep = Math.min(backoffStep + 1, 16);
  const wait = Math.min(
    PACE.backoffCapMs,
    PACE.backoffStartMs * 2 ** (backoffStep - 1),
  );
  backoffUntil = Date.now() + wait;
  console.warn(
    `⚠️ submit of ${item.group} failed, retrying in ${Math.round(wait / 1000)}s`,
  );
  scheduleRetry(pairKey(item.game, item.group), wait);
}

function enqueue(item: Pending): void {
  inFlightSigs.add(item.sig);
  chain = chain
    .then(async () => {
      try {
        const result = await submitModel(item);
        handleResult(item, result);
      } finally {
        // The sig is out of flight before the next item starts, so a newer
        // model for the same group can be enqueued in the meantime.
        inFlightSigs.delete(item.sig);
      }
    })
    .catch(() => undefined);
}

function removeSubmittedSig(game: string, sig: string): void {
  const sigs = readSubmittedSigs(game);
  localStorage.setItem(
    submittedKey(game),
    JSON.stringify(sigs.filter((s) => s !== sig)),
  );
}

/**
 * The unload path: the fetch chain dies with the page, so the model goes out
 * on a sendBeacon — the only request the browser guarantees before the unload
 * completes. A queued beacon is recorded up front (it is guaranteed to
 * arrive); a refused one stays unrecorded so the next visit re-sends the
 * model.
 */
function submitViaBeacon(item: Pending): void {
  const payload = submitPayload(item);
  // a beacon cannot set headers, so the client id rides in the body
  payload.clientId = clientId();
  const sent = navigator.sendBeacon(
    `${SERVER_URL}/api/models`,
    new Blob([JSON.stringify(payload)], { type: 'application/json' }),
  );
  if (sent) {
    recordSubmittedSig(item.game, item.sig);
  } else {
    console.warn(`⚠️ unload beacon for ${item.group} was not queued`);
  }
}

function consider(game: string, group: string, item: Pending): void {
  // Re-validate on the way in: the server snapshot may have moved, or the
  // signature may have been recorded in the meantime.
  const ranking = finiteScore(item.globalScore) ?? item.score;
  const serverBest = finiteScore(baseScores(game)[group]);
  if (readSubmittedSigs(game).includes(item.sig)) {
    if (serverBest !== undefined && serverBest >= ranking) return;
    // The server no longer holds this model (e.g. the DB was reset): the
    // recorded signature is stale, drop it so the model can go back up.
    removeSubmittedSig(game, item.sig);
  } else if (serverBest !== undefined && ranking <= serverBest) {
    return; // doesn't beat what the server already has
  }
  // serverBest === undefined here means either "never queried" or "queried
  // and the server has nothing for this group yet": both are legitimate
  // first-submit states, so the model goes up.
  if (
    unloading &&
    typeof navigator !== 'undefined' &&
    typeof navigator.sendBeacon === 'function'
  ) {
    submitViaBeacon(item);
    return;
  }
  if (inFlightSigs.has(item.sig)) return;
  const k = pairKey(game, group);
  latestPending.set(k, item);
  const now = Date.now();
  if (now < backoffUntil) {
    scheduleRetry(k, backoffUntil - now);
    return;
  }
  const last = lastSubmitAt.get(k) ?? 0;
  if (now - last < PACE.cooldownMs) {
    // Throttled: the current champion is re-checked at the boundary, so the
    // best model still makes it to the server.
    scheduleRetry(k, PACE.cooldownMs - (now - last));
    return;
  }
  lastSubmitAt.set(k, now);
  enqueue(item);
}

interface SubmitHooks {
  /** Cross-track record for a group; when present the submit is ranked by
   *  this aggregate and gated on MIN_TRACKS distinct tracks (circuit). */
  globalScore?: (
    group: string,
  ) => { globalScore: number; trackCount: number } | null;
}

/**
 * onSaved hook for fileUtilities: when a group's top model beats the base
 * reference score for that group, it is submitted to the server once per
 * (group, version, mutation, score). Submits are serialized (one in flight
 * at a time), rate-limited per group, and back off exponentially on failure;
 * a failed signature is retried, so nothing is lost.
 */
export function makeSubmitChecker(
  game: string,
  hooks?: SubmitHooks,
): (group: string, models: ModelsByLayerCount[number][]) => void {
  return (group, models) => {
    if (!Array.isArray(models) || !models.length) return;
    const top = models.reduce((a, b) =>
      (finiteScore(b.score) ?? 0) > (finiteScore(a.score) ?? 0) ? b : a,
    );
    const topScore = finiteScore(top.score);
    if (topScore === undefined) return;

    let globalScore: number | undefined;
    let trackCount: number | undefined;
    if (hooks?.globalScore) {
      const record = hooks.globalScore(group);
      if (!record || record.trackCount < MIN_TRACKS) return; // not eligible yet: too few distinct tracks
      globalScore = record.globalScore;
      trackCount = record.trackCount;
    }

    consider(game, group, {
      game,
      group,
      model: top,
      score: topScore,
      globalScore,
      trackCount,
      sig: signature(group, top, globalScore),
    });
  };
}
