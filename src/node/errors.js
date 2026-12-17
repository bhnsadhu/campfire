// @ts-check

/** A problem the user can fix: shown as a plain message, never a stack trace. */
export class UserError extends Error {
  /** @param {string} message @param {number} [code] exit code for the CLI */
  constructor(message, code = 2) {
    super(message);
    this.name = 'UserError';
    this.exitCode = code;
  }
}
