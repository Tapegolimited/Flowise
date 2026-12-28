import { randomUUID } from 'node:crypto'
import { SynchronousInMemoryDocstore } from '@langchain/classic/stores/doc/in_memory'
import { Document, type DocumentInterface } from '@langchain/core/documents'
import type { EmbeddingsInterface } from '@langchain/core/embeddings'
import { SaveableVectorStore } from '@langchain/core/vectorstores'
import type { IndexFlatL2 } from 'faiss-node'
import { FaissStoreError, readSnapshot, writeSnapshot } from './faissSnapshot'

type Ids = { ids?: string[] }
const invalid = (): never => {
    throw new FaissStoreError('invalid')
}
const validId = (id: unknown): id is string => typeof id === 'string' && id.length > 0
const validVector = (v: number[], n: number) => {
    if (!Array.isArray(v) || n < 1 || v.length !== n) return false
    // Visit every coordinate, including gaps in a sparse array, before passing values to native code.
    for (let i = 0; i < n; i++) if (!Number.isFinite(v[i])) return false
    return true
}

// Only the JS L2 pair produced by the Flowise node. No provider substitution, foreign formats or untrusted index uploads.
export class FaissStore extends SaveableVectorStore {
    private native?: IndexFlatL2
    private ids: string[] = []
    private store = new SynchronousInMemoryDocstore()

    constructor(embeddings: EmbeddingsInterface) {
        super(embeddings, {})
    }
    _vectorstoreType() {
        return 'faiss'
    }
    get index() {
        return this.native ?? invalid()
    }
    // Some existing callers inspect labels and document references on the returned store.
    get _mapping(): Record<number, string> {
        return this.getMapping()
    }
    get docstore() {
        return this.getDocstore()
    }
    getMapping(): Record<number, string> {
        return { ...this.ids }
    }
    getDocstore() {
        return this.store
    }

    static async fromDocuments(docs: DocumentInterface[], embeddings: EmbeddingsInterface) {
        const db = new FaissStore(embeddings)
        await db.addDocuments(docs)
        return db
    }

    async addDocuments(docs: DocumentInterface[], options?: Ids) {
        const vectors = await this.embeddings.embedDocuments(docs.map((doc) => doc.pageContent))
        return this.addVectors(vectors, docs, options)
    }

    async addVectors(vectors: number[][], docs: DocumentInterface[], options?: Ids) {
        const ids = options?.ids ?? docs.map(() => randomUUID())
        if (vectors.length !== docs.length || ids.length !== docs.length || new Set(ids).size !== ids.length) invalid()
        if (!vectors.length) return []
        const { IndexFlatL2 } = await import('faiss-node')
        const size = this.native?.getDimension() ?? vectors[0]?.length
        for (const [i, id] of ids.entries()) {
            if (!validId(id) || this.store._docs.has(id) || typeof docs[i]?.pageContent !== 'string' || !validVector(vectors[i], size))
                invalid()
        }
        this.native ??= new IndexFlatL2(size)
        for (const [i, id] of ids.entries()) {
            this.index.add(vectors[i])
            this.ids.push(id)
            this.store._docs.set(id, docs[i])
        }
        return ids
    }

    async delete({ ids }: Ids = {}) {
        if (!ids || ids.some((id) => !this.store._docs.has(id))) invalid()
        const remove = new Set(ids)
        const labels = this.ids.flatMap((id, i) => (remove.has(id) ? [i] : []))
        if (!labels.length) return
        if (this.index.removeIds(labels) !== labels.length) invalid()
        for (const id of remove) this.store._docs.delete(id)
        this.ids = this.ids.filter((id) => !remove.has(id))
    }

    async similaritySearchVectorWithScore(query: number[], k: number): Promise<[Document, number][]> {
        if (!validVector(query, this.index.getDimension()) || !Number.isSafeInteger(k) || k < 0) invalid()
        const count = Math.min(k, this.index.ntotal())
        if (!count) return []
        const matches = this.index.search(query, count)
        return matches.labels.map((label, rank) => [this.store.search(this.ids[label]), matches.distances[rank]])
    }

    private checkPair() {
        const count = this.index.ntotal()
        if (count !== this.ids.length || count !== this.store._docs.size || new Set(this.ids).size !== count) invalid()
        for (const id of this.ids) {
            const doc = this.store._docs.get(id)
            if (!validId(id) || typeof doc?.pageContent !== 'string' || !doc.metadata || typeof doc.metadata !== 'object') invalid()
        }
    }

    async save(directory: string) {
        await writeSnapshot(directory, (file) => {
            // Capture labels and vectors in one synchronous turn after the writer has the lock.
            this.checkPair()
            this.index.write(file)
            return JSON.stringify([Array.from(this.store._docs), this.getMapping()])
        })
    }

    static async load(directory: string, embeddings: EmbeddingsInterface) {
        const { index, json } = await readSnapshot(directory)
        try {
            const [entries, mapping] = JSON.parse(json)
            const db = new FaissStore(embeddings)
            db.native = index
            if (!Array.isArray(entries) || entries.length !== index.ntotal() || Object.keys(mapping).length !== entries.length) invalid()
            db.ids = Array.from({ length: entries.length }, (_, i) => mapping[i])
            db.store = new SynchronousInMemoryDocstore(new Map<string, Document>(entries))
            db.checkPair()
            return db
        } catch {
            throw new FaissStoreError('invalid')
        }
    }
}
