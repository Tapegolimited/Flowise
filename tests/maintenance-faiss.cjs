'use strict'
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createRequire } = require('node:module')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { Document } = c('@langchain/core/documents')
const Legacy = c('@langchain/community/vectorstores/faiss').FaissStore
const subject = c('./dist/nodes/vectorstores/Faiss/Faiss').nodeClass

const fixture = [
    ['slope', [1, 0, 0]],
    ['coast', [0, 1, 0]],
    ['stem', [0, 0, 1]],
    ['data', [1, 1, 1]]
]
const docs = fixture.map(([pageContent], i) => new Document({ pageContent, metadata: { section: i, topic: { label: 'π' } } }))
const vector = (s) => fixture.find(([name]) => name === s)[1]
const embeddings = { embedQuery: async (s) => vector(s), embedDocuments: async (batch) => batch.map(vector) }
function directory(ctx) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'owned-faiss-'))
    ctx.after(() => fs.rmSync(folder, { recursive: true, force: true }))
    return folder
}

test('FAISS graph type names remain stable', () => {
    const node = new subject()
    assert.deepEqual(
        node.outputs.map(({ baseClasses }) => baseClasses),
        [
            ['Faiss', 'VectorStoreRetriever', 'BaseRetriever'],
            ['Faiss', 'SaveableVectorStore', 'VectorStore']
        ]
    )
})

function interchange(label, Writer, Reader) {
    test(label + ' reads the same IDs, nested metadata, rankings and L2 distances', async (ctx) => {
        const dir = directory(ctx)
        const writer = await Writer.fromDocuments(docs.slice(0, 3), embeddings)
        const [id] = await writer.addDocuments([docs[3]], { ids: ['synthetic-four'] })
        assert.equal(id, 'synthetic-four')
        await writer.save(dir)
        assert.deepEqual(fs.readdirSync(dir).sort(), ['docstore.json', 'faiss.index'])
        const reader = await Reader.load(dir, embeddings)
        assert.deepEqual(reader.getMapping(), writer.getMapping())
        assert.deepEqual(reader._mapping, writer._mapping)
        assert.equal(reader.docstore.search(reader._mapping[1]).pageContent, 'coast')
        assert.equal(reader.index.ntotal(), 4)
        const hits = await reader.similaritySearchWithScore('coast', 4)
        assert.deepEqual(
            hits.map(([doc, score]) => [doc.pageContent, score]),
            [
                ['coast', 0],
                ['slope', 2],
                ['stem', 2],
                ['data', 2]
            ]
        )
        assert.deepEqual(hits[0][0].metadata, docs[1].metadata)
        const asTool = reader.asRetriever(1)
        const viaRetriever = await asTool.invoke('stem')
        assert.equal(viaRetriever[0].pageContent, 'stem')
        await reader.delete({ ids: [writer.getMapping()[0], id] })
        await reader.save(dir)
        const rollback = await Writer.load(dir, embeddings)
        assert.equal(rollback.index.ntotal(), 2)
        assert.deepEqual(
            (await rollback.similaritySearch('coast', 2)).map((x) => x.pageContent),
            ['coast', 'stem']
        )
        assert.deepEqual(fs.readdirSync(dir).sort(), ['docstore.json', 'faiss.index'])
    })
}
interchange('original JS writer and reader', Legacy, Legacy)
const { FaissStore: Candidate } = c('./dist/src/faissStore')
interchange('original to candidate', Legacy, Candidate)
interchange('candidate to original', Candidate, Legacy)
interchange('candidate to candidate', Candidate, Candidate)

const { FaissStoreError } = c('./dist/src/faissSnapshot')
const problem = (status) => (e) => e instanceof FaissStoreError && e.status === status
const names = ['faiss.index', 'docstore.json']
const snapshot = (dir) => names.map((name) => fs.readFileSync(path.join(dir, name)))
const lock = '.flowise-publishing'

test('invalid IDs, mismatched counts and dimensions fail before mutating the index', async () => {
    const current = await Candidate.fromDocuments(docs, embeddings)
    for (const vectors of [
        [],
        [[1]],
        [[0, 1, NaN]],
        [
            [1, 0, 0],
            [1, 1]
        ],
        [[0, 0, Infinity]]
    ]) {
        const rows = vectors.length === 2 ? docs.slice(0, 2) : docs.slice(0, 1)
        await assert.rejects(current.addVectors(vectors, rows), problem('invalid'))
    }
    const sparse = [1, 0, 0]
    delete sparse[1]
    await assert.rejects(current.similaritySearchVectorWithScore(sparse, 1), problem('invalid'))
    const first = current.getMapping()[0]
    for (const ids of [[first], [], ['same', 'same'], ['']]) {
        await assert.rejects(current.addDocuments(docs.slice(0, Math.max(1, ids.length)), { ids }), problem('invalid'))
    }
    await assert.rejects(current.delete({ ids: [first, 'absent'] }), problem('invalid'))
    await assert.rejects(current.similaritySearchVectorWithScore([1], 1), problem('invalid'))
    await assert.rejects(current.similaritySearchVectorWithScore([1, 0, 0], 0.5), problem('invalid'))
    assert.deepEqual(await current.similaritySearch('data', 0), [])
    assert.equal((await current.similaritySearch('data', 6)).length, 4)
    assert.equal(current.index.ntotal(), 4)
    assert.equal(current.getMapping()[0], first)
})

test('a busy directory rejects reads and overlapping writes and retains both files', async (ctx) => {
    const dir = directory(ctx)
    await assert.rejects(Candidate.load(dir, embeddings), problem('unavailable'))
    const current = await Candidate.fromDocuments(docs, embeddings)
    await current.save(dir)
    const previous = snapshot(dir)
    fs.mkdirSync(path.join(dir, lock))
    await assert.rejects(Candidate.load(dir, embeddings), problem('busy'))
    await assert.rejects(current.save(dir), problem('busy'))
    assert.deepEqual(previous, snapshot(dir))
})

test('missing sidecar and duplicate mapping are never accepted as an existing index', async (ctx) => {
    const dir = directory(ctx)
    const current = await Candidate.fromDocuments(docs, embeddings)
    await current.save(dir)
    const file = path.join(dir, names[1])
    const pair = JSON.parse(fs.readFileSync(file))
    pair[1][1] = pair[1][0]
    fs.writeFileSync(file, JSON.stringify(pair))
    await assert.rejects(Candidate.load(dir, embeddings), problem('invalid'))
    fs.unlinkSync(file)
    await assert.rejects(Candidate.load(dir, embeddings), problem('invalid'))
    await assert.rejects(current.save(dir), problem('invalid'))
})

for (const prior of [true, false]) {
    test('second-file publication failure restores ' + (prior ? 'the prior bytes' : 'the empty directory'), async (ctx) => {
        const dir = directory(ctx)
        if (prior) await (await Legacy.fromDocuments(docs, embeddings)).save(dir)
        const before = prior ? snapshot(dir) : []
        const real = fs.promises.rename
        ctx.mock.method(fs.promises, 'rename', async (from, to) => {
            if (to === path.join(dir, names[1])) throw Error('synthetic disk failure')
            return real(from, to)
        })
        const writer = await Candidate.fromDocuments(docs.slice(1), embeddings)
        await assert.rejects(writer.save(dir), problem('unavailable'))
        assert.deepEqual(fs.readdirSync(dir).sort(), prior ? [...names].sort() : [])
        if (prior) {
            assert.deepEqual(snapshot(dir), before)
            assert.equal((await Legacy.load(dir, embeddings)).index.ntotal(), 4)
        }
    })
}
test('a failed recovery leaves the store locked with both prior files recoverable', async (ctx) => {
    const dir = directory(ctx)
    await (await Legacy.fromDocuments(docs, embeddings)).save(dir)
    const before = snapshot(dir)
    let calls = 0
    const real = fs.promises.rename
    ctx.mock.method(fs.promises, 'rename', async (...args) => {
        if (++calls > 1) throw new Error('synthetic disk failure')
        await real(...args)
    })
    const writer = await Candidate.fromDocuments(docs.slice(1), embeddings)
    await assert.rejects(writer.save(dir), problem('recovery required'))
    await assert.rejects(Candidate.load(dir, embeddings), problem('busy'))
    assert.deepEqual(
        names.map((name) => fs.readFileSync(path.join(dir, lock, 'previous-' + name))),
        before
    )
})
test('concurrent readers reject even a completed replacement during an asynchronous read', async (ctx) => {
    const dir = directory(ctx)
    await (await Candidate.fromDocuments(docs, embeddings)).save(dir)
    const writer = await Candidate.fromDocuments([...docs].reverse(), embeddings)
    const read = fs.promises.readFile
    ctx.mock.method(fs.promises, 'readFile', async (...args) => {
        const bytes = await read(...args)
        if (args[0] === path.join(dir, names[1])) await writer.save(dir)
        return bytes
    })
    await assert.rejects(Candidate.load(dir, embeddings), problem('busy'))
})
