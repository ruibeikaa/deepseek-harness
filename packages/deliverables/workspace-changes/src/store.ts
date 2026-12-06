/**
 * Temporary storage one plugin instance owns: a Host directory named after the
 * process, holding one snapshot object store per repository that every Session
 * in that repository shares, and one scratch directory per Session.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

/** Name prefix of a Host directory; the owning process id and a random part follow it. */
const HOST_PREFIX = 'dsh-workspace-changes-host-'
const HOST_NAME = /^dsh-workspace-changes-host-(\d+)-/

/** Whether a process with this id exists; a process this user may not signal still exists. */
function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error: unknown) {
    return (error as { code?: unknown }).code === 'EPERM'
  }
}

/**
 * Remove the Host directories whose owning process has exited. A Host that is
 * killed never runs its disposal, so its directory, snapshot objects included,
 * stays behind until a later Host removes it here.
 * @param tempRoot - directory holding Host directories.
 * @param exists - process liveness probe.
 * @returns the removed directory names.
 */
export async function removeExitedHosts(tempRoot: string, exists: (pid: number) => boolean = processExists): Promise<string[]> {
  const removed: string[] = []
  for (const name of await readdir(tempRoot)) {
    const match = HOST_NAME.exec(name)
    if (match === null) continue
    const pid = Number(match[1])
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid || exists(pid)) continue
    await rm(join(tempRoot, name), { recursive: true, force: true })
    removed.push(name)
  }
  return removed
}

/**
 * Remove git's temporary files from an object directory: `tmp_*` files at its
 * top, in its two-hex fan-out directories, and in `pack`. Callers hold the
 * store's write turn, so no live git command owns one of them.
 * @param objects - an object directory.
 */
async function removeTemporaryFiles(objects: string): Promise<void> {
  const sweep = async (directory: string, top: boolean): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (top && (/^[0-9a-f]{2}$/.test(entry.name) || entry.name === 'pack')) await sweep(path, false)
      } else if (entry.name.startsWith('tmp_')) {
        await rm(path, { force: true })
      }
    }
  }
  await sweep(objects, true)
}

/** Directories one repository's snapshots use. */
export interface SnapshotStorage {
  /** The Host directory holding every directory below; a snapshot of a work tree that contains it skips it. */
  root: string
  /** The Session's scratch directory for snapshot indexes and captured copies. */
  scratch: string
  /** The repository's object store, shared by every Session of this Host that snapshots it. */
  objects: string
}

/**
 * The Host directory of one plugin instance. Snapshot objects are content
 * addressed, so Sessions that snapshot the same repository write each file
 * version once into its shared object store; each Session keeps its own
 * scratch directory for indexes and captured copies, removed with the Session.
 * Object stores stay until {@link dispose}.
 */
export class SnapshotStore {
  private directory: Promise<string> | undefined
  private readonly objectStores = new Map<string, Promise<string>>()
  /** The last queued write of each object store; the next write starts after it settles. */
  private readonly writers = new Map<string, Promise<void>>()

  /**
   * @param tempRoot - directory that receives the Host directory.
   */
  constructor(private readonly tempRoot: string) {}

  /**
   * The Host directory, named after this process and created on first use.
   * @returns the directory.
   */
  root(): Promise<string> {
    this.directory ??= mkdtemp(join(this.tempRoot, `${HOST_PREFIX}${process.pid}-`))
    return this.directory
  }

  /**
   * Create a scratch directory for one Session.
   * @returns the new directory.
   */
  async sessionScratch(): Promise<string> {
    return mkdtemp(join(await this.root(), 'session-'))
  }

  /**
   * The object store of one repository, created on first use.
   * @param gitDir - the repository's absolute git directory, as git reports it.
   * @returns the object directory.
   */
  objects(gitDir: string): Promise<string> {
    let objects = this.objectStores.get(gitDir)
    if (objects === undefined) {
      const name = `objects-${createHash('sha1').update(gitDir).digest('hex').slice(0, 16)}`
      objects = this.root().then(async (root) => {
        const directory = join(root, name)
        await mkdir(directory, { recursive: true })
        return directory
      })
      this.objectStores.set(gitDir, objects)
    }
    return objects
  }

  /**
   * Run one write into an object store after every earlier write into it has
   * settled. Only this store's writes run git commands that create objects
   * there, so while one runs no other git command of this Host writes the
   * store, and the temporary files a terminated command left behind are
   * removed before and after it: a command killed at its timeout leaves
   * nothing once its write settles.
   * @param objects - an object directory from {@link objects}.
   * @param write - the snapshot that writes objects; its git commands have exited when it settles.
   * @returns the write's result.
   */
  async writeExclusively<T>(objects: string, write: () => Promise<T>): Promise<T> {
    const previous = this.writers.get(objects) ?? Promise.resolve()
    let release!: () => void
    const turn = new Promise<void>((resolve) => { release = resolve })
    const mine = previous.then(() => turn)
    this.writers.set(objects, mine)
    await previous
    try {
      await removeTemporaryFiles(objects)
      return await write()
    } finally {
      try {
        await removeTemporaryFiles(objects)
      } finally {
        release()
        if (this.writers.get(objects) === mine) this.writers.delete(objects)
      }
    }
  }

  /**
   * Remove the Host directory with every object store and remaining scratch directory.
   * @returns once the directory is gone.
   */
  async dispose(): Promise<void> {
    const directory = this.directory
    this.directory = undefined
    this.objectStores.clear()
    this.writers.clear()
    // Windows refuses to remove a directory while another handle on it closes; retries cover that window.
    if (directory !== undefined) await rm(await directory, { recursive: true, force: true, maxRetries: 3 })
  }
}
