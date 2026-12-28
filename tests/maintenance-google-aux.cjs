'use strict'
const { test, before, beforeEach, after } = require('node:test')
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const c = createRequire(require.resolve('../packages/components/package.json'))
const key = 'local-offline-fixture-only'
const saved = process.env.GOOGLE_API_KEY
process.env.GOOGLE_API_KEY = key
const node = new (c('./dist/nodes/embeddings/GoogleGenerativeAIEmbedding/GoogleGenerativeAIEmbedding').nodeClass)()
const { generateFollowUpPrompts } = c('./dist/src/followUpPrompts')
const modelName = 'gemini-embedding-001'
const tasks = ['TASK_TYPE_UNSPECIFIED', 'RETRIEVAL_QUERY', 'RETRIEVAL_DOCUMENT', 'SEMANTIC_SIMILARITY', 'CLASSIFICATION', 'CLUSTERING']
const socket = require('node:net').Socket.prototype
const connect = socket.connect
const fetchOriginal = global.fetch
const textVector = (text) => [text.length + 1, text.includes('\n') ? 1 : 2, Number(text.split(' ')[0]) || -1]
let requests, fault
before(() => {
    socket.connect = () => {
        throw Error('Local transports only')
    }
    global.fetch = async (url, init) => {
        const request = new Request(url, init)
        const endpoint = new URL(request.url)
        assert.equal(endpoint.origin, 'https://generativelanguage.googleapis.com')
        assert.equal(request.headers.get('x-goog-api-key'), key)
        const body = await request.json()
        if (endpoint.pathname.endsWith(':generateContent')) {
            requests.push([body])
            const name = body.tools[0].functionDeclarations[0].name
            return Response.json({
                candidates: [
                    {
                        index: 0,
                        content: { role: 'model', parts: [{ functionCall: { name, args: { questions: ['Q1?', 'Q2?', 'Q3?'] } } }] },
                        finishReason: 'STOP'
                    }
                ]
            })
        }
        const batch = endpoint.pathname.endsWith(':batchEmbedContents')
        assert.equal(endpoint.pathname, '/v1beta/models/' + modelName + (batch ? ':batchEmbedContents' : ':embedContent'))
        const list = batch ? body.requests : [body]
        requests.push(list)
        if (fault === 'unavailable') return Response.json({ error: { message: 'private marker', code: 503 } }, { status: 503 })
        const embeddings = list.map((item) => ({ values: textVector(item.content.parts[0].text) }))
        if (fault === 'missing') embeddings.pop()
        if (fault === 'dimension' && requests.length > 1) for (const embedding of embeddings) embedding.values.push(1)
        if (fault === 'mixed') embeddings[0].values.push(1)
        if (fault === 'invalid') embeddings[0].values = ['1']
        if (fault === 'zero') embeddings[0].values = []
        return Response.json(batch ? { embeddings } : { embedding: embeddings[0] })
    }
})
beforeEach(() => {
    requests = []
    fault = null
})
after(() => {
    socket.connect = connect
    global.fetch = fetchOriginal
    if (saved === undefined) delete process.env.GOOGLE_API_KEY
    else process.env.GOOGLE_API_KEY = saved
})
async function instance(tasktype, stripNewLines) {
    return node.init({ inputs: { modelName: 'models/' + modelName, tasktype, stripNewLines, googleGenerativeAPIKey: key } }, '', {})
}
test('Google embedding saved node identity, options and base classes', () => {
    assert.deepEqual([node.name, node.version, node.type], ['googleGenerativeAiEmbeddings', 2, 'GoogleGenerativeAiEmbeddings'])
    assert.deepEqual(node.baseClasses, ['GoogleGenerativeAiEmbeddings', 'GoogleGenerativeAIEmbeddings', 'Embeddings'])
    assert.deepEqual(
        node.inputs.map((p) => p.name),
        ['modelName', 'tasktype', 'stripNewLines']
    )
    assert.deepEqual(
        node.inputs[1].options.map((p) => p.name),
        tasks
    )
})
for (const task of tasks)
    for (const strip of [false, true])
        test(task + ' text and batch contract, strip ' + strip, async () => {
            const adapter = await instance(task, strip)
            const docs = Array.from({ length: 201 }, (_, i) => i + 1 + ' Synthetic π\nexercise')
            const texts = docs.map((text) => (strip ? text.replace(/\n/g, ' ') : text))
            assert.deepEqual(await adapter.embedDocuments([]), [])
            assert.equal(requests.length, 0)
            assert.deepEqual(await adapter.embedQuery(docs[0]), textVector(texts[0]))
            assert.deepEqual(await adapter.embedDocuments(docs), texts.map(textVector))
            assert.deepEqual(
                requests.map((r) => r.length),
                [1, 100, 100, 1]
            )
            const ordered = [texts[0], ...texts]
            for (const [i, req] of requests.flat().entries()) {
                assert.equal(req.taskType, task)
                if (i || req.model) assert.equal(req.model, 'models/' + modelName)
                assert.deepEqual(req.content, { role: 'user', parts: [{ text: ordered[i] }] })
            }
        })
test('Structured follow-up questions keep the selected model prompt and output shape', async () => {
    const selectedProvider = 'chatGoogleGenerativeAI'
    const config = {
        status: true,
        selectedProvider,
        [selectedProvider]: { modelName: 'gemini-2.5-flash', temperature: '0.2', prompt: 'Use {history} as context.' }
    }
    const result = await generateFollowUpPrompts(config, 'only these words', {})
    assert.deepEqual(result, { questions: ['Q1?', 'Q2?', 'Q3?'] })
    assert.equal(requests.length, 1)
    const [body] = requests[0]
    assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: 'Use only these words as context.' }] }])
    assert.equal(body.generationConfig.temperature, 0.2)
    const call = body.tools[0].functionDeclarations[0]
    assert.equal(call.parameters.properties.questions.type.toLowerCase(), 'array')
    assert.equal(call.parameters.properties.questions.items.type.toLowerCase(), 'string')
    assert.equal(body.toolConfig.functionCallingConfig.mode, 'ANY')
    assert.deepEqual(body.toolConfig.functionCallingConfig.allowedFunctionNames, [call.name])
})

for (const failure of ['missing', 'zero', 'invalid', 'mixed', 'unavailable'])
    test('fail closed on ' + failure + ' embedding response', async () => {
        const adapter = await instance('RETRIEVAL_DOCUMENT', true)
        fault = failure
        await assert.rejects(adapter.embedDocuments(['first', 'second']), (error) =>
            /^Google embedding (response invalid|request failed)$/.test(error.message)
        )
        assert.equal(requests.length, 1)
    })
test('later batches cannot silently change embedding dimension', async () => {
    const adapter = await instance('RETRIEVAL_DOCUMENT', false)
    fault = 'dimension'
    await assert.rejects(
        adapter.embedDocuments(Array.from({ length: 102 }, (_, i) => i + ' Synthetic')),
        /Google embedding response invalid/
    )
    assert.equal(requests.length, 2)
})
test('query failure returns no vector and does not retry', async () => {
    const adapter = await instance('RETRIEVAL_QUERY', true)
    fault = 'unavailable'
    await assert.rejects(adapter.embedQuery('Synthetic'), /Google embedding request failed/)
    assert.equal(requests.length, 1)
})
test('client serialization omits the supplied key', async () => {
    const adapter = await instance('RETRIEVAL_QUERY', true)
    assert.equal(JSON.stringify(adapter).includes(key), false)
})
