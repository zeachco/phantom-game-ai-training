/**
 * Minimal in-memory stand-in for the Mongo API the HTTP handlers use, so
 * tests/http.test.ts can exercise every route without a database. It covers
 * exactly what the routes touch — equality filters, sort/limit/project/
 * toArray, the best-model-per-variant aggregation, insert, findOneAndUpdate
 * ($set/$setOnInsert/upsert) and deleteMany. It is not a Mongo clone.
 */

type Doc = Record<string, unknown>;

function getPath(doc: Doc, path: string): unknown {
  return path.split('.').reduce<unknown>((acc, key) => {
    if (acc && typeof acc === 'object') return (acc as Doc)[key];
    return undefined;
  }, doc);
}

function matches(doc: Doc, filter: Doc): boolean {
  return Object.entries(filter).every(
    ([key, value]) => getPath(doc, key) === value,
  );
}

/** Numeric sort; a missing value ranks last (as -Infinity) in both directions. */
function sortDocs(docs: Doc[], sort: Doc): Doc[] {
  const entries = Object.entries(sort);
  if (!entries.length) return docs;
  return [...docs].sort((a, b) => {
    for (const [key, dir] of entries) {
      const av = getPath(a, key);
      const bv = getPath(b, key);
      const an = typeof av === 'number' ? av : Number.NEGATIVE_INFINITY;
      const bn = typeof bv === 'number' ? bv : Number.NEGATIVE_INFINITY;
      if (an !== bn) return (an < bn ? -1 : 1) * (dir as number);
    }
    return 0;
  });
}

class FakeFindCursor<T extends Doc> {
  #sort: Doc = {};
  #limit = Number.POSITIVE_INFINITY;

  constructor(
    private readonly docs: T[],
    private readonly filter: Doc,
  ) {}

  sort(sort: Doc): this {
    this.#sort = sort;
    return this;
  }

  limit(limit: number): this {
    this.#limit = limit;
    return this;
  }

  /** Projection is ignored: tests read whole docs, and the handlers only
   *  read projected fields that are present on the full doc anyway. */
  project(_projection: Doc): this {
    return this;
  }

  async toArray(): Promise<T[]> {
    const filtered = this.docs.filter((doc) => matches(doc, this.filter));
    return sortDocs(filtered as Doc[], this.#sort).slice(0, this.#limit) as T[];
  }
}

class FakeCollection<T extends Doc> {
  readonly docs: T[] = [];

  find(filter: Doc = {}): FakeFindCursor<T> {
    return new FakeFindCursor<T>(this.docs, filter);
  }

  /** Supports the stage shapes of bestModelPerVariantPipeline: $match,
   *  $sort, $group (with '$field' _id refs and $first: '$$ROOT'), $limit.
   *  Anything else throws, so a new pipeline shape cannot pass silently. */
  // Not async: the driver returns a cursor synchronously, and the handlers
  // chain .toArray() onto the result.
  aggregate(pipeline: Doc[]): { toArray(): Promise<Doc[]> } {
    let docs: Doc[] = [...this.docs];
    for (const stage of pipeline) {
      if ('$match' in stage) {
        docs = docs.filter((doc) => matches(doc, stage.$match as Doc));
      } else if ('$sort' in stage) {
        docs = sortDocs(docs, stage.$sort as Doc);
      } else if ('$group' in stage) {
        const spec = stage.$group as {
          _id: Record<string, unknown>;
          doc: { $first: string };
        };
        const groups = new Map<string, Doc[]>();
        for (const doc of docs) {
          const keyParts = Object.entries(spec._id).map(([name, ref]) => [
            name,
            typeof ref === 'string' && ref.startsWith('$')
              ? getPath(doc, ref.slice(1))
              : ref,
          ]);
          const key = JSON.stringify(Object.fromEntries(keyParts));
          const bucket = groups.get(key);
          if (bucket) bucket.push(doc);
          else groups.set(key, [doc]);
        }
        // docs arrive sorted, so the first doc of each bucket is the $first.
        docs = [...groups.values()].map((bucket) => ({ doc: bucket[0] }));
      } else if ('$limit' in stage) {
        docs = docs.slice(0, stage.$limit as number);
      } else {
        throw new Error(
          `fakeDb: unsupported aggregate stage: ${JSON.stringify(stage)}`,
        );
      }
    }
    return { toArray: async () => docs };
  }

  async insertMany(
    inserts: Doc[],
  ): Promise<{ insertedIds: Record<number, unknown> }> {
    this.docs.push(...(inserts as T[]));
    const insertedIds: Record<number, unknown> = {};
    inserts.forEach((doc, i) => {
      insertedIds[i] = doc._id;
    });
    return { insertedIds };
  }

  async insertOne(insert: T): Promise<{ insertedId: unknown }> {
    this.docs.push(insert);
    return { insertedId: insert._id };
  }

  async findOne(filter: Doc): Promise<T | null> {
    return this.docs.find((doc) => matches(doc, filter)) ?? null;
  }

  async findOneAndUpdate(
    filter: Doc,
    update: Doc,
    options: { upsert?: boolean; returnDocument?: 'before' | 'after' } = {},
  ): Promise<T | null> {
    let doc = this.docs.find((candidate) => matches(candidate, filter));
    let inserted = false;
    if (!doc && options.upsert) {
      doc = { _id: filter._id } as unknown as T;
      this.docs.push(doc);
      inserted = true;
    }
    if (!doc) return null;
    // The generic T is only indexed for reading; updates go through Doc.
    const target = doc as Doc;
    const before = { ...target };
    const set = (update.$set ?? {}) as Doc;
    for (const [key, value] of Object.entries(set)) {
      if (value !== undefined) target[key] = value;
    }
    if (inserted) Object.assign(doc, (update.$setOnInsert ?? {}) as Doc);
    return options.returnDocument === 'before' ? (before as T) : doc;
  }

  async deleteMany(filter: Doc): Promise<{ deletedCount: number }> {
    const kept = this.docs.filter((doc) => !matches(doc, filter));
    const deletedCount = this.docs.length - kept.length;
    this.docs.length = 0;
    this.docs.push(...kept);
    return { deletedCount };
  }
}

export class FakeDb {
  #collections = new Map<string, FakeCollection<Doc>>();

  collection<T extends Doc>(name: string): FakeCollection<T> {
    let collection = this.#collections.get(name);
    if (!collection) {
      collection = new FakeCollection<Doc>();
      this.#collections.set(name, collection);
    }
    return collection as FakeCollection<T>;
  }
}
