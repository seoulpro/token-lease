import assert from "node:assert/strict";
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

const createPool = (handler) => {
  const calls = [];
  let releases = 0;
  const client = {
    async query(sql, values) {
      calls.push({ sql, values });
      return handler(sql, values, calls.length);
    },
    release() {
      releases += 1;
    },
  };
  return {
    pool: { async connect() { return client; } },
    calls,
    releases: () => releases,
  };
};

test("mutate locks, reads, writes, and commits one bucket transaction", async () => {
  const fake = createPool(async (sql) => {
    if (sql.includes("SELECT state")) return { rows: [] };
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
  assert.deepEqual(fake.calls[3]?.values, [
    "bucket",
    JSON.stringify(bucketState()),
  ]);
  assert.match(fake.calls[4]?.sql ?? "", /^COMMIT$/u);
});

test("unchanged mutations commit without writing", async () => {
  const persisted = bucketState();
  const fake = createPool(async (sql) => ({
    rows: sql.includes("SELECT state") ? [{ state: persisted }] : [],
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
  for (const raw of [bucketState(), JSON.stringify(bucketState())]) {
    const original = structuredClone(raw);
    const fake = createPool(async () => ({ rows: [{ state: raw }] }));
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
});

test("invalid PostgreSQL state fails with a stable error", async () => {
  for (const raw of ["{", null, [], 7]) {
    const fake = createPool(async () => ({ rows: [{ state: raw }] }));
    await assert.rejects(
      new PostgresTokenLeaseStore(fake.pool).read("bucket"),
      (error) =>
        error instanceof TokenLeaseError && error.code === "state_corrupt"
    );
    assert.equal(fake.releases(), 1);
  }
});

test("failed mutations roll back and always release the client", async () => {
  const fake = createPool(async () => ({ rows: [] }));
  const store = new PostgresTokenLeaseStore(fake.pool);
  await assert.rejects(
    store.mutate("bucket", () => {
      throw new Error("operation failed");
    }),
    /operation failed/u
  );
  assert.match(fake.calls.at(-1)?.sql ?? "", /^ROLLBACK$/u);
  assert.equal(fake.releases(), 1);
});

test("the original failure survives a rollback failure", async () => {
  const fake = createPool(async (sql) => {
    if (sql === "ROLLBACK") throw new Error("rollback failed");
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
});

test("invalid mutation results are rejected inside the transaction", async () => {
  for (const mutation of [
    null,
    {},
    { changed: "yes", state: null, result: null },
    { changed: true, state: null, result: null },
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
