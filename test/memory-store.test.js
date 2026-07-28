import assert from "node:assert/strict";
import test from "node:test";

import {
  InMemoryTokenLeaseStore,
  TokenLeaseError,
} from "../src/index.js";

const state = () => ({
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

test("stored states and mutation results are returned as copies", async () => {
  const store = new InMemoryTokenLeaseStore();
  const source = state();
  const result = await store.mutate("bucket", () => ({
    state: source,
    changed: true,
    result: { nested: { value: 1 } },
  }));
  source.limit = 999;
  result.nested.value = 999;

  const firstRead = await store.read("bucket");
  assert.equal(firstRead?.limit, 10);
  firstRead.limit = 500;
  assert.equal((await store.read("bucket"))?.limit, 10);
});

test("operations for one bucket are serialized after failures", async () => {
  const store = new InMemoryTokenLeaseStore();
  const order = [];
  let releaseFirst;
  let markStarted;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const started = new Promise((resolve) => {
    markStarted = resolve;
  });

  const first = store.mutate("bucket", async () => {
    order.push("first:start");
    markStarted();
    await firstGate;
    order.push("first:end");
    throw new Error("expected");
  });
  const second = store.mutate("bucket", () => {
    order.push("second");
    return { state: state(), changed: true, result: "ok" };
  });
  await started;
  assert.deepEqual(order, ["first:start"]);
  releaseFirst();
  await assert.rejects(first, /expected/u);
  assert.equal(await second, "ok");
  assert.deepEqual(order, ["first:start", "first:end", "second"]);
});

test("unrelated buckets can mutate independently", async () => {
  const store = new InMemoryTokenLeaseStore();
  let releaseBlocked;
  const blocked = new Promise((resolve) => {
    releaseBlocked = resolve;
  });
  const left = store.mutate("left", async () => {
    await blocked;
    return { state: state(), changed: true, result: "left" };
  });
  const right = store.mutate("right", () => ({
    state: { ...state(), bucket: "right" },
    changed: true,
    result: "right",
  }));
  assert.equal(await right, "right");
  releaseBlocked();
  assert.equal(await left, "left");
});

test("store mutation callbacks must follow the storage contract", async () => {
  const store = new InMemoryTokenLeaseStore();
  for (const mutation of [
    null,
    {},
    { changed: "yes", state: null, result: null },
    { changed: true, state: null, result: null },
  ]) {
    await assert.rejects(
      store.mutate("bucket", () => mutation),
      (error) =>
        error instanceof TokenLeaseError &&
        error.code === "store_contract_violation"
    );
  }
});

test("unchanged mutations do not create state", async () => {
  const store = new InMemoryTokenLeaseStore();
  assert.equal(
    await store.mutate("bucket", () => ({
      state: null,
      changed: false,
      result: "unchanged",
    })),
    "unchanged"
  );
  assert.equal(await store.read("bucket"), null);
});
