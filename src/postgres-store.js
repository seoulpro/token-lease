import { createHash } from "node:crypto";

import { TokenLeaseError } from "./errors.js";
import { assertStoredBucket } from "./state.js";
import {
  assertRevisionTransition,
  assertStoreMutation,
} from "./store-contract.js";

const LOCK_SQL =
  "SELECT pg_advisory_xact_lock($1::integer, $2::integer)";
const READ_SQL =
  "SELECT revision::text AS revision, state::text AS state " +
  "FROM token_lease_buckets WHERE bucket_key = $1";
const READ_FOR_UPDATE_SQL = `${READ_SQL} FOR UPDATE`;
const UPSERT_SQL = `
  INSERT INTO token_lease_buckets (bucket_key, revision, state, updated_at)
  VALUES ($1, $2::bigint, $3::jsonb, clock_timestamp())
  ON CONFLICT (bucket_key) DO UPDATE
  SET revision = EXCLUDED.revision,
      state = EXCLUDED.state,
      updated_at = GREATEST(
        token_lease_buckets.updated_at,
        clock_timestamp()
      )
`;
const MAX_SAFE_INTEGER_TEXT = String(Number.MAX_SAFE_INTEGER);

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
   * @returns {Promise<Awaited<T>>}
   */
  async mutate(bucket, operation) {
    const client = await this.#pool.connect();
    const clientGuard = observeClientErrors(client);
    let began = false;
    /** @type {Error | undefined} */
    let discardReason;
    /**
     * @param {string} sql
     * @param {readonly unknown[]} [values]
     */
    const query = async (sql, values) => {
      try {
        return await client.query(sql, values);
      } catch (error) {
        discardReason ??= toError(error);
        throw error;
      }
    };
    try {
      await query("BEGIN");
      began = true;
      await query(LOCK_SQL, advisoryLockKeys(bucket));
      const selected = await query(READ_FOR_UPDATE_SQL, [bucket]);
      const current =
        selected.rows.length === 0
          ? null
          : parseRow(selected.rows[0], bucket);
      const mutation = await operation(
        current === null ? null : structuredClone(current)
      );
      assertStoreMutation(mutation);
      const result = await mutation.result;
      if (mutation.changed) {
        const next = structuredClone(mutation.state);
        assertStoredBucket(next, bucket);
        assertRevisionTransition(current, next);
        const serialized = /** @type {string} */ (JSON.stringify(next));
        assertSafeJsonNumbers(serialized);
        await query(UPSERT_SQL, [bucket, next.revision, serialized]);
      }
      await query("COMMIT");
      began = false;
      return result;
    } catch (error) {
      if (began) {
        try {
          await query("ROLLBACK");
        } catch (rollbackError) {
          discardReason = toError(rollbackError);
        }
      } else {
        discardReason = toError(error);
      }
      throw error;
    } finally {
      clientGuard.release(discardReason);
    }
  }

  /**
   * @param {string} bucket
   * @returns {Promise<import("./index.js").StoredBucket | null>}
   */
  async read(bucket) {
    const client = await this.#pool.connect();
    const clientGuard = observeClientErrors(client);
    /** @type {Error | undefined} */
    let discardReason;
    try {
      let selected;
      try {
        selected = await client.query(READ_SQL, [bucket]);
      } catch (error) {
        discardReason = toError(error);
        throw error;
      }
      if (selected.rows.length === 0) return null;
      return structuredClone(parseRow(selected.rows[0], bucket));
    } finally {
      clientGuard.release(discardReason);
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
 * @param {Record<string, unknown> | undefined} row
 * @param {string} bucket
 * @returns {import("./index.js").StoredBucket}
 */
const parseRow = (row, bucket) => {
  if (row === undefined || row === null || typeof row !== "object") {
    throw new TokenLeaseError(
      "state_corrupt",
      "Stored PostgreSQL row is invalid."
    );
  }
  const state = parseState(row.state);
  assertStoredBucket(state, bucket);
  const sqlRevision = parseRevision(row.revision);
  if (sqlRevision !== state.revision) {
    throw new TokenLeaseError(
      "state_corrupt",
      "PostgreSQL revision does not match the stored bucket revision.",
      { sqlRevision, stateRevision: state.revision }
    );
  }
  return state;
};

/**
 * @param {unknown} raw
 * @returns {import("./index.js").StoredBucket}
 */
const parseState = (raw) => {
  let parsed = raw;
  if (typeof raw === "string") {
    assertSafeJsonNumbers(raw);
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      throw new TokenLeaseError("state_corrupt", "Stored PostgreSQL state is not valid JSON.", {
        cause: String(error),
      });
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new TokenLeaseError("state_corrupt", "Stored PostgreSQL state must be a JSON object.");
  }
  return /** @type {import("./index.js").StoredBucket} */ (parsed);
};

/**
 * PostgreSQL JSONB preserves numeric precision that JavaScript numbers cannot.
 * Inspect numeric tokens before JSON.parse() so a fractional or unsafe value
 * cannot be rounded into an apparently valid safe integer.
 *
 * @param {string} json
 */
const assertSafeJsonNumbers = (json) => {
  for (let index = 0; index < json.length; index += 1) {
    if (json[index] === '"') {
      index += 1;
      while (index < json.length && json[index] !== '"') {
        if (json[index] === "\\") index += 1;
        index += 1;
      }
      continue;
    }
    const character = json.charAt(index);
    if (character !== "-" && !/[0-9]/u.test(character)) continue;

    const match =
      /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(
        json.slice(index)
      );
    if (match === null) continue;
    const token = match[0];
    if (!isSafeDecimalInteger(token)) {
      throw new TokenLeaseError(
        "state_corrupt",
        "Stored PostgreSQL state contains a number outside the safe integer domain."
      );
    }
    index += token.length - 1;
  }
};

/**
 * @param {unknown} raw
 * @returns {number}
 */
const parseRevision = (raw) => {
  if (
    typeof raw === "number" &&
    Number.isSafeInteger(raw) &&
    raw >= 1 &&
    !Object.is(raw, -0)
  ) {
    return raw;
  }
  if (
    typeof raw === "string" &&
    isSafeDecimalInteger(raw) &&
    raw !== "0"
  ) {
    return Number(raw);
  }
  if (
    typeof raw === "bigint" &&
    raw >= 1n &&
    raw <= BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    return Number(raw);
  }
  throw new TokenLeaseError(
    "state_corrupt",
    "Stored PostgreSQL revision must be a positive safe integer."
  );
};

/**
 * @param {string} value
 * @returns {boolean}
 */
const isSafeDecimalInteger = (value) =>
  /^(?:0|[1-9][0-9]*)$/u.test(value) &&
  (value.length < MAX_SAFE_INTEGER_TEXT.length ||
    (value.length === MAX_SAFE_INTEGER_TEXT.length &&
      value <= MAX_SAFE_INTEGER_TEXT));

/**
 * Keep a checked-out EventEmitter-compatible client from turning a connection
 * failure into an unhandled "error" event. The pool's own idle listener is
 * restored synchronously by release() before this listener is removed.
 *
 * @param {import("./index.js").PostgresClientLike} client
 */
const observeClientErrors = (client) => {
  /** @type {Error | undefined} */
  let observedError;
  let listening = false;
  /** @param {Error} error */
  const onError = (error) => {
    observedError ??= toError(error);
  };

  if (
    typeof client.on === "function" &&
    typeof client.removeListener === "function"
  ) {
    try {
      client.on("error", onError);
      listening = true;
    } catch {
      // A structural wrapper without EventEmitter semantics must surface
      // connection failures through its query promises.
    }
  }

  return {
    /**
     * @param {Error | undefined} [discardReason]
     */
    release(discardReason) {
      let released = false;
      try {
        client.release(observedError ?? discardReason);
        released = true;
      } catch {
        // Never turn a confirmed commit or an earlier failure into a different
        // observed outcome because a structural wrapper violated release().
      }
      if (listening && released) {
        try {
          client.removeListener?.("error", onError);
        } catch {
          // Cleanup must not mask the operation outcome.
        }
      }
    },
  };
};

/**
 * @param {unknown} value
 * @returns {Error}
 */
const toError = (value) =>
  value instanceof Error ? value : new Error(String(value));
