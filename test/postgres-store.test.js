import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";

import {
  PostgresTokenLeaseStore,
  TokenLeaseError,
} from "../src/index.js";

const bucketState = () => ({
  schemaVersion: 1,
  bucket: "bucket",
  limit: 10,
  usedTokens: 0,
  reservedTokens: 0,
  revision: 1,
  createdAt: 0,
  updatedAt: 0,
  leases: {},
  requests: {},
});

const rowFor = (state, revision = 1) => ({
  revision: String(revision),
  state,
});

const isBucketRead = (sql) =>
  sql.includes("FROM token_lease_buckets");

const createPool = (handler, options = {}) => {
  const calls = [];
  const releaseArguments = [];
  const client = new EventEmitter();
  client.query = async (sql, values) => {
    calls.push({ sql, values });
    return handler(sql, values, calls.length, client);
  };
  client.release = (error) => {
    releaseArguments.push(error);
    if (options.releaseError !== undefined) {
      throw options.releaseError;
    }
  };
  return {
    pool: { async connect() { return client; } },
    calls,
    client,
    releaseArguments,
    releases: () => releaseArguments.length,
  };
};

test("mutate locks, reads, writes, and commits one bucket transaction", async () => {
  const fake = createPool(async (sql) => {
    if (isBucketRead(sql)) return { rows: [] };
    return { rows: [] };
  });
  const store = new PostgresTokenLeaseStore(fake.pool);
  const result = await store.mutate("bucket", (current) => {
    assert.equal(current, null);
    return {
      state: bucketState(),
      changed: true,
      result: { ok: true },
    };
  });

  assert.deepEqual(result, { ok: true });
  assert.equal(fake.releases(), 1);
  assert.match(fake.calls[0]?.sql ?? "", /^BEGIN$/u);
  assert.match(fake.calls[1]?.sql ?? "", /pg_advisory_xact_lock/u);
  assert.equal(fake.calls[1]?.values?.length, 2);
  assert.ok(fake.calls[1]?.values?.every(Number.isInteger));
  assert.match(fake.calls[2]?.sql ?? "", /FOR UPDATE/u);
  assert.match(fake.calls[3]?.sql ?? "", /INSERT INTO token_lease_buckets/u);
  assert.match(fake.calls[3]?.sql ?? "", /clock_timestamp\(\)/u);
  assert.match(fake.calls[3]?.sql ?? "", /GREATEST/u);
  assert.deepEqual(fake.calls[3]?.values, [
    "bucket",
    1,
    JSON.stringify(bucketState()),
  ]);
  assert.match(fake.calls[4]?.sql ?? "", /^COMMIT$/u);
  assert.deepEqual(fake.releaseArguments, [undefined]);
  assert.equal(fake.client.listenerCount("error"), 0);
});

test("unchanged mutations commit without writing", async () => {
  const persisted = bucketState();
  const fake = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [rowFor(persisted)] : [],
  }));
  const store = new PostgresTokenLeaseStore(fake.pool);
  const result = await store.mutate("bucket", (current) => {
    assert.deepEqual(current, persisted);
    current.limit = 999;
    return { state: current, changed: false, result: "unchanged" };
  });
  assert.equal(result, "unchanged");
  assert.equal(
    fake.calls.some(({ sql }) => sql.includes("INSERT INTO")),
    false
  );
  assert.equal(persisted.limit, 10);
});

test("read accepts PostgreSQL JSON objects and JSON strings", async () => {
  for (const [raw, revision] of [
    [bucketState(), "1"],
    [JSON.stringify(bucketState()), 1],
    [JSON.stringify(bucketState()), 1n],
  ]) {
    const original = structuredClone(raw);
    const fake = createPool(async () => ({
      rows: [{ revision, state: raw }],
    }));
    const store = new PostgresTokenLeaseStore(fake.pool);
    const value = await store.read("bucket");
    assert.deepEqual(value, bucketState());
    value.limit = 500;
    assert.deepEqual(raw, original);
    assert.equal(fake.releases(), 1);
  }

  const empty = createPool(async () => ({ rows: [] }));
  assert.equal(
    await new PostgresTokenLeaseStore(empty.pool).read("missing"),
    null
  );

  const escapedState = {
    ...bucketState(),
    note: 'quoted "value"',
  };
  const escaped = createPool(async () => ({
    rows: [rowFor(JSON.stringify(escapedState))],
  }));
  assert.deepEqual(
    await new PostgresTokenLeaseStore(escaped.pool).read("bucket"),
    escapedState
  );
});

test("invalid PostgreSQL state fails with a stable error", async () => {
  for (const raw of [
    "{",
    '{"schemaVersion":-}',
    null,
    [],
    7,
    "null",
    "[]",
    "7",
    '"text"',
    JSON.stringify({ ...bucketState(), bucket: "other" }),
    JSON.stringify({ ...bucketState(), limit: 9_007_199_254_740_991 })
      .replace("9007199254740991", "9007199254740991.1"),
    JSON.stringify({ ...bucketState(), limit: Number.MAX_SAFE_INTEGER })
      .replace("9007199254740991", "9007199254740992"),
  ]) {
    const fake = createPool(async () => ({
      rows: [rowFor(raw)],
    }));
    await assert.rejects(
      new PostgresTokenLeaseStore(fake.pool).read("bucket"),
      (error) =>
        error instanceof TokenLeaseError && error.code === "state_corrupt"
    );
    assert.equal(fake.releases(), 1);
  }
});

test("SQL and JSON revisions must match and remain safe", async () => {
  for (const revision of [
    "0",
    "01",
    "9007199254740992",
    1.5,
    -0,
    null,
    2,
  ]) {
    const fake = createPool(async () => ({
      rows: [{ revision, state: bucketState() }],
    }));
    await assert.rejects(
      new PostgresTokenLeaseStore(fake.pool).read("bucket"),
      (error) =>
        error instanceof TokenLeaseError && error.code === "state_corrupt"
    );
  }
});

test("missing PostgreSQL row fields fail closed", async () => {
  for (const row of [undefined, null, {}, { revision: "1" }]) {
    const fake = createPool(async () => ({ rows: [row] }));
    await assert.rejects(
      new PostgresTokenLeaseStore(fake.pool).read("bucket"),
      (error) =>
        error instanceof TokenLeaseError && error.code === "state_corrupt"
    );
  }
});

test("a corrupt text row cannot be treated as a missing bucket and overwritten", async () => {
  const fake = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [rowFor("null")] : [],
  }));
  let called = false;
  await assert.rejects(
    new PostgresTokenLeaseStore(fake.pool).mutate("bucket", () => {
      called = true;
      return {
        state: bucketState(),
        changed: true,
        result: "unexpected",
      };
    }),
    (error) =>
      error instanceof TokenLeaseError && error.code === "state_corrupt"
  );
  assert.equal(called, false);
  assert.equal(
    fake.calls.some(({ sql }) => sql.includes("INSERT INTO")),
    false
  );
  assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
});

test("failed mutations roll back and always release the client", async () => {
  const fake = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [] : [],
  }));
  const store = new PostgresTokenLeaseStore(fake.pool);
  await assert.rejects(
    store.mutate("bucket", () => {
      throw new Error("operation failed");
    }),
    /operation failed/u
  );
  assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
  assert.equal(fake.releases(), 1);
  assert.deepEqual(fake.releaseArguments, [undefined]);
});

test("a BEGIN failure discards the client and preserves the database error", async () => {
  const beginFailure = new Error("begin failed");
  const fake = createPool(async (sql) => {
    if (sql === "BEGIN") throw beginFailure;
    return { rows: [] };
  });
  await assert.rejects(
    new PostgresTokenLeaseStore(fake.pool).mutate("bucket", () => ({
      state: bucketState(),
      changed: true,
      result: "unreachable",
    })),
    /begin failed/u
  );
  assert.equal(fake.releaseArguments[0], beginFailure);
});

test("the original failure survives a rollback failure", async () => {
  const rollbackFailure = new Error("rollback failed");
  const fake = createPool(async (sql) => {
    if (sql === "ROLLBACK") throw rollbackFailure;
    return { rows: [] };
  });
  const store = new PostgresTokenLeaseStore(fake.pool);
  await assert.rejects(
    store.mutate("bucket", () => {
      throw new Error("original failure");
    }),
    /original failure/u
  );
  assert.equal(fake.releases(), 1);
  assert.equal(fake.releaseArguments[0], rollbackFailure);

  const nonErrorRollback = createPool(async (sql) => {
    if (sql === "ROLLBACK") throw "rollback string";
    return { rows: [] };
  });
  await assert.rejects(
    new PostgresTokenLeaseStore(nonErrorRollback.pool).mutate(
      "bucket",
      () => {
        throw new Error("original string failure");
      }
    ),
    /original string failure/u
  );
  assert.match(
    nonErrorRollback.releaseArguments[0]?.message ?? "",
    /rollback string/u
  );
});

test("checked-out client errors are observed and force client discard", async () => {
  const connectionFailure = new Error("connection lost");
  const fake = createPool(async (sql, _values, _call, client) => {
    if (isBucketRead(sql)) {
      client.emit("error", connectionFailure);
      throw connectionFailure;
    }
    return { rows: [] };
  });
  await assert.rejects(
    new PostgresTokenLeaseStore(fake.pool).mutate("bucket", () => ({
      state: bucketState(),
      changed: true,
      result: "unreachable",
    })),
    /connection lost/u
  );
  assert.equal(fake.releaseArguments[0], connectionFailure);
  assert.equal(fake.client.listenerCount("error"), 0);
});

test("query rejections discard clients without requiring an error event", async () => {
  const queryFailure = new Error("query failed");
  const fake = createPool(async () => {
    throw queryFailure;
  });
  await assert.rejects(
    new PostgresTokenLeaseStore(fake.pool).read("bucket"),
    /query failed/u
  );
  assert.equal(fake.releaseArguments[0], queryFailure);
});

test("release failures never replace the operation outcome", async () => {
  const releaseFailure = new Error("release failed");
  const failed = createPool(
    async () => ({ rows: [] }),
    { releaseError: releaseFailure }
  );
  await assert.rejects(
    new PostgresTokenLeaseStore(failed.pool).mutate("bucket", () => {
      throw new Error("operation failed");
    }),
    /operation failed/u
  );

  const succeeded = createPool(
    async (sql) => ({ rows: isBucketRead(sql) ? [] : [] }),
    { releaseError: releaseFailure }
  );
  assert.equal(
    await new PostgresTokenLeaseStore(succeeded.pool).mutate(
      "bucket",
      () => ({
        state: bucketState(),
        changed: true,
        result: "committed",
      })
    ),
    "committed"
  );
});

test("optional EventEmitter hooks cannot replace a successful outcome", async () => {
  let plainReleases = 0;
  const plainClient = {
    async query(sql) {
      return { rows: isBucketRead(sql) ? [] : [] };
    },
    release() {
      plainReleases += 1;
    },
  };
  const plainPool = { async connect() { return plainClient; } };
  assert.equal(
    await new PostgresTokenLeaseStore(plainPool).mutate("bucket", () => ({
      state: bucketState(),
      changed: true,
      result: "plain",
    })),
    "plain"
  );
  assert.equal(plainReleases, 1);

  const partialClient = {
    ...plainClient,
    on() {},
  };
  const partialPool = { async connect() { return partialClient; } };
  assert.equal(
    await new PostgresTokenLeaseStore(partialPool).mutate("bucket", () => ({
      state: bucketState(),
      changed: true,
      result: "partial",
    })),
    "partial"
  );

  const attachFailure = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [] : [],
  }));
  attachFailure.client.on = () => {
    throw new Error("listener attach failed");
  };
  assert.equal(
    await new PostgresTokenLeaseStore(attachFailure.pool).mutate(
      "bucket",
      () => ({
        state: bucketState(),
        changed: true,
        result: "attached",
      })
    ),
    "attached"
  );

  const detachFailure = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [] : [],
  }));
  detachFailure.client.removeListener = () => {
    throw new Error("listener detach failed");
  };
  assert.equal(
    await new PostgresTokenLeaseStore(detachFailure.pool).mutate(
      "bucket",
      () => ({
        state: bucketState(),
        changed: true,
        result: "detached",
      })
    ),
    "detached"
  );
});

test("mutation results are not constrained to structured-cloneable values", async () => {
  const fake = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [] : [],
  }));
  const result = () => "result";
  assert.equal(
    await new PostgresTokenLeaseStore(fake.pool).mutate("bucket", () => ({
      state: bucketState(),
      changed: true,
      result,
    })),
    result
  );
  assert.match(fake.calls.at(-2)?.sql ?? "", /INSERT INTO/u);
  assert.match(fake.calls.at(-1)?.sql ?? "", /^COMMIT$/u);
});

test("rejected mutation results roll back before PostgreSQL write", async () => {
  const fake = createPool(async (sql) => ({
    rows: isBucketRead(sql) ? [] : [],
  }));
  await assert.rejects(
    new PostgresTokenLeaseStore(fake.pool).mutate("bucket", () => ({
      state: bucketState(),
      changed: true,
      result: Promise.reject(new Error("result failed")),
    })),
    /result failed/u
  );
  assert.equal(
    fake.calls.some(({ sql }) => sql.includes("INSERT INTO")),
    false
  );
  assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
});

test("changed mutations must advance the PostgreSQL revision exactly once", async () => {
  for (const [persisted, revision] of [
    [null, 2],
    [bucketState(), 1],
    [bucketState(), 3],
  ]) {
    const fake = createPool(async (sql) => ({
      rows:
        isBucketRead(sql) && persisted !== null
          ? [rowFor(persisted)]
          : [],
    }));
    await assert.rejects(
      new PostgresTokenLeaseStore(fake.pool).mutate(
        "bucket",
        (current) => ({
          state: {
            ...(current ?? bucketState()),
            revision,
          },
          changed: true,
          result: "invalid revision",
        })
      ),
      (error) =>
        error instanceof TokenLeaseError &&
        error.code === "store_contract_violation"
    );
    assert.equal(
      fake.calls.some(({ sql }) => sql.includes("INSERT INTO")),
      false
    );
    assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
  }
});

test("invalid, unsafe, or uncloneable state rolls back before PostgreSQL write", async () => {
  for (const invalid of [
    { ...bucketState(), reservedTokens: 1 },
    { ...bucketState(), extensionMetric: 1.5 },
    { ...bucketState(), extra: () => "not cloneable" },
  ]) {
    const fake = createPool(async (sql) => ({
      rows: isBucketRead(sql) ? [] : [],
    }));
    await assert.rejects(
      new PostgresTokenLeaseStore(fake.pool).mutate("bucket", () => ({
        state: invalid,
        changed: true,
        result: "unreachable",
      }))
    );
    assert.equal(
      fake.calls.some(({ sql }) => sql.includes("INSERT INTO")),
      false
    );
    assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
  }
});

test("invalid mutation results are rejected inside the transaction", async () => {
  for (const mutation of [
    null,
    {},
    { changed: "yes", state: null, result: null },
    { changed: true, state: null, result: null },
    { changed: false, state: undefined, result: null },
    { changed: false, state: [], result: null },
  ]) {
    const fake = createPool(async () => ({ rows: [] }));
    const store = new PostgresTokenLeaseStore(fake.pool);
    await assert.rejects(
      store.mutate("bucket", () => mutation),
      (error) =>
        error instanceof TokenLeaseError &&
        error.code === "store_contract_violation"
    );
    assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
  }
});

test("constructor requires a structurally compatible pool", () => {
  for (const pool of [undefined, null, {}, { connect: "no" }]) {
    assert.throws(() => new PostgresTokenLeaseStore(pool), {
      name: "TokenLeaseError",
      code: "invalid_input",
    });
  }
});
