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

test("stored states and reads are isolated from caller mutation", async () => {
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

test("mutation results are returned without constraining their runtime type", async () => {
  const store = new InMemoryTokenLeaseStore();
  const result = () => "result";
  assert.equal(
    await store.mutate("bucket", () => ({
      state: state(),
      changed: true,
      result,
    })),
    result
  );
  assert.equal((await store.read("bucket"))?.bucket, "bucket");
});

test("rejected mutation results cannot persist state", async () => {
  const store = new InMemoryTokenLeaseStore();
  await assert.rejects(
    store.mutate("bucket", () => ({
      state: state(),
      changed: true,
      result: Promise.reject(new Error("result failed")),
    })),
    /result failed/u
  );
  assert.equal(await store.read("bucket"), null);
});

test("changed mutations must advance the revision exactly once", async () => {
  const store = new InMemoryTokenLeaseStore();
  await assert.rejects(
    store.mutate("bucket", () => ({
      state: { ...state(), revision: 2 },
      changed: true,
      result: "invalid creation",
    })),
    (error) =>
      error instanceof TokenLeaseError &&
      error.code === "store_contract_violation"
  );
  assert.equal(await store.read("bucket"), null);

  await store.mutate("bucket", () => ({
    state: state(),
    changed: true,
    result: "created",
  }));
  for (const revision of [1, 3]) {
    await assert.rejects(
      store.mutate("bucket", (current) => ({
        state: { ...current, revision },
        changed: true,
        result: "invalid update",
      })),
      (error) =>
        error instanceof TokenLeaseError &&
        error.code === "store_contract_violation"
    );
  }
  assert.equal((await store.read("bucket"))?.revision, 1);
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
    return {
      state: { ...state(), bucket: "left" },
      changed: true,
      result: "left",
    };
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

test("reads wait for an in-flight mutation of the same bucket", async () => {
  const store = new InMemoryTokenLeaseStore();
  const started = Promise.withResolvers();
  const continueMutation = Promise.withResolvers();
  const mutation = store.mutate("bucket", async () => {
    started.resolve();
    await continueMutation.promise;
    return { state: state(), changed: true, result: "written" };
  });
  await started.promise;

  let readFinished = false;
  const read = store.read("bucket").then((value) => {
    readFinished = true;
    return value;
  });
  await Promise.resolve();
  assert.equal(readFinished, false);

  continueMutation.resolve();
  assert.equal(await mutation, "written");
  assert.equal((await read)?.bucket, "bucket");
});

test("store mutation callbacks must follow the storage contract", async () => {
  const store = new InMemoryTokenLeaseStore();
  for (const mutation of [
    null,
    {},
    { changed: "yes", state: null, result: null },
    { changed: true, state: null, result: null },
    { changed: false, state: undefined, result: null },
    { changed: false, state: [], result: null },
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

test("invalid or uncloneable state is rejected before persistence", async () => {
  for (const invalid of [
    { ...state(), reservedTokens: 1 },
    { ...state(), extra: () => "not cloneable" },
  ]) {
    const store = new InMemoryTokenLeaseStore();
    await assert.rejects(
      store.mutate("bucket", () => ({
        state: invalid,
        changed: true,
        result: "unreachable",
      }))
    );
    assert.equal(await store.read("bucket"), null);
  }
});
