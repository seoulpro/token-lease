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
    !("result" in value)
  ) {
    throw new TokenLeaseError(
      "store_contract_violation",
      "Store mutation callback returned an invalid result."
    );
  }
}
