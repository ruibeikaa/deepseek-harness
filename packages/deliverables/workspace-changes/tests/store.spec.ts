/** The Host directory: shared object stores, Session scratch directories, abandoned-write cleanup, and removal of exited Hosts. */
import { spawnSync } from 'node:child_process'
import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { SnapshotStore, removeExitedHosts } from '../src/store.ts'
import { scratchDir } from './support.ts'

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup()
  cleanups.length = 0
})

/** The id of a process that has already exited. */
function exitedPid(): number {
  return spawnSync(process.execPath, ['-e', '']).pid
}

describe('removeExitedHosts', () => {
  it('removes only the Host directories whose process has exited', async () => {
    const tempRoot = await scratchDir('dsh-store-hosts-', cleanups)
    // PID 4 is the Windows System process and PID 1 is init: both exist and refuse this user's signal.
    const privileged = process.platform === 'win32' ? 4 : 1
    const names = [
      `dsh-workspace-changes-host-${exitedPid()}-aaaaaa`,
      `dsh-workspace-changes-host-${process.pid}-bbbbbb`,
      `dsh-workspace-changes-host-${process.ppid}-cccccc`,
      `dsh-workspace-changes-host-${privileged}-dddddd`,
      'dsh-workspace-changes-host-0-eeeeee',
      'dsh-workspace-changes-repo-ffffff',
      'dsh-workspace-changes-gggggg',
    ]
    for (const name of names) await mkdir(join(tempRoot, name))
    expect(await removeExitedHosts(tempRoot)).toEqual([names[0]])
    expect((await readdir(tempRoot)).sort()).toEqual(names.slice(1).sort())
    expect((await removeExitedHosts(tempRoot, () => false)).sort()).toEqual([names[2], names[3]].sort())
  })
})

describe('SnapshotStore', () => {
  it('shares one object store per repository and gives each Session its own scratch directory', async () => {
    const tempRoot = await scratchDir('dsh-store-shared-', cleanups)
    const store = new SnapshotStore(tempRoot)
    await store.dispose()
    expect(await readdir(tempRoot)).toEqual([])
    const first = await store.objects('/repo/a/.git')
    expect(await store.objects('/repo/a/.git')).toBe(first)
    expect(await store.objects('/repo/b/.git')).not.toBe(first)
    const [one, two] = await Promise.all([store.sessionScratch(), store.sessionScratch()])
    expect(one).not.toBe(two)
    const root = await store.root()
    expect(root).toMatch(new RegExp(`dsh-workspace-changes-host-${process.pid}-[^\\\\/]+$`))
    expect((await readdir(root)).map(name => name.split('-')[0]).sort()).toEqual(['objects', 'objects', 'session', 'session'])
    await store.dispose()
    expect(await readdir(tempRoot)).toEqual([])
  })

  it('runs writes into one store one at a time and removes the temporary files a terminated write leaves', async () => {
    const tempRoot = await scratchDir('dsh-store-writes-', cleanups)
    const store = new SnapshotStore(tempRoot)
    cleanups.push(() => store.dispose())
    const objects = await store.objects('/repo/.git')
    const other = await store.objects('/other/.git')
    await mkdir(join(objects, 'ab'))
    await mkdir(join(objects, 'pack'))
    await mkdir(join(objects, 'info'))
    await writeFile(join(objects, 'ab', 'cdef0123'), 'object')
    await writeFile(join(objects, 'info', 'tmp_kept'), 'not an object directory')
    for (const path of [join(objects, 'ab', 'tmp_obj_left'), join(objects, 'tmp_obj_top'), join(objects, 'pack', 'tmp_pack_left')]) {
      await writeFile(path, 'partial')
    }
    const order: string[] = []
    let releaseFirst!: () => void
    const first = store.writeExclusively(objects, async () => {
      order.push('first starts')
      // Everything a terminated earlier command left is gone before the next write starts.
      expect((await readdir(join(objects, 'ab')))).toEqual(['cdef0123'])
      expect(await readdir(join(objects, 'pack'))).toEqual([])
      await new Promise<void>((resolve) => { releaseFirst = resolve })
      // A command killed at its timeout leaves its partial object behind.
      await writeFile(join(objects, 'ab', 'tmp_obj_killed'), 'partial')
      order.push('first ends')
      throw new Error('git add timed out')
    })
    const second = store.writeExclusively(objects, async () => {
      order.push('second starts')
      expect(await readdir(join(objects, 'ab'))).toEqual(['cdef0123'])
      return 'tree'
    })
    // Another repository's store does not wait.
    expect(await store.writeExclusively(other, () => Promise.resolve('elsewhere'))).toBe('elsewhere')
    while ((releaseFirst as (() => void) | undefined) === undefined) await new Promise(resolve => setTimeout(resolve, 10))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(order).toEqual(['first starts'])
    releaseFirst()
    await expect(first).rejects.toThrow('git add timed out')
    expect(await second).toBe('tree')
    expect(order).toEqual(['first starts', 'first ends', 'second starts'])
    expect(await readdir(join(objects, 'ab'))).toEqual(['cdef0123'])
    expect(await readdir(objects)).not.toContain('tmp_obj_top')
    // Only the top, the two-hex fan-out directories, and `pack` hold git's temporary files.
    expect(await readdir(join(objects, 'info'))).toEqual(['tmp_kept'])
  })
})
