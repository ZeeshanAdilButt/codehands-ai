/**
 * A guest looks around without an account: one shared user in a workspace of its own that holds sample data only.
 * What a guest can reach is decided in two places: `AccountService` gives the guest this workspace and the lowest role,
 * whatever else someone gave the account, and the guard in front of the API refuses everything that is not reading.
 */
export const GUEST_WORKSPACE = 'guest-sample'
/** `.invalid` never resolves, so no mail reaches it and nobody can own it at an OAuth provider. */
export const GUEST_EMAIL = 'guest@guest.invalid'
/** Who made the sample workspace. A workspace with the same name that a person made is never shown to guests. */
export const GUEST_ACTOR = 'guest-login'
/** A visit ends after this long, used or not. */
export const GUEST_VISIT_MS = 2 * 60 * 60 * 1000
