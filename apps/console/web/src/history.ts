/**
 * Undo and redo for the canvas. Each entry knows how to take itself back and how to do itself again; entries can be async
 * (an arrow change is written to the client folder by the server). A new change clears what could have been redone.
 */
export interface Entry {
  label: string
  undo: () => void | Promise<unknown>
  redo: () => void | Promise<unknown>
}

export class UndoStack {
  private done: Entry[] = []
  private undone: Entry[] = []
  private listeners = new Set<() => void>()
  private running = false
  private version = 0

  constructor(private readonly limit = 100) {}

  subscribe = (f: () => void) => {
    this.listeners.add(f)
    return () => void this.listeners.delete(f)
  }
  /** A number that changes whenever the stack does, for useSyncExternalStore. */
  snapshot = () => this.version
  private tell() {
    this.version++
    this.listeners.forEach((f) => f())
  }

  get canUndo() { return this.done.length > 0 && !this.running }
  get canRedo() { return this.undone.length > 0 && !this.running }
  get nextUndo() { return this.done[this.done.length - 1]?.label }
  get nextRedo() { return this.undone[this.undone.length - 1]?.label }

  /** Records a change that has already happened. */
  push(e: Entry) {
    this.done.push(e)
    if (this.done.length > this.limit) this.done.shift()
    this.undone = []
    this.tell()
  }
  clear() {
    this.done = []
    this.undone = []
    this.tell()
  }

  async undo(): Promise<boolean> {
    return this.step(this.done, this.undone, 'undo')
  }
  async redo(): Promise<boolean> {
    return this.step(this.undone, this.done, 'redo')
  }
  private async step(from: Entry[], to: Entry[], how: 'undo' | 'redo') {
    if (this.running || !from.length) return false
    const e = from[from.length - 1]
    this.running = true
    this.tell()
    try {
      await e[how]()
      from.pop()
      to.push(e)
      return true
    } catch {
      // the change could not be taken back (the server refused): leave the entry where it was
      return false
    } finally {
      this.running = false
      this.tell()
    }
  }
}
