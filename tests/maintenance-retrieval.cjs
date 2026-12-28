'use strict'
// Two separate FAISS snapshots with an offline embedding transport.
// These are lexical test vectors. They cannot measure model quality.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { get_encoding } = c('@dqbd/tiktoken')
const Embedding = c('./dist/nodes/embeddings/OpenAIEmbedding/OpenAIEmbedding').nodeClass
const Faiss = c('./dist/nodes/vectorstores/Faiss/Faiss').nodeClass
const DocStore = c('./dist/nodes/vectorstores/DocumentStoreVS/DocStoreVector').nodeClass
const jsonFile = path.join(__dirname, 'fixtures', 'retrieval.json')
const fixture = JSON.parse(fs.readFileSync(jsonFile))
const { cases, corpus, dimensions, topK } = fixture
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const fingerprint = (object) => sha(JSON.stringify(object))
const filenameHash = (file) => sha(fs.readFileSync(file))
const base = '/tmp/.flowise/paired'
const models = ['text-embedding-ada-002', 'text-embedding-3-small']
const subjects = [...new Set(corpus.map((s) => s.subject))]
const meter = []
const manifests = new Map()
const emit = (data) => process.stdout.write('SEARCH ' + JSON.stringify(data) + '\n')
const reserved = new Set(
    'the this that does how and about from give can why need would what which you could should again where with some these were which are for explain calculate relate describe using materials used used both have when between show original under number than'.split(
        ' '
    )
)
function terms(text) {
    return new Set((text.toLowerCase().match(/[a-z]+/g) || []).filter((t) => t.length > 2 && !reserved.has(t)))
}
function encode(text, model) {
    const vector = Array(dimensions).fill(0)
    for (const token of terms(text)) {
        const digest = createHash('sha256')
            .update(model + ' ' + token)
            .digest()
        vector[digest.readUInt32LE(0) % dimensions] += digest[4] % 2 ? 1 : -1
    }
    const magnitude = Math.hypot(...vector) || 1
    return vector.map((n) => n / magnitude)
}
let tokeniser
function tokenCount(text) {
    return tokeniser.encode(text).length
}
const endpoint = 'https://synthetic.invalid/v1'
const auth = 'offline-only'
let calls = 0
global.fetch = async (input, init) => {
    ++calls
    assert.equal(String(input.url || input), endpoint + '/embeddings')
    assert.equal(new Headers(init?.headers || input.headers).get('authorization'), 'Bearer ' + auth)
    const req = JSON.parse(init.body || (await input.clone().text()))
    assert(models.includes(req.model))
    const batch = Array.isArray(req.input)
    const texts = batch ? req.input : [req.input]
    assert.equal(req.encoding_format, 'float')
    const tokens = texts.reduce((n, t) => n + tokenCount(t), 0)
    meter.push({ model: req.model, batch, tokens, items: texts.length })
    const data = texts.map((t, index) => ({ object: 'embedding', index, embedding: encode(t, req.model) }))
    return Response.json({ object: 'list', model: req.model, data, usage: { total_tokens: tokens, prompt_tokens: tokens } })
}
const settings = (model) => ({ modelName: model, basepath: endpoint, openAIApiKey: auth, encodingFormat: 'float', batchSize: '16' })
async function embedding(model) {
    const value = await new Embedding().init({ inputs: settings(model) }, '', {})
    assert.equal(value.model, model)
    value.caller.maxRetries = 0
    return value
}
const files = ['docstore.json', 'faiss.index']
function fileProof(dir) {
    return Object.fromEntries(
        files.map((file) => {
            const name = path.join(dir, file)
            assert(fs.lstatSync(name).isFile())
            return [file, { sha: filenameHash(name), bytes: fs.statSync(name).size }]
        })
    )
}
const available = (docs, subject) => docs.filter((d) => d.subject === subject && d.level === 'lesson')
async function build(model, revision, docs) {
    const embeddingClient = await embedding(model)
    const parts = {}
    for (const subject of subjects) {
        const inputs = available(docs, subject)
        const dir = path.join(base, model + '-' + revision + '-' + subject)
        fs.mkdirSync(dir, { mode: 0o700 })
        const document = inputs.map(({ source, page, text }) => ({
            pageContent: text,
            metadata: { source, subject, page, level: 'lesson', revision }
        }))
        const result = await new Faiss().vectorStoreMethods.upsert({ inputs: { basePath: dir, document, embeddings: embeddingClient } })
        assert.equal(result.numAdded, inputs.length)
        const proof = {
            subject,
            revision,
            model,
            dimensions,
            dir,
            count: inputs.length,
            source: fingerprint(inputs),
            files: fileProof(dir)
        }
        const manifest = path.join(dir, 'manifest.json')
        fs.writeFileSync(manifest, JSON.stringify(proof), { flag: 'wx' })
        manifests.set(dir, filenameHash(manifest))
        parts[subject] = Object.freeze(proof)
    }
    return Object.freeze({ model, revision, parts })
}
function validate(pair, subject, docs) {
    const p = pair.parts[subject]
    const manifest = path.join(p.dir, 'manifest.json')
    assert.equal(filenameHash(manifest), manifests.get(p.dir), 'unknown index')
    assert.deepEqual(JSON.parse(fs.readFileSync(manifest)), p, 'different manifest')
    assert.equal(p.model, pair.model, 'wrong model')
    assert.equal(p.revision, pair.revision, 'wrong revision')
    assert.equal(p.subject, subject, 'wrong course')
    assert.equal(p.source, fingerprint(available(docs, subject)), 'source changed')
    assert.deepEqual(fileProof(p.dir), p.files, 'index changed')
    return p
}
async function open(pair, docs) {
    const loaded = {}
    const embeddings = await embedding(pair.model)
    for (const subject of subjects) {
        const p = validate(pair, subject, docs)
        const store = await new Faiss().init({
            inputs: { basePath: p.dir, embeddings, topK: String(topK) },
            outputs: { output: 'vectorStore' }
        })
        assert.equal(store.index.ntotal(), p.count)
        assert.equal(store.index.getDimension(), dimensions)
        const docsById = new Map(available(docs, subject).map((d) => [d.source, d]))
        const seen = new Set()
        for (const key of Object.values(store._mapping)) {
            const doc = store.docstore.search(key)
            const expected = docsById.get(doc.metadata.source)
            assert(expected && !seen.has(expected.source))
            assert.equal(doc.pageContent, expected.text)
            assert.equal(doc.metadata.page, expected.page)
            assert.equal(doc.metadata.subject, subject)
            assert.equal(doc.metadata.level, 'lesson')
            seen.add(expected.source)
        }
        assert.equal(seen.size, p.count)
        loaded[subject] = { store, embeddings, docsById, p }
    }
    return { pair, loaded }
}

async function throughSelector(view, subject) {
    const item = view.loaded[subject]
    const entity = {
        embeddingConfig: JSON.stringify({ name: 'openAIEmbeddings', config: settings(item.p.model) }),
        vectorStoreConfig: JSON.stringify({ name: 'faiss', config: { basePath: item.p.dir, topK: String(topK) } })
    }
    const components = {
        openAIEmbeddings: { name: 'openAIEmbeddings', filePath: c.resolve('./dist/nodes/embeddings/OpenAIEmbedding/OpenAIEmbedding') },
        faiss: { name: 'faiss', filePath: c.resolve('./dist/nodes/vectorstores/Faiss/Faiss') }
    }
    const api = {
        databaseEntities: { DocumentStore: 'document' },
        componentNodes: components,
        appDataSource: {
            getRepository: (key) => {
                assert.equal(key, 'document')
                return { findOneBy: async ({ id }) => (id === subject ? entity : null) }
            }
        }
    }
    const store = await new DocStore().init({ inputs: { selectedStore: subject }, outputs: { output: 'vectorStore' } }, '', api)
    assert.equal(store.index.ntotal(), item.p.count)
    assert.equal(store.embeddings.model, item.p.model)
    assert.equal(store.index.getDimension(), dimensions)
    assert.equal((await store.similaritySearch(available(corpus, subject)[0].text, 1))[0].metadata.subject, subject)
    assert((await new DocStore().init({ inputs: { selectedStore: 'missing' } }, '', api)).error)
}
const reportCase = ({ id, subject, kind }, model, r) => emit({ id, subject, kind, model, ...r })
async function query(view, example, revision) {
    assert.equal(view.pair.revision, revision, 'stale pointer')
    const { subject, query } = example
    const { store, embeddings, docsById, p } = view.loaded[subject]
    const start = performance.now()
    assert.equal(p.model, embeddings.model)
    const vector = await embeddings.embedQuery(query)
    assert.equal(vector.length, dimensions)
    const now = performance.now()
    const hits = await store.similaritySearchVectorWithScore(vector, topK)
    const nativeUs = (performance.now() - now) * 1000
    const q = terms(query)
    const candidates = []
    for (const [doc] of hits) {
        const { source, page, level } = doc.metadata
        const approved = docsById.get(source)
        assert(approved && approved.page === page && approved.text === doc.pageContent && level === 'lesson')
        assert.equal(doc.metadata.subject, subject)
        assert.equal(doc.metadata.revision, revision)
        const overlap = [...terms(doc.pageContent)].filter((t) => q.has(t)).length
        if (overlap >= 2) candidates.push({ source, page })
    }
    return { candidates, nativeUs, totalUs: (performance.now() - start) * 1000 }
}
function totals(model, from, to) {
    const data = meter.slice(from, to).filter((r) => r.model === model)
    return Object.fromEntries(
        [
            ['documents', true],
            ['queries', false]
        ].map(([category, batch]) => {
            const rows = data.filter((x) => x.batch === batch)
            return [
                category,
                { tokens: rows.reduce((n, r) => n + r.tokens, 0), items: rows.reduce((n, r) => n + r.items, 0), requests: rows.length }
            ]
        })
    )
}
function size(pair) {
    return Object.values(pair.parts).reduce(
        (n, part) =>
            n + Object.values(part.files).reduce((m, file) => m + file.bytes, 0) + fs.statSync(path.join(part.dir, 'manifest.json')).size,
        0
    )
}
async function run() {
    assert.equal(process.env.TT_INDEX_FIXTURE, '1')
    assert.equal(process.env.HOME, '/tmp')
    assert(!process.env.OPENAI_API_KEY && !process.env.POSTHOG_API_KEY)
    assert.equal(filenameHash(jsonFile), '9f6fed4b4fbff3c98290a3a33794a34956e782c65c6012d24bbe726fec8ed1b6')
    assert.equal(cases.length, 100)
    assert.equal(cases.filter((x) => !x.expected).length, 20)
    fs.mkdirSync(base, { recursive: true })
    tokeniser = get_encoding('cl100k_base')
    const pairs = []
    for (const model of models) pairs.push(await build(model, 1, corpus))
    const indexed = meter.length
    const views = await Promise.all(pairs.map((p) => open(p, corpus)))
    for (const view of views) {
        for (const subject of subjects) await throughSelector(view, subject)
        await query(view, cases[0], 1)
    }
    const warm = meter.length
    const scores = []
    for (const [i, item] of cases.entries()) {
        for (const v of i % 2 ? [1, 0] : [0, 1]) {
            const view = views[v]
            const { candidates, nativeUs, totalUs } = await query(view, item, 1)
            const requested = corpus.find((d) => d.source === item.expected)
            const rank = candidates.findIndex((hit) => hit.source === item.expected && hit.page === requested?.page) + 1
            const valid = item.expected ? rank > 0 : !candidates.length
            const citation = item.expected ? rank === 1 : !candidates.length
            const row = { valid, citation, rank, returned: candidates.length, nativeUs, totalUs }
            reportCase(item, view.pair.model, row)
            scores.push(row)
        }
    }
    const measured = meter.length
    for (const [id, model] of models.entries()) {
        const index = totals(model, 0, indexed).documents
        const measuredQueries = totals(model, warm, measured).queries
        assert.equal(index.items, 40)
        assert.equal(measuredQueries.items, 100)
        emit({ model, bytes: size(pairs[id]), index, measuredQueries, dimensions, quality: 'synthetic-vector-contract' })
    }
    // Replay edits to each model in sequence. Old snapshots are never promoted
    // after an erasure or permission change, even for rollback.
    // Demonstrate why the legacy folder needs ownership reconciliation.
    // Overwrite only a new disposable fixture directory, never a paired snapshot.
    const sharedDir = path.join(base, 'unclaimed-synthetic-only')
    const sharedEncoder = await embedding(models[0])
    const storeNode = new Faiss()
    for (const s of ['first', 'second']) {
        await storeNode.vectorStoreMethods.upsert({
            inputs: {
                basePath: sharedDir,
                embeddings: sharedEncoder,
                document: [{ pageContent: 'test chapter ' + s, metadata: { source: s } }]
            }
        })
    }
    const reopened = await storeNode.init({
        inputs: { basePath: sharedDir, embeddings: sharedEncoder, topK: '1' },
        outputs: { output: 'vectorStore' }
    })
    const oldRead = await reopened.similaritySearch('test chapter first', 1)
    assert.equal(oldRead[0].metadata.source, 'second')
    emit({ duplicateDirectoryControl: 'last writer replaces previous contents', onlyDisposableFixtures: true })
    const [oldPair, nextPair] = pairs
    await assert.rejects(open({ ...oldPair, model: models[1] }, corpus), /wrong model/)
    await assert.rejects(build(models[0], 1, corpus), { code: 'EEXIST' })
    const changed = structuredClone(corpus)
    changed[0].text = 'Coastal erosion is faster where rock is easily worn away.'
    changed[1].level = 'staff'
    const removed = changed.splice(2, 1)[0]
    changed.push({ ...changed[0], source: 'Geo-new', page: 10, text: 'Estuary wetlands provide shelter for migratory birds.' })
    const next = await open(await build(models[1], 2, changed), changed)
    await assert.rejects(query(views[0], cases[0], 2), /stale pointer/)
    await assert.rejects(open(oldPair, changed), /source changed/)
    await assert.rejects(open(nextPair, changed), /source changed/)
    const rollback = await open(await build(models[0], 2, changed), changed)
    for (const view of [next, rollback]) {
        const subject = changed[0].subject
        const metadata = view.loaded[subject].docsById
        assert(!metadata.has(changed[1].source))
        assert(!metadata.has(removed.source))
        assert.equal(metadata.get(changed[0].source).text, changed[0].text)
        assert.equal(
            (await query(view, { subject, query: 'Which estuary wetlands shelter migratory birds?' }, 2)).candidates[0].source,
            'Geo-new'
        )
        for (const queryText of [changed[1].text, removed.text])
            assert.equal((await query(view, { subject, query: queryText }, 2)).candidates.length, 0)
    }
    const privateDir = next.pair.parts[subjects[0]].dir
    fs.appendFileSync(path.join(privateDir, 'docstore.json'), ' ')
    await assert.rejects(open(next.pair, changed), /index changed/)
    const failed = scores.filter((r) => !r.valid).length
    const citations = scores.filter((r) => r.citation).length
    emit({
        passed: !failed && citations === 200,
        scheduled: 200,
        failed,
        citations,
        prohibitedOrNegative: 40,
        edit: true,
        add: true,
        revocation: true,
        erasure: true,
        rollbackReplayed: true,
        mismatchedModelDenied: true,
        sharedOwnershipDenied: true,
        changedFileDenied: true,
        providerRequests: 0,
        stubRequests: calls,
        usage: models.map((model) => totals(model, 0, meter.length))
    })
    assert.equal(failed, 0)
    assert.equal(citations, 200)
}
run()
    .catch((e) => {
        process.stderr.write(
            [e.name, e.code, e.message?.slice(0, 120), e.stack?.split('\n').find((l) => l.includes('maintenance-retrieval.cjs'))].join(
                ' '
            ) + '\n'
        )
        process.exitCode = 1
    })
    .finally(() => tokeniser?.free())
