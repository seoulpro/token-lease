import { TokenLeaseError } from "./errors.js";

export const STATE_SCHEMA_VERSION = 1;

const HASH_PATTERN = /^[a-f0-9]{64}$/;
const LEASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const LEASE_STATES = new Set(["reserved", "unresolved", "committed", "released", "expired"]);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
const isRecord = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * @param {unknown} value
 * @param {string} field
 */
const assertCounter = (value, field) => {
  if (
    !Number.isSafeInteger(value) ||
    /** @type {number} */ (value) < 0 ||
    Object.is(value, -0)
  ) {
    throw corruptState(`${field} must be a non-negative safe integer.`);
  }
};

/**
 * @param {unknown} value
 * @param {string} field
 */
const assertPositiveCounter = (value, field) => {
  assertCounter(value, field);
  if (value === 0) {
    throw corruptState(`${field} must be greater than zero.`);
  }
};

/**
 * @param {unknown} value
 * @param {string} field
 */
const assertTimestamp = (value, field) => {
  assertCounter(value, field);
};

/**
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
const corruptState = (message, details = {}) =>
  new TokenLeaseError("state_corrupt", message, details);

/**
 * @param {unknown} value
 * @param {string} field
 */
const assertHash = (value, field) => {
  if (typeof value !== "string" || !HASH_PATTERN.test(value)) {
    throw corruptState(`${field} must be a lowercase SHA-256 digest.`);
  }
};

/**
 * Validate a persisted bucket before it participates in an allocation decision.
 *
 * @param {unknown} value
 * @param {string} [expectedBucket]
 * @returns {asserts value is import("./index.js").StoredBucket}
 */
export function assertStoredBucket(value, expectedBucket) {
  if (!isRecord(value)) {
    throw corruptState("Stored bucket must be an object.");
  }

  if (value.schemaVersion !== STATE_SCHEMA_VERSION) {
    throw corruptState("Stored bucket uses an unsupported schema version.", {
      schemaVersion: value.schemaVersion,
    });
  }
  if (typeof value.bucket !== "string" || value.bucket.length === 0) {
    throw corruptState("Stored bucket is missing its key.");
  }
  if (expectedBucket !== undefined && value.bucket !== expectedBucket) {
    throw corruptState("Stored bucket key does not match the requested key.", {
      expectedBucket,
      actualBucket: value.bucket,
    });
  }

  assertCounter(value.limit, "limit");
  assertCounter(value.usedTokens, "usedTokens");
  assertCounter(value.reservedTokens, "reservedTokens");
  assertCounter(value.revision, "revision");
  assertTimestamp(value.createdAt, "createdAt");
  assertTimestamp(value.updatedAt, "updatedAt");

  if (/** @type {number} */ (value.revision) < 1) {
    throw corruptState("revision must be at least 1.");
  }
  if (/** @type {number} */ (value.updatedAt) < /** @type {number} */ (value.createdAt)) {
    throw corruptState("updatedAt cannot precede createdAt.");
  }
  if (!isRecord(value.leases) || !isRecord(value.requests)) {
    throw corruptState("Stored bucket must contain lease and request indexes.");
  }

  let computedUsed = 0;
  let computedReserved = 0;
  const leases = /** @type {Record<string, unknown>} */ (value.leases);
  const requests = /** @type {Record<string, unknown>} */ (value.requests);

  for (const [leaseId, rawLease] of Object.entries(leases)) {
    if (!isRecord(rawLease) || rawLease.id !== leaseId) {
      throw corruptState("Lease index key and lease id must match.", { leaseId });
    }
    if (!LEASE_ID_PATTERN.test(leaseId)) {
      throw corruptState("Stored lease id is invalid.", { leaseId });
    }
    assertHash(rawLease.requestHash, `leases.${leaseId}.requestHash`);
    assertHash(rawLease.fingerprintHash, `leases.${leaseId}.fingerprintHash`);
    if (typeof rawLease.state !== "string" || !LEASE_STATES.has(rawLease.state)) {
      throw corruptState("Stored lease has an invalid state.", { leaseId });
    }
    assertPositiveCounter(
      rawLease.reservedTokens,
      `leases.${leaseId}.reservedTokens`
    );
    assertTimestamp(rawLease.createdAt, `leases.${leaseId}.createdAt`);
    assertTimestamp(rawLease.expiresAt, `leases.${leaseId}.expiresAt`);
    if (
      /** @type {number} */ (rawLease.createdAt) <
        /** @type {number} */ (value.createdAt) ||
      /** @type {number} */ (rawLease.createdAt) >
        /** @type {number} */ (value.updatedAt)
    ) {
      throw corruptState(
        "Lease creation must fall within the bucket timeline.",
        { leaseId }
      );
    }
    if (
      /** @type {number} */ (rawLease.expiresAt) <=
      /** @type {number} */ (rawLease.createdAt)
    ) {
      throw corruptState("Lease expiration must follow creation.", { leaseId });
    }

    const unresolvedAt = rawLease.unresolvedAt;
    if (unresolvedAt !== undefined || rawLease.state === "unresolved") {
      assertTimestamp(unresolvedAt, `leases.${leaseId}.unresolvedAt`);
      const marked = /** @type {number} */ (unresolvedAt);
      if (rawLease.state === "reserved" || rawLease.state === "expired" ||
          marked < /** @type {number} */ (rawLease.createdAt) ||
          marked >= /** @type {number} */ (rawLease.expiresAt) ||
          marked > /** @type {number} */ (value.updatedAt)) {
        throw corruptState("Invalid unresolved lease timeline.", { leaseId });
      }
    }

    if (rawLease.state === "reserved" || rawLease.state === "unresolved") {
      if (rawLease.actualTokens !== null || rawLease.settledAt !== null) {
        throw corruptState("An outstanding lease cannot have settlement fields.", { leaseId });
      }
      if (
        rawLease.state === "reserved" &&
        /** @type {number} */ (rawLease.expiresAt) <=
        /** @type {number} */ (value.updatedAt)
      ) {
        throw corruptState(
          "A reserved lease must expire after the bucket's last update.",
          { leaseId }
        );
      }
      computedReserved += /** @type {number} */ (rawLease.reservedTokens);
    } else {
      assertTimestamp(rawLease.settledAt, `leases.${leaseId}.settledAt`);
      if (
        /** @type {number} */ (rawLease.settledAt) <
        /** @type {number} */ (unresolvedAt ?? rawLease.createdAt)
      ) {
        throw corruptState("Lease settlement cannot precede its last transition.", { leaseId });
      }
      if (
        /** @type {number} */ (rawLease.settledAt) >
        /** @type {number} */ (value.updatedAt)
      ) {
        throw corruptState(
          "Lease settlement cannot follow the bucket's last update.",
          { leaseId }
        );
      }
      if (rawLease.state === "committed") {
        assertCounter(rawLease.actualTokens, `leases.${leaseId}.actualTokens`);
        computedUsed += /** @type {number} */ (rawLease.actualTokens);
      } else if (rawLease.actualTokens !== null) {
        throw corruptState("A non-committed lease cannot contain actual usage.", { leaseId });
      }
      if (
        rawLease.state === "expired" &&
        /** @type {number} */ (rawLease.settledAt) <
          /** @type {number} */ (rawLease.expiresAt)
      ) {
        throw corruptState(
          "An expired lease cannot settle before its expiration.",
          { leaseId }
        );
      }
      if (
        rawLease.state !== "expired" && unresolvedAt === undefined &&
        /** @type {number} */ (rawLease.settledAt) >=
          /** @type {number} */ (rawLease.expiresAt)
      ) {
        throw corruptState(
          "A committed or released lease must settle before expiration.",
          { leaseId }
        );
      }
    }

    const request = Object.hasOwn(
      requests,
      /** @type {string} */ (rawLease.requestHash)
    )
      ? requests[/** @type {string} */ (rawLease.requestHash)]
      : undefined;
    if (
      !isRecord(request) ||
      request.leaseId !== leaseId ||
      request.fingerprintHash !== rawLease.fingerprintHash
    ) {
      throw corruptState("Lease request index is missing or inconsistent.", { leaseId });
    }
  }

  if (Object.keys(leases).length !== Object.keys(requests).length) {
    throw corruptState("Lease and request indexes must contain the same number of records.");
  }

  if (computedUsed !== value.usedTokens || computedReserved !== value.reservedTokens) {
    throw corruptState("Stored counters do not match the lease records.", {
      computedUsed,
      computedReserved,
      storedUsed: value.usedTokens,
      storedReserved: value.reservedTokens,
    });
  }
  if (computedUsed + computedReserved > /** @type {number} */ (value.limit)) {
    throw corruptState("Stored allocations exceed the bucket limit.");
  }
}

/**
 * @param {string} bucket
 * @param {number} limit
 * @param {number} now
 * @returns {import("./index.js").StoredBucket}
 */
export const createStoredBucket = (bucket, limit, now) => ({
  schemaVersion: STATE_SCHEMA_VERSION,
  bucket,
  limit,
  usedTokens: 0,
  reservedTokens: 0,
  revision: 1,
  createdAt: now,
  updatedAt: now,
  leases: {},
  requests: {},
});

/**
 * @param {import("./index.js").StoredBucket} bucket
 * @returns {import("./index.js").StoredBucket}
 */
export const cloneStoredBucket = (bucket) => structuredClone(bucket);

/**
 * @param {import("./index.js").StoredBucket} bucket
 * @param {number} now
 * @returns {string[]}
 */
export const expireReservedLeases = (bucket, now) => {
  /** @type {string[]} */
  const expired = [];
  for (const lease of Object.values(bucket.leases)) {
    if (lease.state !== "reserved" || now < lease.expiresAt) continue;
    lease.state = "expired";
    lease.settledAt = now;
    bucket.reservedTokens -= lease.reservedTokens;
    expired.push(lease.id);
  }
  return expired.sort();
};

/**
 * @param {import("./index.js").StoredBucket} bucket
 * @param {number} now
 */
export const touchStoredBucket = (bucket, now) => {
  if (bucket.revision >= Number.MAX_SAFE_INTEGER) {
    throw corruptState("Stored bucket revision is exhausted.");
  }
  bucket.revision += 1;
  bucket.updatedAt = Math.max(bucket.updatedAt, now);
};

/**
 * @param {import("./index.js").StoredLease} lease
 * @returns {import("./index.js").LeaseSnapshot}
 */
export const toLeaseSnapshot = (lease) => ({
  id: lease.id,
  state: lease.state,
  reservedTokens: lease.reservedTokens,
  actualTokens: lease.actualTokens,
  createdAt: lease.createdAt,
  expiresAt: lease.expiresAt,
  ...(lease.unresolvedAt === undefined ? {} : { unresolvedAt: lease.unresolvedAt }),
  settledAt: lease.settledAt,
});

/**
 * @param {import("./index.js").StoredBucket} bucket
 * @returns {import("./index.js").BucketSnapshot}
 */
export const toBucketSnapshot = (bucket) => ({
  bucket: bucket.bucket,
  limit: bucket.limit,
  usedTokens: bucket.usedTokens,
  reservedTokens: bucket.reservedTokens,
  availableTokens: bucket.limit - bucket.usedTokens - bucket.reservedTokens,
  revision: bucket.revision,
  createdAt: bucket.createdAt,
  updatedAt: bucket.updatedAt,
  leases: Object.values(bucket.leases)
    .sort(
      (left, right) =>
        left.createdAt - right.createdAt ||
        (left.id < right.id ? -1 : 1)
    )
    .map(toLeaseSnapshot),
});
