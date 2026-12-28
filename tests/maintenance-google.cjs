'use strict'
// Independently freeze the synthetic request/response contracts of the compiled Google node.
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { AIMessage, HumanMessage, SystemMessage, ToolMessage } = c('@langchain/core/messages')
const Google = c('./dist/nodes/chatmodels/ChatGoogleGenerativeAI/ChatGoogleGenerativeAI').nodeClass
const sdkModel = 'gemini-2.5-flash',
    apiKey = 'dummy-fixture-only'
const safety = [{ harmCategory: 'HARM_CATEGORY_HARASSMENT', harmBlockThreshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
const tool = {
    name: 'source',
    description: 'Synthetic source',
    parameters: { type: 'object', properties: { section: { type: 'string' } }, required: ['section'] }
}
const permutations = [
    'text',
    'image',
    'tool',
    'scratchpad',
    'thinking',
    'schema',
    'stop',
    'inline',
    'blocked',
    'overflow',
    'cancel',
    'malformed_count',
    'no_budget',
    'tool_choice',
    'custom'
]
const record = []
const sorted = (value) =>
    Array.isArray(value)
        ? value.map(sorted)
        : value && typeof value === 'object'
        ? Object.fromEntries(
              Object.keys(value)
                  .sort()
                  .map((k) => [k, sorted(value[k])])
          )
        : value
const digest = (x) =>
    createHash('sha256')
        .update(JSON.stringify(sorted(JSON.parse(JSON.stringify(x)))))
        .digest('hex')
const node = new Google()
function response(i, mode, streaming) {
    const text = 'Safe ' + i + ' π'
    const usageMetadata = { promptTokenCount: 27, candidatesTokenCount: 3, totalTokenCount: 30 }
    const part =
        mode === 'tool'
            ? { functionCall: { name: 'source', args: { section: 'lesson' } } }
            : mode === 'inline'
            ? { inlineData: { mimeType: 'image/png', data: 'AQID' } }
            : mode === 'schema'
            ? { text: '{"answer":"ok"}' }
            : { text }
    const result =
        mode === 'blocked'
            ? { promptFeedback: { blockReason: 'SAFETY' }, usageMetadata }
            : { candidates: [{ index: 0, finishReason: 'STOP', content: { role: 'model', parts: [part] } }], usageMetadata }
    return streaming
        ? new Response('data: ' + JSON.stringify(result) + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
        : Response.json(result)
}
async function run(i, mode, streaming) {
    const calls = []
    global.fetch = async (url, init) => {
        const req = new Request(url, init)
        const address = new URL(req.url)
        assert.equal(address.origin, 'https://generativelanguage.googleapis.com')
        assert.equal(req.headers.get('x-goog-api-key'), apiKey)
        assert.equal(req.method, 'POST')
        const body = await req.json()
        calls.push({ method: address.pathname + address.search, body })
        if (address.pathname.endsWith(':countTokens')) {
            if (mode === 'malformed_count') return Response.json({ totalTokens: 'unknown' })
            return Response.json({ totalTokens: mode === 'overflow' ? 701 : 700 })
        }
        return response(i, mode, streaming)
    }
    const inputs = {
        modelName: sdkModel,
        googleGenerativeAPIKey: apiKey,
        maxOutputTokens: '200',
        temperature: '0.25',
        topK: '32',
        topP: '0.85',
        allowImageUploads: true,
        streaming,
        safetySettings: [...safety, ...safety],
        tobyContextBudgetEnabled: mode !== 'no_budget',
        tobyContextWindowTokens: 1000,
        tobyContextBudgetMarginTokens: 100,
        tobyContextBudgetTimeoutMs: 1000
    }
    if (mode === 'custom') inputs.customModelName = 'gemini-3.5-flash-lite'
    if (mode === 'thinking') inputs.thinkingBudget = '128'
    const options = {}
    if (['tool', 'scratchpad', 'tool_choice'].includes(mode)) options.tools = [{ functionDeclarations: [tool] }]
    if (mode === 'tool_choice') options.tool_choice = 'source'
    if (mode === 'schema') options.responseSchema = { type: 'OBJECT', properties: { answer: { type: 'STRING' } }, required: ['answer'] }
    if (mode === 'stop') options.stop = ['Stop']
    if (mode === 'cancel') options.signal = AbortSignal.abort()
    const prompt = [new SystemMessage('Work from this unit only.'), new HumanMessage('First'), new AIMessage('Prior answer.')]
    prompt.push(
        new HumanMessage(
            mode === 'image'
                ? {
                      content: [
                          { type: 'text', text: 'Synthetic PDF\nπ' },
                          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AQID' } }
                      ]
                  }
                : 'Exercise ' + i + ' résumé'
        )
    )
    if (mode === 'scratchpad')
        prompt.push(
            new AIMessage({ content: '', tool_calls: [{ id: 'call1', name: 'source', args: { section: 'lesson' } }] }),
            new ToolMessage({ tool_call_id: 'call1', name: 'source', content: 'Synthetic citation' })
        )
    const m = await node.init({ id: 'trial', inputs }, '', {})
    const emitted = []
    let result, error
    try {
        result = await m._generate(prompt, options, { handleLLMNewToken: async (part) => emitted.push(part) })
    } catch (e) {
        error = e
    }
    const fail = ['overflow', 'cancel', 'malformed_count'].includes(mode)
    const expected = mode === 'cancel' ? 0 : fail || mode === 'no_budget' ? 1 : 2
    if (process.env.TT_WIRE_DEBUG === '1' && (error || i < 2))
        console.info(mode, streaming, error?.message?.slice(0, 110), JSON.stringify(calls).slice(0, 1300))
    assert.equal(calls.length, expected, mode + ' request count')
    if (fail) {
        assert(error)
        assert.equal(result, undefined)
        assert.equal(emitted.length, 0)
        if (mode !== 'cancel') assert.match(error.message, /toby_context_budget_/)
    } else {
        assert.ifError(error)
        const generation = calls.at(-1)
        assert.match(generation.method, streaming ? /:streamGenerateContent/ : /:generateContent/)
        if (mode !== 'no_budget') {
            assert.deepEqual(Object.keys(calls[0].body), ['generateContentRequest'])
            const { model, ...counted } = calls[0].body.generateContentRequest
            assert.equal(model, 'models/' + (inputs.customModelName || sdkModel))
            assert.deepEqual(counted, generation.body)
        }
        assert.equal(generation.body.safetySettings.length, 1)
        assert.equal(generation.body.generationConfig.maxOutputTokens, 200)
    }
    const outputs = (result?.generations || []).map((g) => ({
        text: g.text,
        usage: g.message.usage_metadata,
        tools: g.message.tool_calls?.map((t) => [t.name, t.args]),
        content: g.message.content
    }))
    record.push({
        i,
        mode,
        streaming,
        model: m.configuredModel,
        methods: calls.map((c) => c.method),
        request: digest(calls),
        output: digest({ outputs, emitted }),
        rejected: !!error
    })
}
async function main() {
    const original = global.fetch
    const socket = require('node:net').Socket.prototype
    const connect = socket.connect
    socket.connect = () => {
        throw Error('Network forbidden')
    }
    try {
        process.env.FLOWISE_SINGLE_ATTEMPT_MODELS = sdkModel + ',gemini-3.5-flash-lite'
        for (const mode of permutations) for (const streaming of [false, true]) await run(record.length, mode, streaming)
    } finally {
        global.fetch = original
        socket.connect = connect
    }
    const metadata = { name: node.name, type: node.type, version: node.version, baseClasses: node.baseClasses, inputs: digest(node.inputs) }
    const observed = { metadata, record }
    const file = path.join(__dirname, 'fixtures', 'google-wire.json')
    if (process.argv.includes('--freeze')) fs.writeFileSync(file, JSON.stringify(observed, null, 2) + '\n', { flag: 'wx' })
    else assert.deepEqual(observed, JSON.parse(fs.readFileSync(file)))
    console.log(JSON.stringify({ passed: record.length, metadata, requests: record.flatMap((r) => r.methods).length, hosted: 0 }))
}
main().catch((e) => {
    console.error(
        e.name,
        e.message.slice(0, 620),
        e.stack?.split('\n').find((line) => line.includes('maintenance-google.cjs'))
    )
    process.exitCode = 1
})
