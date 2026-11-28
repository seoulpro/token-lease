import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import {
  InMemoryTokenLeaseStore,
  TokenLeaseError,
  TokenLeaseLedger,
} from "../src/index.js";

const createLedgerHarness = (options = {}) => {
  let now = options.now ?? 1_000;
  let sequence = 0;
  const ledger = new TokenLeaseLedger({
    clock: () => now,
    idFactory: () => `lease-${++sequence}`,
    ...options.ledgerOptions,
  });

  return {
    ledger,
    setNow: (value) => {
      now = value;
    },
  };
};

const expectErrorCode = async (operation, code, details) => {
  await assert.rejects(operation, (error) => {
    assert.ok(error instanceof TokenLeaseError);
    assert.equal(error.code, code);
    if (details !== undefined) {
      assert.deepEqual(error.details, details);
    }
    return true;
  });
};

test("reserve, commit, and inspect preserve exact usage", async () => {
  const { ledger } = createLedgerHarness();

  const opened = await ledger.openBucket({ bucket: "team/day", limit: 100 });
  assert.deepEqual(opened, {
    bucket: "team/day",
    limit: 100,
    usedTokens: 0,
    reservedTokens: 0,
    availableTokens: 100,
    revision: 1,
    createdAt: 1_000,
    updatedAt: 1_000,
    leases: [],
  });

  const reserved = await ledger.reserve({
    bucket: "team/day",
    requestKey: "request-1",
    fingerprint: '{"model":"small","inputHash":"abc"}',
    tokens: 40,
  });
  assert.equal(reserved.lease.id, "lease-1");
  assert.equal(reserved.lease.state, "reserved");
  assert.equal(reserved.lease.expiresAt, 61_000);
  assert.equal(reserved.bucket.reservedTokens, 40);
  assert.equal(reserved.bucket.availableTokens, 60);

  const committed = await ledger.commit({
    bucket: "team/day",
    leaseId: reserved.lease.id,
    actualTokens: 31,
  });
  assert.equal(committed.lease.state, "committed");
  assert.equal(committed.lease.actualTokens, 31);
  assert.equal(committed.bucket.usedTokens, 31);
  assert.equal(committed.bucket.reservedTokens, 0);
  assert.equal(committed.bucket.availableTokens, 69);

  const inspected = await ledger.inspect({ bucket: "team/day" });
  assert.deepEqual(inspected, committed.bucket);
});

test("request retries and settlement retries are idempotent", async () => {
  let issuedIds = 0;
  const ledger = new TokenLeaseLedger({
    clock: () => 5_000,
    idFactory: () => `id-${++issuedIds}`,
  });
  await ledger.openBucket({ bucket: "shared", limit: 50 });

  const input = {
    bucket: "shared",
    requestKey: "job-7",
    fingerprint: "payload-a",
    tokens: 20,
    ttlMs: 500,
  };
  const first = await ledger.reserve(input);
  const retry = await ledger.reserve(input);
  assert.deepEqual(retry, first);
  assert.equal(issuedIds, 1);

  const settled = await ledger.commit({
    bucket: "shared",
    leaseId: first.lease.id,
    actualTokens: 18,
  });
  const settleRetry = await ledger.commit({
    bucket: "shared",
    leaseId: first.lease.id,
    actualTokens: 18,
  });
  assert.deepEqual(settleRetry, settled);

  await expectErrorCode(
    ledger.commit({
      bucket: "shared",
      leaseId: first.lease.id,
      actualTokens: 19,
    }),
    "commit_conflict",
    { actualTokens: 18 }
  );
});

test("concurrent request retries converge on one lease", async () => {
  let issuedIds = 0;
  const ledger = new TokenLeaseLedger({
    clock: () => 5_000,
    idFactory: () => `id-${++issuedIds}`,
  });
  await ledger.openBucket({ bucket: "retry-race", limit: 100 });

  const input = {
    bucket: "retry-race",
    requestKey: "same-request",
    fingerprint: "same-payload",
    tokens: 40,
  };
  const results = await Promise.all(
    Array.from({ length: 50 }, () => ledger.reserve(input))
  );
  assert.equal(issuedIds, 1);
  assert.equal(new Set(results.map(({ lease }) => lease.id)).size, 1);
  assert.equal(results.at(-1)?.bucket.reservedTokens, 40);
});

test("request keys are bound to every reservation input", async () => {
  const { ledger } = createLedgerHarness();
  await ledger.openBucket({ bucket: "bound", limit: 100 });
  await ledger.reserve({
    bucket: "bound",
    requestKey: "same-key",
    fingerprint: "same-payload",
    tokens: 10,
    ttlMs: 100,
  });

  for (const changed of [
    { fingerprint: "different-payload", tokens: 10, ttlMs: 100 },
    { fingerprint: "same-payload", tokens: 11, ttlMs: 100 },
    { fingerprint: "same-payload", tokens: 10, ttlMs: 101 },
  ]) {
    await expectErrorCode(
      ledger.reserve({
        bucket: "bound",
        requestKey: "same-key",
        ...changed,
      }),
      "idempotency_conflict"
    );
  }
});

test("release is idempotent and committed leases cannot be released", async () => {
  const { ledger } = createLedgerHarness();
  await ledger.openBucket({ bucket: "releases", limit: 40 });
  const first = await ledger.reserve({
    bucket: "releases",
    requestKey: "first",
    fingerprint: "one",
    tokens: 20,
  });

  const released = await ledger.release({
    bucket: "releases",
    leaseId: first.lease.id,
  });
  assert.equal(released.lease.state, "released");
  assert.equal(released.bucket.availableTokens, 40);
  assert.deepEqual(
    await ledger.release({ bucket: "releases", leaseId: first.lease.id }),
    released
  );
  await expectErrorCode(
    ledger.commit({
      bucket: "releases",
      leaseId: first.lease.id,
      actualTokens: 1,
    }),
    "lease_released"
  );

  const second = await ledger.reserve({
    bucket: "releases",
    requestKey: "second",
    fingerprint: "two",
    tokens: 10,
  });
  await ledger.commit({
    bucket: "releases",
    leaseId: second.lease.id,
    actualTokens: 8,
  });
  await expectErrorCode(
    ledger.release({ bucket: "releases", leaseId: second.lease.id }),
    "lease_committed"
  );
});

test("leases expire at the exact deadline and cannot be revived", async () => {
  const { ledger, setNow } = createLedgerHarness();
  await ledger.openBucket({ bucket: "expiry", limit: 25 });
  const reserved = await ledger.reserve({
    bucket: "expiry",
    requestKey: "expiring",
    fingerprint: "payload",
    tokens: 20,
    ttlMs: 50,
  });

  setNow(1_049);
  assert.equal(
    (await ledger.inspect({ bucket: "expiry" })).leases[0]?.state,
    "reserved"
  );

  setNow(1_050);
  const reaped = await ledger.reapExpired({ bucket: "expiry" });
  assert.deepEqual(reaped.expiredLeaseIds, [reserved.lease.id]);
  assert.equal(reaped.bucket.availableTokens, 25);
  assert.equal(reaped.bucket.leases[0]?.settledAt, 1_050);

  assert.deepEqual(
    await ledger.reapExpired({ bucket: "expiry" }),
    { expiredLeaseIds: [], bucket: reaped.bucket }
  );
  const released = await ledger.release({
    bucket: "expiry",
    leaseId: reserved.lease.id,
  });
  assert.equal(released.lease.state, "expired");
  await expectErrorCode(
    ledger.commit({
      bucket: "expiry",
      leaseId: reserved.lease.id,
      actualTokens: 10,
    }),
    "lease_expired"
  );

  const retry = await ledger.reserve({
    bucket: "expiry",
    requestKey: "expiring",
    fingerprint: "payload",
    tokens: 20,
    ttlMs: 50,
  });
  assert.equal(retry.lease.state, "expired");
  assert.equal(retry.lease.id, reserved.lease.id);
});

test("actual usage may exceed a reservation only when capacity remains", async () => {
  const { ledger } = createLedgerHarness();
  await ledger.openBucket({ bucket: "overage", limit: 100 });
  const first = await ledger.reserve({
    bucket: "overage",
    requestKey: "a",
    fingerprint: "a",
    tokens: 30,
  });
  const second = await ledger.reserve({
    bucket: "overage",
    requestKey: "b",
    fingerprint: "b",
    tokens: 50,
  });

  const overage = await ledger.commit({
    bucket: "overage",
    leaseId: first.lease.id,
    actualTokens: 50,
  });
  assert.equal(overage.bucket.usedTokens, 50);
  assert.equal(overage.bucket.reservedTokens, 50);
  assert.equal(overage.bucket.availableTokens, 0);

  await expectErrorCode(
    ledger.commit({
      bucket: "overage",
      leaseId: second.lease.id,
      actualTokens: 51,
    }),
    "commit_exceeds_budget",
    { actualTokens: 51, maximumCommit: 50, reservedTokens: 50 }
  );
  const unchanged = await ledger.inspect({ bucket: "overage" });
  assert.equal(unchanged.usedTokens, 50);
  assert.equal(unchanged.reservedTokens, 50);
  assert.equal(unchanged.leases[1]?.state, "reserved");
});

test("concurrent reservations cannot over-allocate a bucket", async () => {
  const { ledger } = createLedgerHarness();
  await ledger.openBucket({ bucket: "concurrent", limit: 100 });

  const attempts = await Promise.allSettled([
    ledger.reserve({
      bucket: "concurrent",
      requestKey: "left",
      fingerprint: "left",
      tokens: 60,
    }),
    ledger.reserve({
      bucket: "concurrent",
      requestKey: "right",
      fingerprint: "right",
      tokens: 60,
    }),
  ]);
  assert.equal(attempts.filter(({ status }) => status === "fulfilled").length, 1);
  const rejection = attempts.find(({ status }) => status === "rejected");
  assert.equal(rejection?.status, "rejected");
  assert.ok(rejection.reason instanceof TokenLeaseError);
  assert.equal(rejection.reason.code, "budget_exceeded");

  const snapshot = await ledger.inspect({ bucket: "concurrent" });
  assert.equal(snapshot.reservedTokens, 60);
  assert.equal(snapshot.availableTokens, 40);
  assert.equal(snapshot.leases.length, 1);
});

test("concurrent commit and release serialize to one terminal state", async () => {
  const { ledger } = createLedgerHarness();
  await ledger.openBucket({ bucket: "settlement-race", limit: 20 });
  const reserved = await ledger.reserve({
    bucket: "settlement-race",
    requestKey: "request",
    fingerprint: "payload",
    tokens: 10,
  });

  const attempts = await Promise.allSettled([
    ledger.commit({
      bucket: "settlement-race",
      leaseId: reserved.lease.id,
      actualTokens: 7,
    }),
    ledger.release({
      bucket: "settlement-race",
      leaseId: reserved.lease.id,
    }),
  ]);
  assert.equal(
    attempts.filter(({ status }) => status === "fulfilled").length,
    1
  );
  assert.equal(
    attempts.filter(({ status }) => status === "rejected").length,
    1
  );

  const snapshot = await ledger.inspect({ bucket: "settlement-race" });
  assert.equal(snapshot.reservedTokens, 0);
  assert.ok(snapshot.usedTokens === 0 || snapshot.usedTokens === 7);
  assert.equal(snapshot.usedTokens + snapshot.reservedTokens <= snapshot.limit, true);
});

test("bucket opening and compare-and-set limit changes are explicit", async () => {
  const { ledger } = createLedgerHarness();
  const first = await ledger.openBucket({ bucket: "limits", limit: 50 });
  assert.deepEqual(await ledger.openBucket({ bucket: "limits", limit: 50 }), first);
  await expectErrorCode(
    ledger.openBucket({ bucket: "limits", limit: 51 }),
    "bucket_limit_conflict",
    { expectedLimit: 51, actualLimit: 50 }
  );

  await expectErrorCode(
    ledger.setLimit({ bucket: "limits", expectedLimit: 49, limit: 80 }),
    "limit_changed",
    { expectedLimit: 49, actualLimit: 50 }
  );
  const raised = await ledger.setLimit({
    bucket: "limits",
    expectedLimit: 50,
    limit: 80,
  });
  assert.equal(raised.limit, 80);
  assert.equal(raised.revision, 2);
  assert.deepEqual(
    await ledger.setLimit({
      bucket: "limits",
      expectedLimit: 80,
      limit: 80,
    }),
    raised
  );

  await ledger.reserve({
    bucket: "limits",
    requestKey: "reserved",
    fingerprint: "reserved",
    tokens: 30,
  });
  await expectErrorCode(
    ledger.setLimit({ bucket: "limits", expectedLimit: 80, limit: 29 }),
    "limit_below_allocated",
    { limit: 29, allocated: 30 }
  );
});

test("record retention is bounded per bucket", async () => {
  const { ledger } = createLedgerHarness({
    ledgerOptions: { maxLeasesPerBucket: 1 },
  });
  await ledger.openBucket({ bucket: "records", limit: 10 });
  const lease = await ledger.reserve({
    bucket: "records",
    requestKey: "one",
    fingerprint: "one",
    tokens: 1,
  });
  await ledger.release({ bucket: "records", leaseId: lease.lease.id });

  await expectErrorCode(
    ledger.reserve({
      bucket: "records",
      requestKey: "two",
      fingerprint: "two",
      tokens: 1,
    }),
    "bucket_record_limit",
    { maxLeasesPerBucket: 1 }
  );
});

test("a reused lease id cannot overwrite an existing record", async () => {
  const ledger = new TokenLeaseLedger({
    clock: () => 1_000,
    idFactory: () => "reused-id",
  });
  await ledger.openBucket({ bucket: "collisions", limit: 10 });
  await ledger.reserve({
    bucket: "collisions",
    requestKey: "first",
    fingerprint: "first",
    tokens: 1,
  });

  await expectErrorCode(
    ledger.reserve({
      bucket: "collisions",
      requestKey: "second",
      fingerprint: "second",
      tokens: 1,
    }),
    "lease_id_collision"
  );
  const snapshot = await ledger.inspect({ bucket: "collisions" });
  assert.equal(snapshot.leases.length, 1);
  assert.equal(snapshot.reservedTokens, 1);
});

test("lease and request indexes ignore inherited properties", async () => {
  const requestHash = createHash("sha256")
    .update(JSON.stringify(["prototype-safe", "request"]))
    .digest("hex");
  Object.defineProperty(Object.prototype, requestHash, {
    configurable: true,
    value: {
      leaseId: "fabricated",
      fingerprintHash: "0".repeat(64),
    },
  });

  try {
    const ledger = new TokenLeaseLedger({
      clock: () => 1_000,
      idFactory: () => "constructor",
    });
    await ledger.openBucket({ bucket: "prototype-safe", limit: 10 });
    await expectErrorCode(
      ledger.commit({
        bucket: "prototype-safe",
        leaseId: "constructor",
        actualTokens: 1,
      }),
      "lease_not_found",
      { leaseId: "constructor" }
    );
    await expectErrorCode(
      ledger.release({
        bucket: "prototype-safe",
        leaseId: "constructor",
      }),
      "lease_not_found",
      { leaseId: "constructor" }
    );

    const reserved = await ledger.reserve({
      bucket: "prototype-safe",
      requestKey: "request",
      fingerprint: "payload",
      tokens: 3,
    });
    assert.equal(reserved.lease.id, "constructor");
    const committed = await ledger.commit({
      bucket: "prototype-safe",
      leaseId: "constructor",
      actualTokens: 2,
    });
    assert.equal(committed.lease.state, "committed");
    assert.equal(committed.bucket.usedTokens, 2);
  } finally {
    delete Object.prototype[requestHash];
  }
});

test("missing buckets and leases return stable domain errors", async () => {
  const { ledger } = createLedgerHarness();
  for (const operation of [
    ledger.inspect({ bucket: "missing" }),
    ledger.reapExpired({ bucket: "missing" }),
    ledger.setLimit({ bucket: "missing", expectedLimit: 1, limit: 2 }),
    ledger.reserve({
      bucket: "missing",
      requestKey: "r",
      fingerprint: "f",
      tokens: 1,
    }),
    ledger.commit({ bucket: "missing", leaseId: "lease-1", actualTokens: 0 }),
    ledger.release({ bucket: "missing", leaseId: "lease-1" }),
  ]) {
    await expectErrorCode(operation, "bucket_not_found", { bucket: "missing" });
  }

  await ledger.openBucket({ bucket: "present", limit: 2 });
  await expectErrorCode(
    ledger.commit({ bucket: "present", leaseId: "absent", actualTokens: 0 }),
    "lease_not_found",
    { leaseId: "absent" }
  );
  await expectErrorCode(
    ledger.release({ bucket: "present", leaseId: "absent" }),
    "lease_not_found",
    { leaseId: "absent" }
  );
});

test("constructor and operation inputs are bounded", async () => {
  for (const options of [
    null,
    [],
    "options",
    { store: null },
    { store: {} },
    { clock: 1 },
    { idFactory: "id" },
    { defaultTtlMs: 0 },
    { maxTtlMs: 0 },
    { defaultTtlMs: 2, maxTtlMs: 1 },
    { maxLeasesPerBucket: 0 },
  ]) {
    assert.throws(() => new TokenLeaseLedger(options), {
      name: "TokenLeaseError",
      code: "invalid_input",
    });
  }

  const ledger = new TokenLeaseLedger({
    clock: () => 100,
    idFactory: () => "valid-id",
    defaultTtlMs: 5,
    maxTtlMs: 10,
  });
  const invalidCalls = [
    () => ledger.openBucket({ bucket: "", limit: 1 }),
    () => ledger.openBucket({ bucket: " padded ", limit: 1 }),
    () => ledger.openBucket({ bucket: "bad\nkey", limit: 1 }),
    () => ledger.openBucket({ bucket: "x".repeat(201), limit: 1 }),
    () => ledger.openBucket({ bucket: "ok", limit: -1 }),
    () => ledger.openBucket({ bucket: "ok", limit: 1.5 }),
    () =>
      ledger.reserve({
        bucket: "ok",
        requestKey: "",
        fingerprint: "x",
        tokens: 1,
      }),
    () =>
      ledger.reserve({
        bucket: "ok",
        requestKey: "key",
        fingerprint: "",
        tokens: 1,
      }),
    () =>
      ledger.reserve({
        bucket: "ok",
        requestKey: "key",
        fingerprint: "x".repeat(4097),
        tokens: 1,
      }),
    () =>
      ledger.reserve({
        bucket: "ok",
        requestKey: "key",
        fingerprint: "x",
        tokens: 0,
      }),
    () =>
      ledger.reserve({
        bucket: "ok",
        requestKey: "key",
        fingerprint: "x",
        tokens: 1,
        ttlMs: 11,
      }),
    () => ledger.commit({ bucket: "ok", leaseId: "bad id", actualTokens: 0 }),
  ];
  for (const call of invalidCalls) {
    await expectErrorCode(call(), "invalid_input");
  }

  const zero = await ledger.openBucket({ bucket: "zero", limit: -0 });
  assert.equal(Object.is(zero.limit, -0), false);
});

test("clock readings and new identifiers are validated at the decision point", async () => {
  const invalidClock = new TokenLeaseLedger({ clock: () => -1 });
  await expectErrorCode(
    invalidClock.openBucket({ bucket: "clock", limit: 1 }),
    "invalid_clock"
  );

  const unsafeClock = new TokenLeaseLedger({
    clock: () => Number.MAX_SAFE_INTEGER,
    defaultTtlMs: 1,
    maxTtlMs: 10,
  });
  await unsafeClock.openBucket({ bucket: "clock", limit: 1 });
  await expectErrorCode(
    unsafeClock.reserve({
      bucket: "clock",
      requestKey: "request",
      fingerprint: "fingerprint",
      tokens: 1,
      ttlMs: 1,
    }),
    "invalid_input"
  );

  const badId = new TokenLeaseLedger({
    clock: () => 1,
    idFactory: () => "bad id",
  });
  await badId.openBucket({ bucket: "ids", limit: 1 });
  await expectErrorCode(
    badId.reserve({
      bucket: "ids",
      requestKey: "request",
      fingerprint: "fingerprint",
      tokens: 1,
    }),
    "invalid_input"
  );
});

test("persisted time remains monotonic if the local clock moves backward", async () => {
  let now = 1_000;
  const ledger = new TokenLeaseLedger({
    clock: () => now,
    idFactory: () => "lease",
  });
  await ledger.openBucket({ bucket: "time", limit: 10 });
  now = 900;
  const reserved = await ledger.reserve({
    bucket: "time",
    requestKey: "request",
    fingerprint: "fingerprint",
    tokens: 1,
  });
  assert.equal(reserved.lease.createdAt, 1_000);
  assert.equal(reserved.bucket.updatedAt, 1_000);
});

test("safe-integer capacity remains exact at the numeric boundary", async () => {
  const ledger = new TokenLeaseLedger({
    clock: () => -0,
    idFactory: () => "maximum",
  });
  const opened = await ledger.openBucket({
    bucket: "maximum",
    limit: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(Object.is(opened.createdAt, -0), false);

  const reserved = await ledger.reserve({
    bucket: "maximum",
    requestKey: "maximum",
    fingerprint: "maximum",
    tokens: Number.MAX_SAFE_INTEGER,
    ttlMs: 1,
  });
  assert.equal(reserved.bucket.availableTokens, 0);
  const committed = await ledger.commit({
    bucket: "maximum",
    leaseId: reserved.lease.id,
    actualTokens: Number.MAX_SAFE_INTEGER,
  });
  assert.equal(committed.bucket.usedTokens, Number.MAX_SAFE_INTEGER);
  assert.equal(committed.bucket.reservedTokens, 0);
  assert.equal(committed.bucket.availableTokens, 0);
});

test("a corrupt stored bucket is rejected before allocation", async () => {
  const store = {
    async mutate(_bucket, operation) {
      return operation({
        schemaVersion: 1,
        bucket: "corrupt",
        limit: 1,
        usedTokens: 0,
        reservedTokens: 1,
        revision: 1,
        createdAt: 0,
        updatedAt: 0,
        leases: {},
        requests: {},
      }).result;
    },
    async read() {
      return null;
    },
  };
  const ledger = new TokenLeaseLedger({ store });
  await expectErrorCode(
    ledger.inspect({ bucket: "corrupt" }),
    "state_corrupt"
  );
});

test("independent in-memory stores do not share bucket state", async () => {
  const left = new TokenLeaseLedger({ store: new InMemoryTokenLeaseStore() });
  const right = new TokenLeaseLedger({ store: new InMemoryTokenLeaseStore() });
  await left.openBucket({ bucket: "same", limit: 1 });
  await expectErrorCode(right.inspect({ bucket: "same" }), "bucket_not_found", {
    bucket: "same",
  });
});

test("submitted leases hold capacity across expiry until explicitly reconciled", async () => {
  const { ledger, setNow } = createLedgerHarness();
  const bucket = "submitted";
  const ref = { bucket, leaseId: "lease-1" };
  await expectErrorCode(ledger.markUnresolved(ref), "bucket_not_found");
  await ledger.openBucket({ bucket, limit: 10 });
  await expectErrorCode(ledger.markUnresolved(ref), "lease_not_found");
  const request = { bucket, tokens: 10, ttlMs: 5, requestKey: "one", fingerprint: "work" };
  await ledger.reserve(request);
  const held = await ledger.markUnresolved(ref);
  assert.equal(held.lease.state, "unresolved");
  assert.equal(held.lease.unresolvedAt, 1000);
  setNow(1010);
  assert.deepEqual(await ledger.markUnresolved(ref), held);
  assert.deepEqual(await ledger.reserve(request), held);
  assert.deepEqual((await ledger.reapExpired({ bucket })).expiredLeaseIds, []);
  await expectErrorCode(ledger.reserve({ ...request, requestKey: "two" }), "budget_exceeded");
  await expectErrorCode(ledger.commit({ ...ref, actualTokens: 11 }), "commit_exceeds_budget");
  const settled = await ledger.commit({ ...ref, actualTokens: 3 });
  assert.equal(settled.bucket.availableTokens, 7);
  assert.equal(settled.lease.settledAt, 1010);
  await expectErrorCode(ledger.markUnresolved(ref), "lease_committed");
  const second = await ledger.reserve({ ...request, tokens: 5, requestKey: "two" });
  const another = { bucket, leaseId: second.lease.id };
  await ledger.markUnresolved(another);
  setNow(1020);
  assert.equal((await ledger.release(another)).bucket.availableTokens, 7);
  await expectErrorCode(ledger.markUnresolved(another), "lease_released");
  const third = await ledger.reserve({ ...request, tokens: 4, requestKey: "three" });
  setNow(1025);
  await expectErrorCode(ledger.markUnresolved({ bucket, leaseId: third.lease.id }), "lease_expired");
});
