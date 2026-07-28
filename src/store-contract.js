import { TokenLeaseError } from "./errors.js";

/**
 * @param {unknown} value
 * @returns {asserts value is import("./index.js").StoreMutation<unknown>}
 */
export function assertStoreMutation(value) {
  if (
    value === null ||
    typeof value !== "object" ||
    !("changed" in value) ||
    typeof value.changed !== "boolean" ||
    !("state" in value) ||
    (value.state !== null && typeof value.state !== "object") ||
    Array.isArray(value.state) ||
    !("result" in value) ||
    (value.changed && value.state === null)
  ) {
    throw new TokenLeaseError(
      "store_contract_violation",
      "Store mutation callback returned an invalid result."
    );
  }
}

/**
 * @param {import("./index.js").StoredBucket | null} current
 * @param {import("./index.js").StoredBucket} next
 */
export function assertRevisionTransition(current, next) {
  const expectedRevision =
    current === null ? 1 : current.revision + 1;
  if (
    !Number.isSafeInteger(expectedRevision) ||
    next.revision !== expectedRevision
  ) {
    throw new TokenLeaseError(
      "store_contract_violation",
      "A changed store mutation must advance the revision by exactly one.",
      {
        currentRevision: current?.revision ?? null,
        nextRevision: next.revision,
      }
    );
  }
}
