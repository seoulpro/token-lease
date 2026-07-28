import { assertStoredBucket } from "./state.js";
import {
  assertRevisionTransition,
  assertStoreMutation,
} from "./store-contract.js";

/**
 * Atomic, process-local storage. Operations for one bucket are serialized while
 * unrelated buckets can proceed independently.
 */
export class InMemoryTokenLeaseStore {
  /** @type {Map<string, import("./index.js").StoredBucket>} */
  #states = new Map();

  /** @type {Map<string, Promise<void>>} */
  #tails = new Map();

  /**
   * @template T
   * @param {string} bucket
   * @param {(current: import("./index.js").StoredBucket | null) =>
   *   Promise<import("./index.js").StoreMutation<T>> | import("./index.js").StoreMutation<T>} operation
   * @returns {Promise<Awaited<T>>}
   */
  async mutate(bucket, operation) {
    const previous = this.#tails.get(bucket) ?? Promise.resolve();
    const { promise: turnFinished, resolve: releaseTurn } =
      Promise.withResolvers();
    const tail = previous.then(() => turnFinished);
    this.#tails.set(bucket, tail);

    await previous;
    try {
      const current = this.#states.has(bucket)
        ? structuredClone(/** @type {import("./index.js").StoredBucket} */ (this.#states.get(bucket)))
        : null;
      const mutation = await operation(current);
      assertStoreMutation(mutation);
      const result = await mutation.result;
      if (mutation.changed) {
        const next = structuredClone(mutation.state);
        assertStoredBucket(next, bucket);
        assertRevisionTransition(current, next);
        this.#states.set(bucket, next);
      }
      return result;
    } finally {
      releaseTurn(undefined);
      if (this.#tails.get(bucket) === tail) {
        this.#tails.delete(bucket);
      }
    }
  }

  /**
   * @param {string} bucket
   * @returns {Promise<import("./index.js").StoredBucket | null>}
   */
  async read(bucket) {
    const tail = this.#tails.get(bucket);
    if (tail) await tail;
    const state = this.#states.get(bucket);
    return state === undefined ? null : structuredClone(state);
  }
}
