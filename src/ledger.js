import { createHash, randomUUID } from "node:crypto";

import { TokenLeaseError } from "./errors.js";
import { InMemoryTokenLeaseStore } from "./memory-store.js";
import {
  assertStoredBucket,
  cloneStoredBucket,
  createStoredBucket,
  expireReservedLeases,
  toBucketSnapshot,
  toLeaseSnapshot,
  touchStoredBucket,
} from "./state.js";

const DEFAULT_TTL_MS = 60_000;
const DEFAULT_MAX_TTL_MS = 3_600_000;
const DEFAULT_MAX_LEASES = 10_000;

/**
 * Reserve estimated token usage before starting work, then settle the lease
 * with actual usage or release it.
 */
export class TokenLeaseLedger {
  /** @type {import("./index.js").TokenLeaseStore} */
  #store;

  /** @type {() => number} */
  #clock;

  /** @type {() => string} */
  #idFactory;

  /** @type {number} */
  #defaultTtlMs;

  /** @type {number} */
  #maxTtlMs;

  /** @type {number} */
  #maxLeasesPerBucket;

  /**
   * @param {import("./index.js").TokenLeaseLedgerOptions} [options]
   */
  constructor(options = {}) {
    if (
      options === null ||
      typeof options !== "object" ||
      Array.isArray(options)
    ) {
      throw new TokenLeaseError(
        "invalid_input",
        "options must be an object."
      );
    }
    const store =
      options.store === undefined ? new InMemoryTokenLeaseStore() : options.store;
    if (
      store === null ||
      typeof store !== "object" ||
      typeof store.mutate !== "function" ||
      typeof store.read !== "function"
    ) {
      throw new TokenLeaseError(
        "invalid_input",
        "store must implement mutate() and read()."
      );
    }
    if (options.clock !== undefined && typeof options.clock !== "function") {
      throw new TokenLeaseError("invalid_input", "clock must be a function.");
    }
    if (options.idFactory !== undefined && typeof options.idFactory !== "function") {
      throw new TokenLeaseError("invalid_input", "idFactory must be a function.");
    }

    this.#defaultTtlMs = positiveSafeInteger(
      options.defaultTtlMs ?? DEFAULT_TTL_MS,
      "defaultTtlMs"
    );
    this.#maxTtlMs = positiveSafeInteger(
      options.maxTtlMs ?? DEFAULT_MAX_TTL_MS,
      "maxTtlMs"
    );
    if (this.#defaultTtlMs > this.#maxTtlMs) {
      throw new TokenLeaseError(
        "invalid_input",
        "defaultTtlMs cannot exceed maxTtlMs."
      );
    }
    this.#maxLeasesPerBucket = positiveSafeInteger(
      options.maxLeasesPerBucket ?? DEFAULT_MAX_LEASES,
      "maxLeasesPerBucket"
    );
    this.#store = store;
    this.#clock = options.clock ?? Date.now;
    this.#idFactory = options.idFactory ?? randomUUID;
  }

  /**
   * Create a bucket, or verify that an existing bucket has the same limit.
   *
   * @param {import("./index.js").OpenBucketInput} input
   * @returns {Promise<import("./index.js").BucketSnapshot>}
   */
  async openBucket(input) {
    const bucket = bucketKey(input?.bucket);
    const limit = counter(input?.limit, "limit");
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        const created = createStoredBucket(bucket, limit, now);
        return {
          state: created,
          changed: true,
          result: success(toBucketSnapshot(created)),
        };
      }

      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      if (next.limit !== limit) {
        return finish(
          next,
          expired.length > 0,
          now,
          () => failure(
            "bucket_limit_conflict",
            "Bucket already exists with a different limit.",
            { expectedLimit: limit, actualLimit: next.limit }
          )
        );
      }
      return finish(
        next,
        expired.length > 0,
        now,
        () => success(toBucketSnapshot(next))
      );
    });
  }

  /**
   * Change a bucket limit using compare-and-set semantics.
   *
   * @param {import("./index.js").SetLimitInput} input
   * @returns {Promise<import("./index.js").BucketSnapshot>}
   */
  async setLimit(input) {
    const bucket = bucketKey(input?.bucket);
    const expectedLimit = counter(input?.expectedLimit, "expectedLimit");
    const limit = counter(input?.limit, "limit");
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure(
          "bucket_not_found",
          "Bucket does not exist.",
          { bucket }
        );
      }
      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      let changed = expired.length > 0;

      if (next.limit !== expectedLimit) {
        return finish(
          next,
          changed,
          now,
          () => failure("limit_changed", "Bucket limit no longer matches expectedLimit.", {
            expectedLimit,
            actualLimit: next.limit,
          })
        );
      }
      const allocated = next.usedTokens + next.reservedTokens;
      if (limit < allocated) {
        return finish(
          next,
          changed,
          now,
          () => failure(
            "limit_below_allocated",
            "New limit cannot be lower than committed and reserved usage.",
            { limit, allocated }
          )
        );
      }
      if (next.limit !== limit) {
        next.limit = limit;
        changed = true;
      }
      return finish(next, changed, now, () => success(toBucketSnapshot(next)));
    });
  }

  /**
   * Atomically reserve capacity for one request.
   *
   * @param {import("./index.js").ReserveInput} input
   * @returns {Promise<import("./index.js").LeaseResult>}
   */
  async reserve(input) {
    const bucket = bucketKey(input?.bucket);
    const requestKey = boundedIdentifier(input?.requestKey, "requestKey", 256);
    const fingerprint = boundedSecret(input?.fingerprint, "fingerprint", 4096);
    const tokens = positiveSafeInteger(input?.tokens, "tokens");
    const ttlMs = positiveSafeInteger(
      input?.ttlMs ?? this.#defaultTtlMs,
      "ttlMs"
    );
    if (ttlMs > this.#maxTtlMs) {
      throw new TokenLeaseError(
        "invalid_input",
        "ttlMs exceeds the configured maximum.",
        { ttlMs, maxTtlMs: this.#maxTtlMs }
      );
    }

    const requestHash = sha256(JSON.stringify([bucket, requestKey]));
    const fingerprintHash = sha256(
      JSON.stringify([bucket, tokens, ttlMs, fingerprint])
    );
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure(
          "bucket_not_found",
          "Bucket does not exist.",
          { bucket }
        );
      }
      if (!Number.isSafeInteger(now + ttlMs)) {
        throw new TokenLeaseError(
          "invalid_input",
          "Lease expiration would exceed the safe timestamp range."
        );
      }

      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      let changed = expired.length > 0;
      const existingRequest = ownValue(next.requests, requestHash);

      if (existingRequest !== undefined) {
        const existingLease =
          /** @type {import("./index.js").StoredLease} */ (
            ownValue(next.leases, existingRequest.leaseId)
          );
        if (existingRequest.fingerprintHash !== fingerprintHash) {
          return finish(
            next,
            changed,
            now,
            () => failure(
              "idempotency_conflict",
              "requestKey was already used with different reservation inputs."
            )
          );
        }
        return finish(
          next,
          changed,
          now,
          () => success(resultWithLease(next, existingLease))
        );
      }

      if (Object.keys(next.leases).length >= this.#maxLeasesPerBucket) {
        return finish(
          next,
          changed,
          now,
          () => failure(
            "bucket_record_limit",
            "Bucket reached its retained lease record limit.",
            { maxLeasesPerBucket: this.#maxLeasesPerBucket }
          )
        );
      }
      const available = next.limit - next.usedTokens - next.reservedTokens;
      if (tokens > available) {
        return finish(
          next,
          changed,
          now,
          () => failure("budget_exceeded", "Requested tokens exceed available capacity.", {
            requestedTokens: tokens,
            availableTokens: available,
          })
        );
      }
      const leaseId = leaseIdentifier(this.#idFactory());
      if (Object.hasOwn(next.leases, leaseId)) {
        return finish(
          next,
          changed,
          now,
          () => failure("lease_id_collision", "New lease id already exists.")
        );
      }

      /** @type {import("./index.js").StoredLease} */
      const lease = {
        id: leaseId,
        requestHash,
        fingerprintHash,
        state: "reserved",
        reservedTokens: tokens,
        actualTokens: null,
        createdAt: now,
        expiresAt: now + ttlMs,
        settledAt: null,
      };
      setOwnValue(next.leases, lease.id, lease);
      setOwnValue(next.requests, requestHash, {
        leaseId: lease.id,
        fingerprintHash,
      });
      next.reservedTokens += tokens;
      changed = true;

      return finish(
        next,
        changed,
        now,
        () => success(resultWithLease(next, lease))
      );
    });
  }

  /**
   * Settle a reserved lease with actual usage.
   *
   * @param {import("./index.js").CommitInput} input
   * @returns {Promise<import("./index.js").LeaseResult>}
   */
  async commit(input) {
    const bucket = bucketKey(input?.bucket);
    const leaseId = leaseIdentifier(input?.leaseId);
    const actualTokens = counter(input?.actualTokens, "actualTokens");
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure(
          "bucket_not_found",
          "Bucket does not exist.",
          { bucket }
        );
      }
      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      let changed = expired.length > 0;
      const lease = ownValue(next.leases, leaseId);

      if (lease === undefined) {
        return finish(
          next,
          changed,
          now,
          () => failure("lease_not_found", "Lease does not exist.", { leaseId })
        );
      }
      if (lease.state === "committed") {
        if (lease.actualTokens !== actualTokens) {
          return finish(
            next,
            changed,
            now,
            () => failure(
              "commit_conflict",
              "Lease was already committed with different actual usage.",
              { actualTokens: lease.actualTokens }
            )
          );
        }
        return finish(
          next,
          changed,
          now,
          () => success(resultWithLease(next, lease))
        );
      }
      if (lease.state === "expired") {
        return finish(
          next,
          changed,
          now,
          () => failure("lease_expired", "Lease expired before it was committed.", {
            leaseId,
          })
        );
      }
      if (lease.state === "released") {
        return finish(
          next,
          changed,
          now,
          () => failure("lease_released", "Released lease cannot be committed.", {
            leaseId,
          })
        );
      }

      const otherReserved = next.reservedTokens - lease.reservedTokens;
      const maximumCommit = next.limit - next.usedTokens - otherReserved;
      if (actualTokens > maximumCommit) {
        return finish(
          next,
          changed,
          now,
          () => failure(
            "commit_exceeds_budget",
            "Actual usage cannot be committed without exceeding the bucket limit.",
            {
              actualTokens,
              maximumCommit,
              reservedTokens: lease.reservedTokens,
            }
          )
        );
      }

      next.reservedTokens = otherReserved;
      next.usedTokens += actualTokens;
      lease.state = "committed";
      lease.actualTokens = actualTokens;
      lease.settledAt = now;
      changed = true;

      return finish(
        next,
        changed,
        now,
        () => success(resultWithLease(next, lease))
      );
    });
  }

  /**
   * Keep submitted usage reserved until its charge can be reconciled.
   * @param {import("./index.js").ReleaseInput} input
   * @returns {Promise<import("./index.js").LeaseResult>}
   */
  async markUnresolved(input) {
    const bucket = bucketKey(input?.bucket);
    const leaseId = leaseIdentifier(input?.leaseId);
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure("bucket_not_found", "Bucket does not exist.", { bucket });
      }
      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      const lease = ownValue(next.leases, leaseId);
      if (!lease) {
        return finish(next, expired.length > 0, now, () =>
          failure("lease_not_found", "Lease does not exist.", { leaseId }));
      }
      if (lease.state !== "reserved" && lease.state !== "unresolved") {
        return finish(next, expired.length > 0, now, () =>
          failure(`lease_${lease.state}`, "Settled leases cannot be marked unresolved.", { leaseId }));
      }
      const changed = lease.state === "reserved";
      if (changed) {
        lease.state = "unresolved";
        lease.unresolvedAt = now;
      }
      return finish(next, changed || expired.length > 0, now, () => success(resultWithLease(next, lease)));
    });
  }

  /**
   * Release a reservation. Releasing an already released or expired lease is
   * idempotent; committed usage cannot be released.
   *
   * @param {import("./index.js").ReleaseInput} input
   * @returns {Promise<import("./index.js").LeaseResult>}
   */
  async release(input) {
    const bucket = bucketKey(input?.bucket);
    const leaseId = leaseIdentifier(input?.leaseId);
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure(
          "bucket_not_found",
          "Bucket does not exist.",
          { bucket }
        );
      }
      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      let changed = expired.length > 0;
      const lease = ownValue(next.leases, leaseId);

      if (lease === undefined) {
        return finish(
          next,
          changed,
          now,
          () => failure("lease_not_found", "Lease does not exist.", { leaseId })
        );
      }
      if (lease.state === "committed") {
        return finish(
          next,
          changed,
          now,
          () => failure("lease_committed", "Committed usage cannot be released.", {
            leaseId,
          })
        );
      }
      if (lease.state === "released" || lease.state === "expired") {
        return finish(
          next,
          changed,
          now,
          () => success(resultWithLease(next, lease))
        );
      }

      next.reservedTokens -= lease.reservedTokens;
      lease.state = "released";
      lease.settledAt = now;
      changed = true;
      return finish(
        next,
        changed,
        now,
        () => success(resultWithLease(next, lease))
      );
    });
  }

  /**
   * Expire all leases whose deadline has passed.
   *
   * @param {import("./index.js").BucketInput} input
   * @returns {Promise<import("./index.js").ReapResult>}
   */
  async reapExpired(input) {
    const bucket = bucketKey(input?.bucket);
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure(
          "bucket_not_found",
          "Bucket does not exist.",
          { bucket }
        );
      }
      const next = cloneStoredBucket(current);
      const expiredLeaseIds = expireReservedLeases(next, now);
      return finish(
        next,
        expiredLeaseIds.length > 0,
        now,
        () => success({
          expiredLeaseIds,
          bucket: toBucketSnapshot(next),
        })
      );
    });
  }

  /**
   * Return a current snapshot, expiring stale reservations first.
   *
   * @param {import("./index.js").BucketInput} input
   * @returns {Promise<import("./index.js").BucketSnapshot>}
   */
  async inspect(input) {
    const bucket = bucketKey(input?.bucket);
    return this.#run(bucket, (current, now) => {
      if (current === null) {
        return unchangedFailure(
          "bucket_not_found",
          "Bucket does not exist.",
          { bucket }
        );
      }
      const next = cloneStoredBucket(current);
      const expired = expireReservedLeases(next, now);
      return finish(
        next,
        expired.length > 0,
        now,
        () => success(toBucketSnapshot(next))
      );
    });
  }

  /**
   * @template T
   * @param {string} bucket
   * @param {(current: import("./index.js").StoredBucket | null, now: number) =>
   *   import("./index.js").StoreMutation<import("./index.js").DomainResult<T>>} operation
   * @returns {Promise<T>}
   */
  async #run(bucket, operation) {
    const result = await this.#store.mutate(bucket, (current) => {
      if (current !== null) assertStoredBucket(current, bucket);
      const observedNow = this.#now();
      const now = current === null ? observedNow : Math.max(observedNow, current.updatedAt);
      const mutation = operation(current, now);
      if (mutation.state !== null) {
        assertStoredBucket(mutation.state, bucket);
      }
      return mutation;
    });

    if (!result.ok) {
      throw new TokenLeaseError(
        result.error.code,
        result.error.message,
        result.error.details
      );
    }
    return result.value;
  }

  /**
   * @returns {number}
   */
  #now() {
    const now = this.#clock();
    if (!Number.isSafeInteger(now) || now < 0) {
      throw new TokenLeaseError(
        "invalid_clock",
        "clock must return a non-negative safe integer timestamp."
      );
    }
    return now === 0 ? 0 : now;
  }
}

/**
 * @param {import("./index.js").StoredBucket} state
 * @param {boolean} changed
 * @param {number} now
 * @template T
 * @param {() => import("./index.js").DomainResult<T>} createResult
 * @returns {import("./index.js").StoreMutation<import("./index.js").DomainResult<T>>}
 */
const finish = (state, changed, now, createResult) => {
  if (changed) touchStoredBucket(state, now);
  return { state, changed, result: createResult() };
};

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {import("./index.js").StoreMutation<import("./index.js").DomainResult<never>>}
 */
const unchangedFailure = (code, message, details = {}) => ({
  state: null,
  changed: false,
  result: failure(code, message, details),
});

/**
 * @template T
 * @param {T} value
 * @returns {import("./index.js").DomainSuccess<T>}
 */
const success = (value) => ({ ok: true, value });

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 * @returns {import("./index.js").DomainFailure}
 */
const failure = (code, message, details = {}) => ({
  ok: false,
  error: { code, message, details },
});

/**
 * @param {import("./index.js").StoredBucket} bucket
 * @param {import("./index.js").StoredLease} lease
 * @returns {import("./index.js").LeaseResult}
 */
const resultWithLease = (bucket, lease) => ({
  lease: toLeaseSnapshot(lease),
  bucket: toBucketSnapshot(bucket),
});

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
const counter = (value, field) => {
  if (!Number.isSafeInteger(value) || /** @type {number} */ (value) < 0) {
    throw new TokenLeaseError(
      "invalid_input",
      `${field} must be a non-negative safe integer.`,
      { field }
    );
  }
  const parsed = /** @type {number} */ (value);
  return parsed === 0 ? 0 : parsed;
};

/**
 * Read a dictionary entry without consulting Object.prototype or a custom
 * prototype on persisted input.
 *
 * @template T
 * @param {Record<string, T>} record
 * @param {string} key
 * @returns {T | undefined}
 */
const ownValue = (record, key) =>
  Object.hasOwn(record, key) ? record[key] : undefined;

/**
 * Create an own dictionary entry even if a polluted prototype contains a
 * non-writable property with the same key.
 *
 * @template T
 * @param {Record<string, T>} record
 * @param {string} key
 * @param {T} value
 */
const setOwnValue = (record, key, value) => {
  Object.defineProperty(record, key, {
    value,
    configurable: true,
    enumerable: true,
    writable: true,
  });
};

/**
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
const positiveSafeInteger = (value, field) => {
  const parsed = counter(value, field);
  if (parsed === 0) {
    throw new TokenLeaseError(
      "invalid_input",
      `${field} must be greater than zero.`,
      { field }
    );
  }
  return parsed;
};

/**
 * @param {unknown} value
 * @returns {string}
 */
const bucketKey = (value) => boundedIdentifier(value, "bucket", 200);

/**
 * @param {unknown} value
 * @returns {string}
 */
const leaseIdentifier = (value) => {
  if (
    typeof value !== "string" ||
    !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)
  ) {
    throw new TokenLeaseError(
      "invalid_input",
      "leaseId must contain only letters, numbers, dot, underscore, colon, or hyphen."
    );
  }
  return value;
};

/**
 * @param {unknown} value
 * @param {string} field
 * @param {number} maximumLength
 * @returns {string}
 */
const boundedIdentifier = (value, field, maximumLength) => {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > maximumLength ||
    value.trim() !== value ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new TokenLeaseError(
      "invalid_input",
      `${field} must be a trimmed, non-empty string without control characters.`,
      { field, maximumLength }
    );
  }
  return value;
};

/**
 * Fingerprints are hashed before storage, so their content need not be an
 * identifier. A length bound still prevents accidental unbounded input.
 *
 * @param {unknown} value
 * @param {string} field
 * @param {number} maximumLength
 * @returns {string}
 */
const boundedSecret = (value, field, maximumLength) => {
  if (typeof value !== "string" || value.length === 0 || value.length > maximumLength) {
    throw new TokenLeaseError(
      "invalid_input",
      `${field} must be a non-empty bounded string.`,
      { field, maximumLength }
    );
  }
  return value;
};

/**
 * @param {string} value
 */
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
