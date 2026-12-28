'use strict'
// Construct genuine SDK objects locally. No cloud project, token or bucket is involved.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const { Writable } = require('node:stream')
const c = createRequire(require.resolve('../packages/components/package.json'))
const s = createRequire(require.resolve('../packages/server/package.json'))
global.fetch = async () => {
    throw new Error('Unexpected network call')
}
c('./dist/src/utils')
test('GCS maps the exact organization path, size and stream error', async () => {
    const Gcs = c('./dist/src/storage/GCSStorageProvider').GCSStorageProvider
    delete process.env.GOOGLE_CLOUD_STORAGE_CREDENTIAL
    delete process.env.GOOGLE_CLOUD_STORAGE_BUCKET_NAME
    assert.throws(() => new Gcs(), /BUCKET_NAME/)
    process.env.GOOGLE_CLOUD_STORAGE_BUCKET_NAME = 'fixture-bucket'
    process.env.GOOGLE_CLOUD_STORAGE_PROJ_ID = 'offline-1'
    const client = new Gcs()
    assert.equal(client.bucket.name, 'fixture-bucket')
    assert.equal(client.getStorageType(), 'gcs')
    assert.equal(typeof client.getMulterStorage().single, 'function')
    const data = Buffer.from('A synthetic text document π')
    const org = randomUUID(),
        graph = randomUUID(),
        chat = randomUUID()
    const key = [org, graph, chat, 'lesson.txt'].join('/')
    assert.equal(client.bucket.file(key).name, key)
    const bucket = new Map()
    let fail = false
    client.bucket = {
        file: (name) => ({
            createWriteStream: (options) => {
                assert.equal(options.contentType, 'text/plain')
                return new Writable({
                    write(chunk, _encoding, cb) {
                        if (fail) return cb(new Error('Synthetic write refused'))
                        bucket.set(name, Buffer.from(chunk))
                        cb()
                    }
                })
            },
            download: async () => {
                if (!bucket.has(name)) throw new Error('missing')
                return [bucket.get(name)]
            }
        }),
        getFiles: async ({ prefix }) => [
            Array.from(bucket)
                .filter(([n]) => n.startsWith(prefix))
                .map(([, v]) => ({ metadata: { size: String(v.length) } }))
        ]
    }
    const response = await client.addSingleFileToStorage('text/plain', data, 'lesson.txt', org, graph, chat)
    assert.equal(response.path, 'FILE-STORAGE::lesson.txt')
    assert.equal(response.totalSize, data.length / 1048576)
    assert.deepEqual(bucket.get(key), data)
    assert.deepEqual(await client.getFileFromStorage('lesson.txt', org, graph, chat), data)
    assert.deepEqual(await client.streamStorageFile(graph, chat, 'lesson.txt', org), data)
    fail = true
    await assert.rejects(client.addSingleFileToStorage('text/plain', Buffer.from('partial'), 'lesson.txt', org, graph, chat), /refused/)
    assert.deepEqual(bucket.get(key), data)
})
test('IBM chat, legacy model and embedding construct without reaching a service', async () => {
    for (const [group, name] of [
        ['chatmodels', 'ChatIBMWatsonx'],
        ['embeddings', 'IBMWatsonxEmbedding'],
        ['llms', 'IBMWatsonx']
    ]) {
        const Node = c('./dist/nodes/' + group + '/' + name + '/' + name).nodeClass
        const model = await new Node().init(
            {
                inputs: {
                    modelName: 'ibm/granite-8b-instruct',
                    serviceUrl: 'https://fixture.invalid',
                    version: '2025-01-01',
                    projectId: randomUUID(),
                    watsonxAIAuthType: 'bearertoken',
                    watsonxAIBearerToken: 'fixture-only',
                    streaming: false,
                    temperature: '0.2'
                }
            },
            '',
            {}
        )
        assert.equal(typeof model[group === 'embeddings' ? 'embedQuery' : 'invoke'], 'function')
    }
})
test('Redis vector node sends typed vector data, reads source metadata and quits', async () => {
    const path = c.resolve('redis')
    const lib = c('redis')
    const prior = require.cache[path].exports
    const events = []
    require.cache[path].exports = {
        ...lib,
        createClient: () => ({
            connect: async () => events.push('connect'),
            quit: async () => events.push('quit'),
            ft: {
                search: async (index, statement, options) => {
                    events.push('search')
                    assert.equal(index, 'fixture')
                    assert.match(statement, /KNN 2 @content_vector/)
                    assert.equal(options.DIALECT, 2)
                    assert.deepEqual(options.PARAMS.vector, Buffer.from(new Float32Array([1, 2]).buffer))
                    return {
                        total: 1,
                        documents: [{ value: { metadata: '{"page":2}', content: 'Synthetic source', vector_score: '0.1' } }]
                    }
                }
            }
        })
    }
    try {
        const Redis = c('./dist/nodes/vectorstores/Redis/Redis').nodeClass
        const store = await new Redis().init(
            {
                inputs: {
                    indexName: 'fixture',
                    topK: '2',
                    redisUrl: 'redis://fixture.invalid',
                    embeddings: { embedQuery: async () => [1, 2] }
                },
                outputs: { output: 'vectorStore' }
            },
            '',
            {}
        )
        const [[doc, score]] = await store.similaritySearchWithScore('fixture', 2)
        assert.equal(doc.pageContent, 'Synthetic source')
        assert.equal(doc.metadata.page, 2)
        assert.equal(score, 0.1)
        assert.deepEqual(events, ['connect', 'search', 'quit'])
    } finally {
        require.cache[path].exports = prior
    }
})
test('Both MCP runtime entry points expose a working adapter constructor', () => {
    for (const res of [c, s]) {
        const fromSdk = createRequire(res.resolve('@modelcontextprotocol/sdk/server/streamableHttp.js'))
        assert.equal(typeof fromSdk('@hono/node-server').getRequestListener, 'function')
    }
})

test('Bedrock retrieval keeps region, search filter, top K, source and score across SDK updates', async () => {
    const { Readable } = require('node:stream')
    const { nodeClass: KB } = c('./dist/nodes/retrievers/AWSBedrockKBRetriever/AWSBedrockKBRetriever')
    const filter = { equals: { key: 'topic', value: 'algebra' } }
    const retriever = await new KB().init(
        {
            inputs: {
                awsKey: 'synthetic',
                awsSecret: 'synthetic',
                knoledgeBaseID: 'OFFLINE123',
                region: 'eu-west-2',
                topK: 3,
                searchType: 'HYBRID',
                filter: JSON.stringify(filter)
            }
        },
        '',
        {}
    )
    const client = retriever.bedrockAgentRuntimeClient
    const requests = []
    client.config.requestHandler.handle = async (req) => {
        requests.push([req.method, req.hostname, req.path, JSON.parse(req.body)])
        return {
            response: {
                statusCode: 200,
                headers: { 'content-type': 'application/json' },
                body: Readable.from([
                    Buffer.from(
                        JSON.stringify({
                            retrievalResults: [
                                {
                                    content: { text: 'Offline  fixture' },
                                    score: 0.8,
                                    location: { type: 'S3', s3Location: { uri: 's3://offline/key' } },
                                    metadata: { page: 3 }
                                }
                            ]
                        })
                    )
                ])
            }
        }
    }
    try {
        const result = await retriever.invoke('equation')
        assert.deepEqual(requests, [
            [
                'POST',
                'bedrock-agent-runtime.eu-west-2.amazonaws.com',
                '/knowledgebases/OFFLINE123/retrieve',
                {
                    retrievalQuery: { text: 'equation' },
                    retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: 3, overrideSearchType: 'HYBRID', filter } }
                }
            ]
        ])
        assert.equal(result.length, 1)
        assert.equal(result[0].pageContent, 'Offline fixture')
        assert.deepEqual(result[0].metadata, { source: 's3://offline/key', score: 0.8, page: 3 })
    } finally {
        client.destroy()
    }
})

test('Bedrock LLM loads with its runtime Smithy peers on the production dependency set', () => {
    const req = createRequire(c.resolve('@langchain/community/llms/bedrock'))
    for (const [pkg, method] of [
        ['eventstream-codec', 'EventStreamCodec'],
        ['signature-v4', 'SignatureV4'],
        ['protocol-http', 'HttpRequest'],
        ['util-utf8', 'toUtf8']
    ])
        assert.equal(typeof req('@smithy/' + pkg)[method], 'function', pkg)
    const { nodeClass: Bedrock } = c('./dist/nodes/llms/AWSBedrock/AWSBedrock')
    const node = new Bedrock()
    assert.equal(node.name, 'awsBedrock')
    assert.equal(node.type, 'AWSBedrock')
})
