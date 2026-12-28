import fs from 'node:fs/promises'
import path from 'node:path'

const names = ['faiss.index', 'docstore.json'] as const
const lock = '.flowise-publishing'
type IndexStatus = 'unavailable' | 'busy' | 'invalid' | 'recovery required'

export class FaissStoreError extends Error {
    constructor(public readonly status: IndexStatus) {
        super('FAISS index ' + status)
        this.name = 'FaissStoreError'
    }
}

async function stat(file: string) {
    try {
        return await fs.lstat(file, { bigint: true })
    } catch (e) {
        if (e.code === 'ENOENT') return undefined
        throw e
    }
}

async function snapshot(dir: string) {
    const files = await Promise.all(names.map((name) => stat(path.join(dir, name))))
    if (files.every((file) => !file)) return undefined
    return files
        .map((file) => {
            if (!file?.isFile() || !file.size) throw new FaissStoreError('invalid')
            return [file.dev, file.ino, file.size, file.mtimeNs].join('/')
        })
        .join(':')
}

async function readable(dir: string) {
    if (await stat(path.join(dir, lock))) throw new FaissStoreError('busy')
    const revision = await snapshot(dir)
    if (!revision) throw new FaissStoreError('unavailable')
    return revision
}

// Both files are required. Never combine labels from one publication with the other one's vectors.
export async function readSnapshot(dir: string) {
    try {
        const { IndexFlatL2 } = await import('faiss-node')
        const revision = await readable(dir)
        const json = await fs.readFile(path.join(dir, names[1]), 'utf8')
        const index = IndexFlatL2.read(path.join(dir, names[0]))
        if ((await readable(dir)) !== revision) throw new FaissStoreError('busy')
        return { index, json }
    } catch (error) {
        if (error instanceof FaissStoreError) throw error
        throw new FaissStoreError('unavailable')
    }
}

async function release(work: string) {
    try {
        await fs.rm(work, { recursive: true })
    } catch {
        throw new FaissStoreError('recovery required')
    }
}

// Acquire a directory exclusively on the same volume. Leave an interrupted publication locked
// for recovery. A failed rename must never expose a half-replaced pair to a reader.
export async function writeSnapshot(dir: string, serialize: (file: string) => string) {
    const work = path.join(dir, lock)
    try {
        await fs.mkdir(dir, { recursive: true })
        await fs.mkdir(work, { mode: 0o700 })
    } catch (error) {
        throw new FaissStoreError(error.code === 'EEXIST' ? 'busy' : 'unavailable')
    }
    const installed: string[] = []
    let keepLock = false
    let original: string | undefined
    try {
        original = await snapshot(dir)
        const json = serialize(path.join(work, names[0]))
        await fs.writeFile(path.join(work, names[1]), json, { flag: 'wx', mode: 0o600 })
        if (!(await snapshot(work))) throw new FaissStoreError('invalid')
        if (original) {
            for (const name of names) await fs.link(path.join(dir, name), path.join(work, 'previous-' + name))
        }
        if ((await snapshot(dir)) !== original) throw new FaissStoreError('busy')
        for (const name of names) {
            await fs.rename(path.join(work, name), path.join(dir, name))
            installed.push(name)
        }
    } catch (error) {
        try {
            for (const name of installed) {
                if (original) await fs.rename(path.join(work, 'previous-' + name), path.join(dir, name))
                else await fs.rename(path.join(dir, name), path.join(work, name))
            }
        } catch {
            keepLock = true
            throw new FaissStoreError('recovery required')
        }
        if (error instanceof FaissStoreError) throw error
        throw new FaissStoreError('unavailable')
    } finally {
        if (!keepLock) await release(work)
    }
}
