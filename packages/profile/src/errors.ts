/** Error codes of the profile package. */
export type ProfileErrorCode = "PROFILE_IN_USE" | "PROFILE_NOT_FOUND" | "INVALID_ID" | "UNSAFE_PATH" | "SOURCE_NOT_FOUND";

/**
 * Error with a stable code. Messages never contain account data or file contents.
 */
export class ProfileError extends Error {
  /** Stable code. */
  readonly code: ProfileErrorCode;
  constructor(code: ProfileErrorCode, message: string) {
    super(message);
    this.name = "ProfileError";
    this.code = code;
  }
}
