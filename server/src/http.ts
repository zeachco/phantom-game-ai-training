// Request handling for the phantom-ai-training API. Kept separate from the
// Bun.serve bootstrap (index.ts) so tests can import `handle` and exercise
// every route without starting a server or needing Mongo.
import { randomUUID } from 'node:crypto';
import { decideModelAcceptance } from './acceptance.ts';
import { VERIFY_TOLERANCE } from './config.ts';
import {
  type ClientDoc,
  getDb,
  type ModelDoc,
  MongoNotReadyError,
  mongoState,
  type ScoreDoc,
} from './db.ts';
import { bestModelPerVariantPipeline, MODEL_RANK_SORT } from './modelsQuery.ts';
import { rateLimit } from './rateLimit.ts';
import { GAMES, type Game, isGame, isSavedModel, isUuid } from './validate.ts';

// instanceof is unreliable here: Bun can load two copies of the mongodb
// package, so the thrown driver error does not match the imported classes.
// Driver errors all carry a Mongo* name (MongoParseError, MongoServerError,
// MongoServerSelectionError, ...).
function isMongoError(err: unknown): err is Error {
  return (
    err instanceof Error &&
    typeof err.name === 'string' &&
    err.name.startsWith('Mongo')
  );
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

function badRequest(message: string, extra?: Record<string, unknown>) {
  return new HttpError(400, message, extra);
}

const CORS_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'content-type, x-client-id',
  'access-control-max-age': '86400',
};

function json(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  return Response.json(data, {
    status,
    headers: { ...CORS_HEADERS, ...extraHeaders },
  });
}

// Brain payloads are a few kilobytes; 8 MiB is generous headroom. The cap
// keeps one oversized POST from exhausting server memory. It is enforced
// while reading (readCappedBody), so even a chunked body without a
// content-length cannot make the server buffer more than the cap.
const MAX_BODY_BYTES = 8 * 1024 * 1024;

// The shipped client submits one model per request; the cap keeps a
// hand-crafted request from stuffing hundreds of brains into one call.
const MAX_MODELS_PER_SUBMIT = 64;

// Read the whole body, capped while reading: the byte count is checked
// after every chunk, so a body that never ends (or one far past the cap)
// costs at most the cap plus one chunk of memory. req.text() would buffer
// first and check after, which a chunked request with no content-length
// could exploit to exhaust server memory.
async function readCappedBody(req: Request): Promise<string> {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        throw new HttpError(413, 'request body too large');
      }
      chunks.push(value);
    }
  } catch (err) {
    // The cap fired or the stream broke: cancel the body so the runtime can
    // close the request instead of holding it until garbage collection.
    await reader.cancel().catch(() => {});
    throw err;
  }
  const body = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    body.set(chunk, at);
    at += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new HttpError(413, 'request body too large');
  }
  let text: string;
  try {
    text = await readCappedBody(req);
  } catch (err) {
    if (err instanceof HttpError) throw err; // the cap fired: keep the 413
    throw new HttpError(400, 'invalid json body');
  }
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid json body');
  }
  return typeof parsed === 'object' && parsed !== null
    ? (parsed as Record<string, unknown>)
    : {};
}

function clientIdOf(
  req: Request,
  body: Record<string, unknown>,
): string | null {
  const header = req.headers.get('x-client-id');
  if (isUuid(header)) return header;
  if (isUuid(body.clientId)) return body.clientId as string;
  return null;
}

function requireClientId(req: Request, body: Record<string, unknown>): string {
  const id = clientIdOf(req, body);
  if (!id) {
    throw badRequest(
      'missing client id: send a v4 uuid as the x-client-id header (or body.clientId)',
    );
  }
  return id;
}

function clampLimit(raw: string | null): number {
  const n = raw === null ? 50 : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.min(Math.floor(n), 200);
}

async function bestModelScore(
  db: Awaited<ReturnType<typeof getDb>>,
  game: string,
  group: string,
): Promise<number> {
  const docs = await db
    .collection<ModelDoc>('models')
    .find({ game, group })
    .sort(MODEL_RANK_SORT)
    .limit(200)
    .project({ globalScore: 1, score: 1 })
    .toArray();
  return docs.reduce(
    (m, d) => Math.max(m, d.globalScore ?? d.score ?? Number.NEGATIVE_INFINITY),
    Number.NEGATIVE_INFINITY,
  );
}

async function bestVerifiedScore(
  db: Awaited<ReturnType<typeof getDb>>,
  game: string,
): Promise<number> {
  const [top] = await db
    .collection<ScoreDoc>('scores')
    .find({ game, verified: true })
    .sort({ score: -1 })
    .project({ score: 1 })
    .limit(1)
    .toArray();
  return top?.score ?? Number.NEGATIVE_INFINITY;
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

async function touchClient(req: Request, id: string): Promise<ClientDoc> {
  const db = await getDb();
  const now = Date.now();
  const doc = await db.collection<ClientDoc>('clients').findOneAndUpdate(
    { _id: id },
    {
      $set: {
        lastSeen: now,
        userAgent: req.headers.get('user-agent') ?? undefined,
      },
      $setOnInsert: { firstSeen: now },
    },
    { upsert: true, returnDocument: 'after' },
  );
  if (!doc) throw new Error('client upsert failed');
  return doc;
}

function requireGame(value: unknown): Game {
  if (!isGame(value))
    throw badRequest(`game must be one of: ${GAMES.join(', ')}`);
  return value;
}

// GET filters treat game as optional, but a present-but-invalid value is
// still a bad request.
function optionalGameParam(raw: string | null): Game | null {
  return raw === null ? null : requireGame(raw);
}

// The storage key for one brain group (e.g. "cave_5"). Both mutating model
// endpoints validate it the same way, so the rule lives here once.
const MAX_GROUP_LENGTH = 64;
function requireGroup(raw: unknown): string {
  const group = typeof raw === 'string' ? raw.trim() : '';
  if (group.length === 0 || group.length > MAX_GROUP_LENGTH) {
    throw badRequest(
      'group is required (the storage key, e.g. "cave_5" or "circuit_mixed_2")',
    );
  }
  return group;
}

// GET filters (group on /api/models, seed on /api/scores) go straight into
// Mongo filters that no index covers on its own, so an oversized value
// would turn every request into an expensive scan. The cap matches the
// 64-char budget the POST paths apply to group and seed. A longer value is
// a bad request, not a silent truncation: truncating a filter would answer
// for a different key than the caller asked for.
const MAX_FILTER_LENGTH = 64;
function optionalFilter(raw: string | null, name: string): string | null {
  if (raw === null) return null;
  if (raw.length > MAX_FILTER_LENGTH)
    throw badRequest(`${name} must be at most ${MAX_FILTER_LENGTH} characters`);
  return raw;
}

// Public listings never carry client ids: a client id identifies a browser,
// and nothing on a leaderboard or a model list needs it (the verify route
// hides the stored doc from its errors for the same reason). The POST
// answers still return the doc to the client that submitted it.
function publicModel(doc: ModelDoc): Omit<ModelDoc, 'clientId'> {
  const { clientId: _clientId, ...rest } = doc;
  return rest;
}

function publicScore(doc: ScoreDoc): Omit<ScoreDoc, 'clientId' | 'verifiedBy'> {
  const { clientId: _clientId, verifiedBy: _verifiedBy, ...rest } = doc;
  return rest;
}

// GET /api/models — best model per variant, or the full ranked list with
// all=1 (debugging/admin).
async function handleModelsGet(url: URL): Promise<unknown> {
  const game = optionalGameParam(url.searchParams.get('game'));
  const group = optionalFilter(url.searchParams.get('group'), 'group');
  const limit = clampLimit(url.searchParams.get('limit'));
  const all = url.searchParams.get('all') === '1';
  const filter: Record<string, unknown> = {};
  if (game) filter.game = game;
  if (group) filter.group = group;
  const db = await getDb();
  if (all) {
    // Full ranked list (debugging/admin): every doc, best first.
    const models = await db
      .collection<ModelDoc>('models')
      .find(filter)
      .sort(MODEL_RANK_SORT)
      .limit(limit)
      .toArray();
    return { count: models.length, models: models.map(publicModel) };
  }
  // Best per variant: one doc per { game, group } (group encodes the neural
  // architecture, e.g. "circuit_4" = 4 hidden layers), ranked by globalScore
  // (backfilled on legacy docs, see scripts/migrate-models.ts).
  const grouped = await db
    .collection<ModelDoc>('models')
    .aggregate(bestModelPerVariantPipeline(filter, limit))
    .toArray();
  const models = grouped.map((d) => publicModel((d as { doc: ModelDoc }).doc));
  return { count: models.length, models };
}

// DELETE /api/models — delete every stored model for one { game, group }
// pair so the group can start over (and re-upload) from scratch. Deleting is
// the most destructive call on the API, so the caller identifies itself like
// every other mutating endpoint, and the deletion is logged for audit.
async function handleModelsDelete(
  req: Request,
  url: URL,
  body: Record<string, unknown>,
): Promise<unknown> {
  const game = requireGame(url.searchParams.get('game'));
  const group = requireGroup(url.searchParams.get('group'));
  const clientId = requireClientId(req, body);
  const db = await getDb();
  const result = await db
    .collection<ModelDoc>('models')
    .deleteMany({ game, group });
  console.log(
    `deleted ${result.deletedCount} model doc(s): game=${game} group=${group} by=${clientId}`,
  );
  return { deleted: result.deletedCount };
}

// POST /api/models — submit one or more weight configurations.
async function handleModelsSubmit(
  req: Request,
  body: Record<string, unknown>,
): Promise<unknown> {
  const game = requireGame(body.game);
  const group = requireGroup(body.group);
  const clientId = requireClientId(req, body);
  const rawModels = Array.isArray(body.models) ? body.models : [body.model];
  if (rawModels.length > MAX_MODELS_PER_SUBMIT) {
    throw badRequest(
      `too many models in one submit (max ${MAX_MODELS_PER_SUBMIT})`,
    );
  }
  const models = rawModels.filter(isSavedModel);
  if (models.length === 0) {
    throw badRequest(
      'no valid brain found: send "model" or "models" with the saved shape { kind, levels: [{ weights: number[][] }], expertIds?: string[] (mixed) }',
    );
  }
  const score =
    typeof body.score === 'number' && Number.isFinite(body.score)
      ? body.score
      : undefined;
  const globalScore =
    typeof body.globalScore === 'number' && Number.isFinite(body.globalScore)
      ? body.globalScore
      : undefined;
  const trackCount = Number.isInteger(body.trackCount)
    ? (body.trackCount as number)
    : undefined;
  const db = await getDb();
  const currentBest = await bestModelScore(db, game, group);
  const decision = decideModelAcceptance({
    game,
    submittedGlobal: globalScore ?? score,
    trackCount,
    currentBest,
  });
  if (!decision.ok) {
    throw new HttpError(decision.status, decision.reason, {
      accepted: false,
      best: Number.isFinite(currentBest) ? currentBest : undefined,
      submitted: globalScore ?? score,
    });
  }
  const now = Date.now();
  const docs = models.map((model) => ({
    _id: randomUUID(),
    game,
    group,
    clientId,
    score,
    globalScore,
    trackCount,
    model,
    submittedAt: now,
  }));
  const result = await db.collection<ModelDoc>('models').insertMany(docs);
  return { created: docs.length, ids: Object.values(result.insertedIds) };
}

// GET /api/scores — the leaderboard, best score first.
async function handleScoresGet(url: URL): Promise<unknown> {
  const game = optionalGameParam(url.searchParams.get('game'));
  const seed = optionalFilter(url.searchParams.get('seed'), 'seed');
  const verifiedParam = url.searchParams.get('verified');
  const limit = clampLimit(url.searchParams.get('limit'));
  const filter: Record<string, unknown> = {};
  if (game) filter.game = game;
  if (seed) filter.seed = seed;
  if (verifiedParam === 'true') filter.verified = true;
  if (verifiedParam === 'false') filter.verified = false;
  const db = await getDb();
  const scores = await db
    .collection<ScoreDoc>('scores')
    .find(filter)
    .sort({ score: -1 })
    .limit(limit)
    .toArray();
  return { count: scores.length, scores: scores.map(publicScore) };
}

// POST /api/scores — upload a score to compete. Stored unverified until a
// separate verifying process confirms it (see POST /api/scores/:id/verify).
async function handleScoresSubmit(
  req: Request,
  body: Record<string, unknown>,
): Promise<unknown> {
  const game = requireGame(body.game);
  const score = body.score;
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    throw badRequest('score must be a finite number');
  }
  const clientId = requireClientId(req, body);
  const seed =
    body.seed === undefined || body.seed === null
      ? 'live'
      : typeof body.seed === 'number'
        ? String(body.seed)
        : String(body.seed).slice(0, 64);
  const group =
    typeof body.group === 'string' ? body.group.slice(0, 64) : undefined;
  const modelId = isUuid(body.modelId) ? body.modelId : undefined;
  const db = await getDb();
  const doc: ScoreDoc = {
    _id: randomUUID(),
    game,
    seed,
    group,
    clientId,
    score,
    modelId,
    verified: false,
    submittedAt: Date.now(),
  };
  await db.collection<ScoreDoc>('scores').insertOne(doc);
  return doc;
}

async function handleVerify(
  req: Request,
  scoreId: string,
  body: Record<string, unknown>,
): Promise<ScoreDoc> {
  const verifierId = requireClientId(req, body);
  const confirmed = body.confirmedScore;
  if (typeof confirmed !== 'number' || !Number.isFinite(confirmed)) {
    throw badRequest(
      'confirmedScore must be a finite number (the score the replay produced)',
    );
  }
  const db = await getDb();
  const doc = await db.collection<ScoreDoc>('scores').findOne({ _id: scoreId });
  if (!doc) throw new HttpError(404, 'score not found');
  if (doc.verified)
    // No doc in the error body: the stored doc carries the claimant's
    // clientId, and an error must not hand it to any caller.
    throw new HttpError(409, 'score is already verified');

  // The replay must come from a different browser than the claimant, so a
  // visitor cannot verify their own score by echoing it back.
  if (verifierId === doc.clientId) {
    throw new HttpError(
      403,
      'cannot verify your own score: the replay must come from another client',
    );
  }

  // A claim only matters if it would stand above the verified best so far.
  const best = await bestVerifiedScore(db, doc.game);
  if (doc.score < best) {
    throw new HttpError(
      409,
      'not a record: the verified best score is already higher',
      {
        score: doc.score,
        best,
      },
    );
  }

  // The replay from another browser must confirm the claimed score.
  const tolerance = Math.abs(doc.score) * VERIFY_TOLERANCE + 1e-9;
  if (confirmed < doc.score - tolerance) {
    throw new HttpError(422, 'replay did not confirm the claimed score', {
      claimed: doc.score,
      replayed: confirmed,
      tolerance,
    });
  }

  const updated = await db.collection<ScoreDoc>('scores').findOneAndUpdate(
    { _id: doc._id, verified: false },
    {
      $set: {
        verified: true,
        verifiedAt: Date.now(),
        verifiedBy: verifierId,
        replayedScore: confirmed,
      },
    },
    { returnDocument: 'after' },
  );
  return updated ?? doc;
}

/**
 * The whole request pipeline: CORS preflight, routing, validation, and the
 * error mapping (HttpError -> its status, Mongo trouble -> 503, anything
 * else -> 500). Exported for tests; index.ts wires it into Bun.serve.
 */
export async function handle(req: Request): Promise<Response> {
  if (req.method === 'OPTIONS')
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  try {
    return await route(req);
  } catch (err) {
    if (err instanceof HttpError) {
      return json({ error: err.message, ...(err.extra ?? {}) }, err.status);
    }
    if (err instanceof MongoNotReadyError) {
      return json({ error: err.message }, 503);
    }
    if (isMongoError(err)) {
      // The driver message carries topology details (hosts, ports, retry
      // state), so it is logged for operators but never sent to the client.
      console.error(err);
      return json({ error: 'mongo unavailable' }, 503);
    }
    console.error(err);
    return json({ error: 'internal server error' }, 500);
  }
}

async function route(req: Request): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (method === 'GET' && path === '/') {
    return json({
      name: 'phantom-ai-training server',
      endpoints: {
        'GET /healthz': 'liveness + mongo state',
        'POST /api/clients':
          'register/touch a client uuid (x-client-id header)',
        'GET /api/clients/me':
          'fetch the client doc for the x-client-id header',
        'POST /api/models':
          "submit weight configs { game, group, model | models[], score?, globalScore?, trackCount? } — accepted only when globalScore beats the group's stored best (circuit: trackCount >= 10)",
        'GET /api/models?game=&group=&limit=&all=1':
          'best model per variant (game+group); all=1 returns the full ranked list',
        'DELETE /api/models?game=&group=':
          'delete every stored model for one { game, group } pair (x-client-id required)',
        'POST /api/scores':
          'upload a score { game, score, seed?, group?, modelId? }',
        'GET /api/scores?game=&seed=&verified=&limit=':
          'leaderboard (best first)',
        'POST /api/scores/:id/verify':
          'verifier (a different client than the claimant) confirms a score { confirmedScore }',
      },
    });
  }

  if (method === 'GET' && path === '/healthz') {
    return json({ ok: true, mongo: mongoState() });
  }

  if (!path.startsWith('/api/')) throw new HttpError(404, 'not found');

  const body: Record<string, unknown> =
    method === 'POST' ? await readJson(req) : {};

  // Every write carries a client id, so that id is the rate-limit key. A
  // request without a valid id fails validation downstream and never
  // reaches the database, so it needs no window. See rateLimit.ts.
  if (method === 'POST' || method === 'DELETE') {
    const id = clientIdOf(req, body);
    if (id) {
      const retryAfter = rateLimit(id);
      if (retryAfter > 0)
        return json(
          { error: 'too many write requests for this client, slow down' },
          429,
          { 'retry-after': String(retryAfter) },
        );
    }
  }

  if (method === 'POST' && path === '/api/clients') {
    const id = requireClientId(req, body);
    const doc = await touchClient(req, id);
    return json(doc, 201);
  }

  if (method === 'GET' && path === '/api/clients/me') {
    const id = requireClientId(req, {});
    const db = await getDb();
    const doc = await db.collection<ClientDoc>('clients').findOne({ _id: id });
    return json(doc ?? null);
  }

  if (path === '/api/models') {
    if (method === 'GET') return json(await handleModelsGet(url));
    if (method === 'POST')
      return json(await handleModelsSubmit(req, body), 201);
    if (method === 'DELETE')
      return json(await handleModelsDelete(req, url, body));
  }

  if (path === '/api/scores') {
    if (method === 'GET') return json(await handleScoresGet(url));
    if (method === 'POST')
      return json(await handleScoresSubmit(req, body), 201);
  }

  const verifyMatch = path.match(/^\/api\/scores\/([^/]+)\/verify$/);
  if (method === 'POST' && verifyMatch) {
    let scoreId: string;
    try {
      scoreId = decodeURIComponent(verifyMatch[1]);
    } catch {
      // malformed percent-encoding (e.g. "%zz") is a bad request, not a
      // server fault: answer 400 instead of letting URIError become a 500
      throw badRequest('malformed score id encoding');
    }
    const doc = await handleVerify(req, scoreId, body);
    // The answer goes to the verifier, not to the client that submitted the
    // score, so it carries no client ids (same rule as the public listings).
    return json(publicScore(doc), 201);
  }

  throw new HttpError(404, 'not found');
}
