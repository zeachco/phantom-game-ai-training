// HTTP-level tests for the whole request pipeline (src/http.ts): routing,
// validation, acceptance, the verify flow, and the error mapping. Mongo is
// replaced by the in-memory FakeDb through mock.module, so no server starts
// and no database is needed.
import { beforeEach, expect, mock, test } from 'bun:test';
import { resetRateLimitsForTests, WRITE_LIMIT } from '../src/rateLimit.ts';
import { FakeDb } from './fakeDb.ts';

class MongoNotReadyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MongoNotReadyError';
  }
}

const holder: { db: FakeDb; error?: unknown } = { db: new FakeDb() };

mock.module('../src/db.ts', () => ({
  getDb: async () => {
    if (holder.error) throw holder.error;
    return holder.db;
  },
  mongoState: () => 'connected',
  MongoNotReadyError,
}));

const { handle } = await import('../src/http.ts');

const CLIENT = '11111111-2222-4333-8444-555555555555';
const VERIFIER = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

function request(method: string, path: string, init?: RequestInit): Request {
  return new Request(`http://server.test${path}`, { method, ...init });
}

function jsonRequest(
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Request {
  return request(method, path, {
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}

function brain() {
  return { kind: 'neural', levels: [{ weights: [[0.5, -0.25]] }] };
}

function modelDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: `model-${Math.random().toString(36).slice(2)}`,
    game: 'cave',
    group: 'cave_5',
    clientId: CLIENT,
    score: 10,
    globalScore: 10,
    model: brain(),
    submittedAt: Date.now(),
    ...overrides,
  };
}

function scoreDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: `score-${Math.random().toString(36).slice(2)}`,
    game: 'cave',
    seed: 'live',
    clientId: CLIENT,
    score: 5,
    verified: false,
    submittedAt: Date.now(),
    ...overrides,
  };
}

function models() {
  return holder.db.collection<Record<string, unknown>>('models');
}

function scores() {
  return holder.db.collection<Record<string, unknown>>('scores');
}

beforeEach(() => {
  holder.db = new FakeDb();
  holder.error = undefined;
  resetRateLimitsForTests();
});

// ---------------------------------------------------------------------------
// Meta routes
// ---------------------------------------------------------------------------

test('OPTIONS preflight answers 204 with open CORS', async () => {
  const res = await handle(request('OPTIONS', '/api/models'));
  expect(res.status).toBe(204);
  expect(res.headers.get('access-control-allow-origin')).toBe('*');
});

test('GET /healthz reports liveness and the mongo state', async () => {
  const res = await handle(request('GET', '/healthz'));
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, mongo: 'connected' });
});

test('GET / lists the endpoints', async () => {
  const res = await handle(request('GET', '/'));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    name: string;
    endpoints: Record<string, string>;
  };
  expect(body.name).toBe('phantom-ai-training server');
  expect(body.endpoints['GET /healthz']).toBeDefined();
});

test('unknown paths answer 404', async () => {
  expect((await handle(request('GET', '/nope'))).status).toBe(404);
  expect(
    (await handle(request('POST', '/api/nope', { body: '{}' }))).status,
  ).toBe(404);
});

// ---------------------------------------------------------------------------
// Models
// ---------------------------------------------------------------------------

test('POST /api/models stores a valid brain and returns its id', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      {
        game: 'cave',
        group: 'cave_5',
        model: brain(),
        score: 10,
      },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as { created: number; ids: string[] };
  expect(body.created).toBe(1);
  expect(body.ids).toHaveLength(1);
  const stored = models().docs[0];
  expect(stored.clientId).toBe(CLIENT);
  expect(stored.game).toBe('cave');
  expect(stored.group).toBe('cave_5');
});

test('POST /api/models rejects an unknown game', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      {
        game: 'snake',
        group: 'cave_5',
        model: brain(),
      },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(400);
});

test('POST /api/models rejects a missing client id', async () => {
  const res = await handle(
    jsonRequest('POST', '/api/models', {
      game: 'cave',
      group: 'cave_5',
      model: brain(),
    }),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    'client id',
  );
});

test('POST /api/models rejects a brain with a bad shape', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      {
        game: 'cave',
        group: 'cave_5',
        model: { levels: 'no' },
      },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    'no valid brain',
  );
});

test('POST /api/models rejects more models than the submit cap', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      {
        game: 'cave',
        group: 'cave_5',
        models: Array.from({ length: 65 }, () => brain()),
        score: 10,
      },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    'too many models',
  );
});

test('POST /api/models answers 409 when the server holds a better brain', async () => {
  models().docs.push(modelDoc({ globalScore: 50, score: 50 }));
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      {
        game: 'cave',
        group: 'cave_5',
        model: brain(),
        score: 10,
      },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(409);
  const body = (await res.json()) as { accepted: boolean; best: number };
  expect(body.accepted).toBe(false);
  expect(body.best).toBe(50);
});

test('POST /api/models accepts a brain that beats the stored best', async () => {
  models().docs.push(modelDoc({ globalScore: 10, score: 10 }));
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      {
        game: 'cave',
        group: 'cave_5',
        model: brain(),
        score: 20,
        globalScore: 20,
      },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(201);
});

test('POST /api/models gates circuit uploads on trackCount', async () => {
  const base = {
    game: 'circuit',
    group: 'circuit_4',
    model: brain(),
    globalScore: 50,
  };
  const noTracks = await handle(
    jsonRequest('POST', '/api/models', base, { 'x-client-id': CLIENT }),
  );
  expect(noTracks.status).toBe(422);
  const withTracks = await handle(
    jsonRequest(
      'POST',
      '/api/models',
      { ...base, trackCount: 10 },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(withTracks.status).toBe(201);
});

test('GET /api/models returns the best doc per group', async () => {
  models().docs.push(
    modelDoc({ group: 'cave_5', globalScore: 10, score: 10 }),
    modelDoc({ group: 'cave_5', globalScore: 30, score: 30 }),
    modelDoc({ group: 'cave_6', globalScore: 20, score: 20 }),
  );
  const res = await handle(request('GET', '/api/models?game=cave'));
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    count: number;
    models: { group: string; globalScore: number }[];
  };
  expect(body.count).toBe(2);
  const cave5 = body.models.find((m) => m.group === 'cave_5');
  expect(cave5?.globalScore).toBe(30);
});

test('GET /api/models?all=1 returns every doc, best first', async () => {
  models().docs.push(
    modelDoc({ group: 'cave_5', globalScore: 10, score: 10 }),
    modelDoc({ group: 'cave_5', globalScore: 30, score: 30 }),
  );
  const res = await handle(request('GET', '/api/models?game=cave&all=1'));
  const body = (await res.json()) as {
    count: number;
    models: { globalScore: number }[];
  };
  expect(body.count).toBe(2);
  expect(body.models[0].globalScore).toBe(30);
  expect(body.models[1].globalScore).toBe(10);
});

test('GET /api/models hides the client id', async () => {
  models().docs.push(modelDoc({ group: 'cave_5', globalScore: 10, score: 10 }));
  const best = await handle(request('GET', '/api/models?game=cave'));
  const bestBody = (await best.json()) as {
    models: Record<string, unknown>[];
  };
  expect(bestBody.models).toHaveLength(1);
  expect(bestBody.models[0]).not.toHaveProperty('clientId');

  const all = await handle(request('GET', '/api/models?game=cave&all=1'));
  const allBody = (await all.json()) as {
    models: Record<string, unknown>[];
  };
  expect(allBody.models[0]).not.toHaveProperty('clientId');
});

test('GET /api/models rejects an unknown game', async () => {
  const res = await handle(request('GET', '/api/models?game=snake'));
  expect(res.status).toBe(400);
});

test('GET /api/models rejects an oversized group filter', async () => {
  // The filter goes straight into the Mongo query; the 64-char cap keeps
  // a hand-crafted URL from forcing an expensive scan with a huge value.
  const res = await handle(
    request('GET', `/api/models?group=${'g'.repeat(65)}`),
  );
  expect(res.status).toBe(400);
  const ok = await handle(request('GET', '/api/models?group=cave_5'));
  expect(ok.status).toBe(200);
});

test('DELETE /api/models removes the group docs and needs a client id', async () => {
  models().docs.push(
    modelDoc({ group: 'cave_5' }),
    modelDoc({ group: 'cave_5', globalScore: 20, score: 20 }),
    modelDoc({ group: 'cave_6', globalScore: 5, score: 5 }),
  );
  const anon = await handle(
    request('DELETE', '/api/models?game=cave&group=cave_5'),
  );
  expect(anon.status).toBe(400);
  const res = await handle(
    request('DELETE', '/api/models?game=cave&group=cave_5', {
      headers: { 'x-client-id': CLIENT },
    }),
  );
  expect(res.status).toBe(200);
  expect(((await res.json()) as { deleted: number }).deleted).toBe(2);
  expect(models().docs).toHaveLength(1);
  expect(models().docs[0].group).toBe('cave_6');
});

test('DELETE /api/models rejects a missing or oversized group', async () => {
  const missing = await handle(
    request('DELETE', '/api/models?game=cave', {
      headers: { 'x-client-id': CLIENT },
    }),
  );
  expect(missing.status).toBe(400);
  const oversized = await handle(
    request('DELETE', `/api/models?game=cave&group=${'x'.repeat(65)}`, {
      headers: { 'x-client-id': CLIENT },
    }),
  );
  expect(oversized.status).toBe(400);
});

// ---------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------

test('POST /api/scores stores an unverified score with a live seed', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/scores',
      { game: 'cave', score: 42 },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    verified: boolean;
    seed: string;
    clientId: string;
    score: number;
  };
  expect(body.verified).toBe(false);
  expect(body.seed).toBe('live');
  expect(body.clientId).toBe(CLIENT);
  expect(body.score).toBe(42);
});

test('POST /api/scores normalizes a numeric seed', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/scores',
      { game: 'cave', score: 1, seed: 7 },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(201);
  expect(((await res.json()) as { seed: string }).seed).toBe('7');
});

test('POST /api/scores rejects a non-finite score', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/scores',
      { game: 'cave', score: 'abc' },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(400);
});

test('POST /api/scores needs a client id', async () => {
  const res = await handle(
    jsonRequest('POST', '/api/scores', { game: 'cave', score: 1 }),
  );
  expect(res.status).toBe(400);
});

test('GET /api/scores ranks best first and applies the limit', async () => {
  scores().docs.push(
    scoreDoc({ score: 5 }),
    scoreDoc({ score: 50 }),
    scoreDoc({ score: 20 }),
  );
  const res = await handle(request('GET', '/api/scores?game=cave&limit=2'));
  const body = (await res.json()) as {
    count: number;
    scores: { score: number }[];
  };
  expect(body.count).toBe(2);
  expect(body.scores[0].score).toBe(50);
  expect(body.scores[1].score).toBe(20);
});

test('GET /api/scores hides the client ids', async () => {
  scores().docs.push(
    scoreDoc({ score: 5, verified: true, verifiedBy: VERIFIER }),
  );
  const res = await handle(request('GET', '/api/scores?game=cave'));
  const body = (await res.json()) as { scores: Record<string, unknown>[] };
  expect(body.scores).toHaveLength(1);
  expect(body.scores[0]).not.toHaveProperty('clientId');
  expect(body.scores[0]).not.toHaveProperty('verifiedBy');
  // the rest of the doc is untouched
  expect(body.scores[0].score).toBe(5);
  expect(body.scores[0].verified).toBe(true);
});

test('GET /api/scores filters by the verified flag', async () => {
  scores().docs.push(
    scoreDoc({ score: 9, verified: true }),
    scoreDoc({ score: 8, verified: false }),
  );
  const res = await handle(
    request('GET', '/api/scores?game=cave&verified=true'),
  );
  const body = (await res.json()) as { scores: { verified: boolean }[] };
  expect(body.scores).toHaveLength(1);
  expect(body.scores[0].verified).toBe(true);
});

test('GET /api/scores rejects an oversized seed filter', async () => {
  // Same cap as the group filter: the seed reaches an unindexed query.
  const res = await handle(
    request('GET', `/api/scores?seed=${'s'.repeat(65)}`),
  );
  expect(res.status).toBe(400);
  const ok = await handle(request('GET', '/api/scores?seed=live'));
  expect(ok.status).toBe(200);
});

// ---------------------------------------------------------------------------
// Verify
// ---------------------------------------------------------------------------

async function submitScore(score: number): Promise<string> {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/scores',
      { game: 'cave', score },
      { 'x-client-id': CLIENT },
    ),
  );
  return ((await res.json()) as { _id: string })._id;
}

test('verify marks a confirmed score as verified', async () => {
  const id = await submitScore(100);
  const res = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      { confirmedScore: 100 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    verified: boolean;
    replayedScore: number;
  };
  expect(body.verified).toBe(true);
  expect(body.replayedScore).toBe(100);
  // The verifier is not the claimant, so the answer must not carry the
  // stored doc's client ids.
  expect(body).not.toHaveProperty('clientId');
  expect(body).not.toHaveProperty('verifiedBy');
});

test('verify rejects the claimant verifying their own score', async () => {
  const id = await submitScore(100);
  // submitScore posts as CLIENT, so verifying with CLIENT is self-verification.
  const res = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      { confirmedScore: 100 },
      { 'x-client-id': CLIENT },
    ),
  );
  expect(res.status).toBe(403);
  const stored = scores().docs.find((d) => d._id === id);
  expect(stored?.verified).toBe(false);
});

test('verify answers 404 for an unknown score', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/scores/nope/verify',
      { confirmedScore: 1 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(res.status).toBe(404);
});

test('verify answers 400 for a malformed score id', async () => {
  const res = await handle(
    jsonRequest(
      'POST',
      '/api/scores/%zz/verify',
      { confirmedScore: 1 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(res.status).toBe(400);
});

test('verify answers 409 when the score is already verified', async () => {
  const id = await submitScore(100);
  const first = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      { confirmedScore: 100 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(first.status).toBe(201);
  const second = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      {
        confirmedScore: 100,
      },
      {
        'x-client-id': VERIFIER,
      },
    ),
  );
  expect(second.status).toBe(409);
  // The error body must not carry the stored doc: it holds the claimant's
  // clientId, and an error must not hand it to any caller.
  const body = (await second.json()) as Record<string, unknown>;
  expect(body.error).toBe('score is already verified');
  expect(body).not.toHaveProperty('score');
  expect(body).not.toHaveProperty('clientId');
});

test('verify answers 422 when the replay misses the claim', async () => {
  const id = await submitScore(100);
  // tolerance is 5% of the claim: 90 falls short, 96 is within.
  const miss = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      { confirmedScore: 90 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(miss.status).toBe(422);
  const hit = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      { confirmedScore: 96 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(hit.status).toBe(201);
});

test('verify answers 409 when a higher verified best exists', async () => {
  scores().docs.push(scoreDoc({ score: 200, verified: true }));
  const id = await submitScore(100);
  const res = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      { confirmedScore: 100 },
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(res.status).toBe(409);
  expect(((await res.json()) as { best: number }).best).toBe(200);
});

test('verify needs a client id and a finite confirmedScore', async () => {
  const id = await submitScore(100);
  const noId = await handle(
    jsonRequest('POST', `/api/scores/${id}/verify`, { confirmedScore: 100 }),
  );
  expect(noId.status).toBe(400);
  const noScore = await handle(
    jsonRequest(
      'POST',
      `/api/scores/${id}/verify`,
      {},
      { 'x-client-id': VERIFIER },
    ),
  );
  expect(noScore.status).toBe(400);
});

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

test('POST /api/clients inserts then touches the client doc', async () => {
  const first = await handle(
    request('POST', '/api/clients', { headers: { 'x-client-id': CLIENT } }),
  );
  expect(first.status).toBe(201);
  const firstBody = (await first.json()) as {
    firstSeen: number;
    lastSeen: number;
  };
  expect(firstBody.firstSeen).toBe(firstBody.lastSeen);

  const second = await handle(
    request('POST', '/api/clients', { headers: { 'x-client-id': CLIENT } }),
  );
  const secondBody = (await second.json()) as {
    firstSeen: number;
    lastSeen: number;
  };
  expect(secondBody.firstSeen).toBe(firstBody.firstSeen);
  expect(secondBody.lastSeen).toBeGreaterThanOrEqual(firstBody.lastSeen);
});

test('GET /api/clients/me answers null then the doc once registered', async () => {
  const before = await handle(
    request('GET', '/api/clients/me', { headers: { 'x-client-id': CLIENT } }),
  );
  expect(before.status).toBe(200);
  expect(await before.json()).toBeNull();

  await handle(
    request('POST', '/api/clients', { headers: { 'x-client-id': CLIENT } }),
  );
  const after = await handle(
    request('GET', '/api/clients/me', { headers: { 'x-client-id': CLIENT } }),
  );
  const body = (await after.json()) as { _id: string };
  expect(body._id).toBe(CLIENT);
});

// ---------------------------------------------------------------------------
// Error mapping and body limits
// ---------------------------------------------------------------------------

test('mongo trouble answers 503 without leaking the driver message', async () => {
  holder.error = Object.assign(
    new Error('selection failed on db-internal:27017'),
    {
      name: 'MongoServerSelectionError',
    },
  );
  const res = await handle(request('GET', '/api/models'));
  // The driver message carries topology details; the client only ever sees
  // the generic string.
  expect(await res.json()).toEqual({ error: 'mongo unavailable' });
  expect(res.status).toBe(503);
});

test('an unconfigured mongo answers 503 with the not-ready message', async () => {
  holder.error = new MongoNotReadyError(
    'MONGO_URL is not configured on the server',
  );
  const res = await handle(request('GET', '/api/models'));
  expect(res.status).toBe(503);
});

test('an unexpected error answers 500 without leaking details', async () => {
  holder.error = new Error('secret internals');
  const res = await handle(request('GET', '/api/models'));
  expect(res.status).toBe(500);
  expect(await res.json()).toEqual({ error: 'internal server error' });
});

test('oversized bodies answer 413', async () => {
  const res = await handle(
    jsonRequest('POST', '/api/models', 'x'.repeat(8 * 1024 * 1024 + 1)),
  );
  expect(res.status).toBe(413);
});

// A stream body carries no content-length (chunked), so the old
// read-then-check path would buffer the whole body before noticing. The
// cap must fire while reading: an endless body must still answer 413
// after roughly the cap, not hang or grow.
test('an endless chunked body answers 413 without being buffered', async () => {
  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(1024 * 1024).fill(120));
    },
  });
  const req = request('POST', '/api/models', { body: endless });
  expect(req.headers.get('content-length')).toBeNull();
  const res = await handle(req);
  expect(res.status).toBe(413);
  // 8 MiB cap + the one chunk that broke it; an unbounded body never ends.
  expect(pulled).toBeLessThanOrEqual(9);
});

test('a stream body without content-length is read and parsed', async () => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{}'));
      controller.close();
    },
  });
  const res = await handle(request('POST', '/api/clients', { body: stream }));
  // Parsed to an empty object, so the route's own validation answers.
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toContain(
    'client id',
  );
});

test('a malformed JSON body answers 400', async () => {
  const res = await handle(
    request('POST', '/api/models', {
      headers: { 'content-type': 'application/json' },
      body: 'not json',
    }),
  );
  expect(res.status).toBe(400);
  expect(((await res.json()) as { error: string }).error).toBe(
    'invalid json body',
  );
});

// ---------------------------------------------------------------------------
// Write rate limiting
// ---------------------------------------------------------------------------

test('writes are rate-limited per client id, reads are not', async () => {
  // The limit's worth of score uploads from one client goes through.
  for (let i = 0; i < WRITE_LIMIT.maxRequests; i++) {
    const res = await handle(
      jsonRequest('POST', '/api/scores', {
        game: 'cave',
        score: i,
        clientId: CLIENT,
      }),
    );
    expect(res.status).toBe(201);
  }

  // The next write from the same client is blocked, with a retry hint.
  const blocked = await handle(
    jsonRequest('POST', '/api/scores', {
      game: 'cave',
      score: 999,
      clientId: CLIENT,
    }),
  );
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get('retry-after'))).toBeGreaterThan(0);
  expect(((await blocked.json()) as { error: string }).error).toContain(
    'slow down',
  );

  // DELETE shares the same window for the same client.
  const blockedDelete = await handle(
    request('DELETE', '/api/models?game=cave&group=cave_5', {
      headers: { 'x-client-id': CLIENT },
    }),
  );
  expect(blockedDelete.status).toBe(429);

  // Reads keep working while the window is closed.
  const read = await handle(request('GET', '/api/scores'));
  expect(read.status).toBe(200);

  // Another client has its own window.
  const other = await handle(
    request('POST', '/api/scores', {
      headers: { 'content-type': 'application/json', 'x-client-id': VERIFIER },
      body: JSON.stringify({ game: 'cave', score: 1 }),
    }),
  );
  expect(other.status).toBe(201);
});
