import assert from "node:assert/strict";
import test from "node:test";

import { TokenLeaseError } from "../src/index.js";
import {
  assertStoredBucket,
  cloneStoredBucket,
  createStoredBucket,
  expireReservedLeases,
  toBucketSnapshot,
  touchStoredBucket,
} from "../src/state.js";

const hash = (character) => character.repeat(64);

const validState = () => ({
  schemaVersion: 1,
  bucket: "bucket",
  limit: 20,
  usedTokens: 5,
  reservedTokens: 7,
  revision: 3,
  createdAt: 10,
  updatedAt: 30,
  leases: {
    committed: {
      id: "committed",
      requestHash: hash("a"),
      fingerprintHash: hash("b"),
      state: "committed",
      reservedTokens: 6,
      actualTokens: 5,
      createdAt: 10,
      expiresAt: 20,
      settledAt: 15,
    },
    reserved: {
      id: "reserved",
      requestHash: hash("c"),
      fingerprintHash: hash("d"),
      state: "reserved",
      reservedTokens: 7,
      actualTokens: null,
      createdAt: 20,
      expiresAt: 40,
      settledAt: null,
    },
    released: {
      id: "released",
      requestHash: hash("e"),
      fingerprintHash: hash("f"),
      state: "released",
      reservedTokens: 2,
      actualTokens: null,
      createdAt: 21,
      expiresAt: 41,
      settledAt: 25,
    },
  },
  requests: {
    [hash("a")]: { leaseId: "committed", fingerprintHash: hash("b") },
    [hash("c")]: { leaseId: "reserved", fingerprintHash: hash("d") },
    [hash("e")]: { leaseId: "released", fingerprintHash: hash("f") },
  },
});

const expectCorrupt = (value, expectedBucket, message) => {
  assert.throws(
    () => assertStoredBucket(value, expectedBucket),
    (error) =>
      error instanceof TokenLeaseError && error.code === "state_corrupt",
    message
  );
};

test("a consistent persisted bucket passes validation", () => {
  const state = validState();
  assert.doesNotThrow(() => assertStoredBucket(state, "bucket"));
});

test("top-level persisted state fields are validated", () => {
  expectCorrupt(null);
  expectCorrupt([]);

  const mutations = [
    (state) => { state.schemaVersion = 2; },
    (state) => { state.bucket = ""; },
    (state) => { state.limit = -1; },
    (state) => { state.limit = -0; },
    (state) => { state.usedTokens = 1.5; },
    (state) => { state.reservedTokens = Number.MAX_SAFE_INTEGER + 1; },
    (state) => { state.revision = 0; },
    (state) => { state.createdAt = -1; },
    (state) => { state.updatedAt = 9; },
    (state) => { state.leases = []; },
    (state) => { state.requests = []; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const state = validState();
    mutate(state);
    expectCorrupt(state, undefined, `top-level mutation ${index}`);
  }
  expectCorrupt(validState(), "other");
});

test("lease identity, hashes, state, counters, and timestamps are validated", () => {
  const mutations = [
    (state) => { state.leases.reserved.id = "different"; },
    (state) => {
      const lease = state.leases.reserved;
      delete state.leases.reserved;
      lease.id = "bad id";
      state.leases["bad id"] = lease;
      state.requests[hash("c")].leaseId = "bad id";
    },
    (state) => { state.leases.reserved.requestHash = "short"; },
    (state) => { state.leases.reserved.fingerprintHash = hash("G"); },
    (state) => { state.leases.reserved.state = "unknown"; },
    (state) => { state.leases.reserved.reservedTokens = -1; },
    (state) => { state.leases.reserved.reservedTokens = 0; },
    (state) => { state.leases.reserved.createdAt = -1; },
    (state) => { state.leases.reserved.expiresAt = 19; },
    (state) => { state.leases.reserved.actualTokens = 1; },
    (state) => { state.leases.committed.settledAt = 9; },
    (state) => { state.leases.committed.actualTokens = -1; },
    (state) => { state.leases.released.actualTokens = 1; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const state = validState();
    mutate(state);
    expectCorrupt(state, undefined, `lease mutation ${index}`);
  }
});

test("persisted lease timelines must be reachable through ledger transitions", () => {
  const mutations = [
    (state) => { state.leases.committed.createdAt = 9; },
    (state) => { state.leases.reserved.createdAt = 31; },
    (state) => { state.leases.reserved.expiresAt = 20; },
    (state) => { state.leases.reserved.expiresAt = 30; },
    (state) => { state.leases.reserved.state = "unresolved"; },
    (state) => { state.leases.reserved.unresolvedAt = 21; },
    (state) => { state.leases.committed.unresolvedAt = 16; },
    (state) => { state.leases.committed.unresolvedAt = 20; },
    (state) => { state.leases.committed.settledAt = 20; },
    (state) => { state.leases.released.settledAt = 41; },
    (state) => {
      state.leases.released.state = "expired";
      state.leases.released.settledAt = 22;
    },
    (state) => {
      state.leases.committed.settledAt = 31;
      state.leases.committed.expiresAt = 40;
    },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const state = validState();
    mutate(state);
    expectCorrupt(state, undefined, `timeline mutation ${index}`);
  }
});

test("request indexes and aggregate counters are validated", () => {
  const mutations = [
    (state) => { state.requests[hash("c")].leaseId = "missing"; },
    (state) => { state.requests[hash("c")].fingerprintHash = hash("e"); },
    (state) => { delete state.requests[hash("c")]; },
    (state) => {
      state.requests.bad = {
        leaseId: "reserved",
        fingerprintHash: hash("d"),
      };
    },
    (state) => { state.usedTokens = 4; },
    (state) => { state.reservedTokens = 6; },
    (state) => { state.limit = 11; },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const state = validState();
    mutate(state);
    expectCorrupt(state, undefined, `request mutation ${index}`);
  }
});

test("request validation ignores inherited index entries", () => {
  const state = validState();
  const inheritedHash = hash("c");
  delete state.requests[inheritedHash];
  state.requests.extra = {
    leaseId: "reserved",
    fingerprintHash: hash("d"),
  };
  Object.setPrototypeOf(state.requests, {
    [inheritedHash]: {
      leaseId: "reserved",
      fingerprintHash: hash("d"),
    },
  });
  expectCorrupt(state);
});

test("expiration, snapshots, and clones preserve deterministic state", () => {
  const state = validState();
  const clone = cloneStoredBucket(state);
  clone.limit = 999;
  assert.equal(state.limit, 20);

  assert.deepEqual(expireReservedLeases(state, 39), []);
  assert.deepEqual(expireReservedLeases(state, 40), ["reserved"]);
  assert.equal(state.reservedTokens, 0);
  assert.equal(state.leases.reserved?.state, "expired");
  assert.equal(state.leases.reserved?.settledAt, 40);

  const snapshot = toBucketSnapshot(state);
  assert.equal(snapshot.availableTokens, 15);
  assert.deepEqual(
    snapshot.leases.map(({ id }) => id),
    ["committed", "reserved", "released"]
  );
  assert.equal("requestHash" in snapshot.leases[0], false);
});

test("bucket creation and revision changes are explicit", () => {
  const state = createStoredBucket("new", 12, 50);
  assert.deepEqual(state, {
    schemaVersion: 1,
    bucket: "new",
    limit: 12,
    usedTokens: 0,
    reservedTokens: 0,
    revision: 1,
    createdAt: 50,
    updatedAt: 50,
    leases: {},
    requests: {},
  });

  touchStoredBucket(state, 40);
  assert.equal(state.revision, 2);
  assert.equal(state.updatedAt, 50);
  touchStoredBucket(state, 60);
  assert.equal(state.revision, 3);
  assert.equal(state.updatedAt, 60);

  state.revision = Number.MAX_SAFE_INTEGER;
  expectCorruptingOperation(() => touchStoredBucket(state, 70));
});

const expectCorruptingOperation = (operation) => {
  assert.throws(
    operation,
    (error) =>
      error instanceof TokenLeaseError && error.code === "state_corrupt"
  );
};
