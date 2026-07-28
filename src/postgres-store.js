import { createHash } from "node:crypto";

import { TokenLeaseError } from "./errors.js";
import { assertStoreMutation } from "./store-contract.js";

const LOCK_SQL =
  "SELECT pg_advisory_xact_lock($1::integer, $2::integer)";
const READ_SQL =
  "SELECT state FROM token_lease_buckets WHERE bucket_key = $1";
const READ_FOR_UPDATE_SQL = `${READ_SQL} FOR UPDATE`;
const UPSERT_SQL = `
  INSERT INTO token_lease_buckets (bucket_key, revision, state)
  VALUES ($1, 1, $2::jsonb)
  ON CONFLICT (bucket_key) DO UPDATE
  SET revision = token_lease_buckets.revision + 1,
      state = EXCLUDED.state,
      updated_at = now()
`;

/**
 * PostgreSQL storage using a transaction-scoped advisory lock per bucket.
 *
 * The supplied pool only needs to implement the structural subset of `pg.Pool`
 * described by the package types; `pg` is not a runtime dependency.
 */
export class PostgresTokenLeaseStore {
  /** @type {import("./index.js").PostgresPoolLike} */
  #pool;

  /**
   * @param {import("./index.js").PostgresPoolLike} pool
   */
  constructor(pool) {
    if (!pool || typeof pool.connect !== "function") {
      throw new TokenLeaseError(
        "invalid_input",
        "PostgresTokenLeaseStore requires a pool with connect()."
      );
    }
    this.#pool = pool;
  }

  /**
   * @template T
   * @param {string} bucket
   * @param {(current: import("./index.js").StoredBucket | null) =>
   *   Promise<import("./index.js").StoreMutation<T>> | import("./index.js").StoreMutation<T>} operation
   * @returns {Promise<T>}
   */
  async mutate(bucket, operation) {
    const client = await this.#pool.connect();
    let began = false;
    try {
      await client.query("BEGIN");
      began = true;
      await client.query(LOCK_SQL, advisoryLockKeys(bucket));
      const selected = await client.query(READ_FOR_UPDATE_SQL, [bucket]);
      const current = selected.rows.length === 0 ? null : parseState(selected.rows[0]?.state);
      const mutation = await operation(
        current === null ? null : structuredClone(current)
      );
      assertStoreMutation(mutation);
      if (mutation.changed) {
        if (mutation.state === null) {
          throw new TokenLeaseError(
            "store_contract_violation",
            "A changed mutation must provide a bucket state."
          );
        }
        await client.query(UPSERT_SQL, [bucket, JSON.stringify(mutation.state)]);
      }
      await client.query("COMMIT");
      began = false;
      return structuredClone(mutation.result);
    } catch (error) {
      if (began) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Preserve the original failure; the pool will discard a broken client.
        }
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * @param {string} bucket
   * @returns {Promise<import("./index.js").StoredBucket | null>}
   */
  async read(bucket) {
    const client = await this.#pool.connect();
    try {
      const selected = await client.query(READ_SQL, [bucket]);
      if (selected.rows.length === 0) return null;
      return structuredClone(parseState(selected.rows[0]?.state));
    } finally {
      client.release();
    }
  }
}

/**
 * Map a bucket to PostgreSQL's two-integer advisory-lock key space. The prefix
 * keeps these locks separate from other application lock conventions.
 *
 * @param {string} bucket
 * @returns {[number, number]}
 */
const advisoryLockKeys = (bucket) => {
  const digest = createHash("sha256")
    .update("token-lease\u0000")
    .update(bucket)
    .digest();
  return [digest.readInt32BE(0), digest.readInt32BE(4)];
};

/**
 * @param {unknown} raw
 * @returns {import("./index.js").StoredBucket}
 */
const parseState = (raw) => {
  if (typeof raw === "string") {
    try {
      return /** @type {import("./index.js").StoredBucket} */ (JSON.parse(raw));
    } catch (error) {
      throw new TokenLeaseError("state_corrupt", "Stored PostgreSQL state is not valid JSON.", {
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TokenLeaseError("state_corrupt", "Stored PostgreSQL state must be a JSON object.");
  }
  return /** @type {import("./index.js").StoredBucket} */ (raw);
};
