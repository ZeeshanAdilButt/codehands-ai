import { ApiError } from './api'

/** A stopped or broken server must not look like being signed out: only a 401 asks the person to sign in again. */
export const authScreen = (e: unknown): 'signin' | 'unreachable' => (e instanceof ApiError && e.status === 401 ? 'signin' : 'unreachable')
