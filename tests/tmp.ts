import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** A fresh folder for one test. Remove it with `removeDir` after every handle on it is closed. */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * Removes a test folder. On Windows a virus scanner or the search indexer can hold a freshly written file for
 * a moment and `rm` then fails with EBUSY or EPERM; retry for a few seconds. A folder that still cannot be
 * removed is left behind and reported, but never fails the test: the test is about the product, not the OS.
 */
export async function removeDir(dir: string): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 })
  } catch (e) {
    console.warn(`could not remove ${dir}: ${(e as Error).message}`)
  }
}
