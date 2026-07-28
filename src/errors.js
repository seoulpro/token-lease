/**
 * An expected domain or validation failure.
 */
export class TokenLeaseError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = "TokenLeaseError";
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}
