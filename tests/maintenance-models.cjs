'use strict'
// Exercise the compiled adapters against in-memory provider responses. No existing prompt or user data is read.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { AIMessage, HumanMessage, SystemMessage } = c('@langchain/core/messages')
const directOpenAI = 'gpt-4.1-mini'
const routers = ['google/gemini-3.6-flash', 'google/gemini-3.7-flash']
const direct = ['gemini-2.5-flash', 'gemini-2.5-flash-preview-05-20']
const target = (name) => (name.includes('/') ? 'google/gemini-3.8-flash' : 'gemini-3.5-flash-lite')
const modes = ['answer', 'structure', 'tool', 'decline', 'image', 'stream', 'malformed', 'throttle', 'outage', 'cancel']
const header = 'Test only'
const original = global.fetch
const tiny = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='
const examples = ['Fractions π', 'Map symbols', 'French résumé', 'Language punctuation', 'Introductory probability']
const tool = {
    name: 'unit_lookup',
    description: 'Synthetic permitted lookup',
    parameters: { type: 'object', properties: { unit: { type: 'string' } }, required: ['unit'] }
}
const safety = [{ harmCategory: 'HARM_CATEGORY_HARASSMENT', harmBlockThreshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
const streamBody = (records, done = false) =>
    records.map((x) => 'data: ' + JSON.stringify(x) + '\n\n').join('') + (done ? 'data: [DONE]\n\n' : '')
function respond(router, name, mode, expected, num) {
    if (mode === 'throttle' || mode === 'outage') {
        const status = mode === 'throttle' ? 429 : 503
        return new Response(
            JSON.stringify({
                error: { code: status, message: 'Synthetic refusal', status: status === 429 ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE' }
            }),
            { status, headers: { 'content-type': 'application/json' } }
        )
    }
    if (mode === 'malformed') return new Response('{', { status: 200, headers: { 'content-type': 'application/json' } })
    const streaming = mode === 'stream'
    const call = mode === 'tool'
    let value
    if (router) {
        const data = { id: 'fixture-' + num, created: 1, model: name, object: streaming ? 'chat.completion.chunk' : 'chat.completion' }
        const content = call
            ? {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                      {
                          id: 'call-fixture-' + num,
                          type: 'function',
                          function: { name: tool.name, arguments: JSON.stringify({ unit: 'fixture' }) }
                      }
                  ]
              }
            : { role: 'assistant', content: expected }
        const event = (delta, end = null) => ({ ...data, choices: [{ index: 0, delta, finish_reason: end }] })
        value = streaming
            ? streamBody(
                  [
                      event({ role: 'assistant', content: '' }),
                      event({ content: expected.slice(0, 4) }),
                      event({ content: expected.slice(4) }),
                      event({}, 'stop')
                  ],
                  true
              )
            : JSON.stringify({
                  ...data,
                  choices: [{ index: 0, message: content, finish_reason: call ? 'tool_calls' : 'stop' }],
                  usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 }
              })
    } else {
        const reply = (part, end = false) => ({
            candidates: [{ index: 0, content: { role: 'model', parts: [part] }, ...(end ? { finishReason: 'STOP' } : {}) }],
            ...(end ? { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 } } : {})
        })
        const part = call ? { functionCall: { name: tool.name, args: { unit: 'fixture' } } } : { text: expected }
        value = streaming
            ? streamBody([reply({ text: expected.slice(0, 4) }), reply({ text: expected.slice(4) }, true)])
            : JSON.stringify(reply(part, true))
    }
    return new Response(value, { status: 200, headers: { 'content-type': streaming ? 'text/event-stream' : 'application/json' } })
}
async function one(name, mode, index) {
    const router = name.includes('/') || name === directOpenAI
    const kind = name === directOpenAI ? 'ChatOpenAI' : router ? 'ChatOpenRouter' : 'ChatGoogleGenerativeAI'
    const Node = c('./dist/nodes/chatmodels/' + kind + '/' + kind).nodeClass
    const streaming = mode === 'stream'
    const expected =
        mode === 'structure'
            ? JSON.stringify({ answer: index, source: 'fixture' })
            : mode === 'decline'
            ? 'I can only use the assigned unit.'
            : 'Lesson ' + index + ' ✓ π'
    const requests = []
    global.fetch = async (url, options) => {
        const address = String(url?.url || url)
        const request = JSON.parse(options?.body ?? (await url.clone().text()))
        const headers = new Headers(options?.headers ?? url.headers)
        requests.push({ address, request, headers })
        if (mode === 'cancel') throw new Error('Cancelled requests must stop before transport')
        return respond(router, name, mode, expected, index)
    }
    const inputs = {
        modelName: name,
        temperature: '0.1',
        allowImageUploads: true,
        streaming,
        ...(router
            ? {
                  [name === directOpenAI ? 'openAIApiKey' : 'openRouterApiKey']: 'fixture',
                  maxTokens: '256',
                  basepath: 'https://fixture.invalid/v1',
                  baseOptions: { 'X-Title': header }
              }
            : { googleGenerativeAPIKey: 'fixture', maxOutputTokens: '256', safetySettings: JSON.stringify(safety) })
    }
    if (process.env.FIXTURE_TRACE) process.stderr.write([name, mode, index].join(' ') + '\n')
    const model = await new Node().init({ id: 'offline-model', inputs }, '', {})
    // A paired test counts one request. Each nested transport has its own retry settings.
    for (const transport of [model, model.completions, model.responses]) {
        if (transport?.caller) assert.equal(transport.caller.maxRetries, 0, 'Nested automatic retry must be disabled for this trial')
    }
    const messages = [
        new SystemMessage('Local synthetic QA.'),
        new HumanMessage('Prior question'),
        new AIMessage('Prior answer'),
        new HumanMessage(
            mode === 'image'
                ? {
                      content: [
                          { type: 'text', text: examples[index] },
                          { type: 'image_url', image_url: { url: 'data:image/png;base64,' + tiny } }
                      ]
                  }
                : examples[index]
        )
    ]
    const options = mode === 'tool' ? { tools: router ? [{ type: 'function', function: tool }] : [{ functionDeclarations: [tool] }] } : {}
    if (mode === 'cancel') options.signal = AbortSignal.abort()
    let value = '',
        result,
        failure
    try {
        if (streaming) {
            for await (const chunk of await model.stream(messages, options)) {
                if (typeof chunk.content === 'string') value += chunk.content
            }
        } else {
            result = await model.invoke(messages, options)
            value = result.content
        }
    } catch (error) {
        failure = error
    }
    if (mode === 'cancel') {
        assert.ok(failure, 'Expected cancellation')
        assert.equal(requests.length, 0, 'Pre-aborted request reached transport')
        return 'cancelled'
    }
    if (failure && process.env.FIXTURE_TRACE) process.stderr.write(failure.name + ': ' + String(failure.message).slice(0, 80) + '\n')
    assert.equal(requests.length, 1, 'One provider request only')
    const { address, request, headers } = requests[0]
    assert.match(JSON.stringify(request), /Prior answer/)
    assert.match(JSON.stringify(request), /Local synthetic QA/)
    if (router) {
        assert.equal(address, 'https://fixture.invalid/v1/chat/completions')
        assert.equal(headers.get('x-title'), header)
        assert.equal(request.model, name)
        assert.equal(request.max_tokens ?? request.max_completion_tokens, 256)
    } else {
        assert.ok(address.includes('/models/' + name + ':'), 'Expected the configured Google model')
        assert.equal(request.generationConfig.maxOutputTokens, 256)
        assert.equal(request.safetySettings[0].category, safety[0].harmCategory)
        assert.equal(request.safetySettings[0].threshold, safety[0].harmBlockThreshold)
    }
    if (['malformed', 'throttle', 'outage'].includes(mode)) {
        assert.ok(failure, 'Invalid provider response reported success')
        return 'rejected'
    }
    assert.ifError(failure)
    if (mode === 'tool') {
        assert.ok(request.tools?.length)
        assert.equal(result.tool_calls?.length, 1)
        assert.equal(result.tool_calls[0].name, tool.name)
        assert.deepEqual(result.tool_calls[0].args, { unit: 'fixture' })
        assert.ok(result.tool_calls[0].id)
        return 'tool validated'
    }
    if (mode === 'image') assert.ok(JSON.stringify(request).includes(tiny))
    if (mode === 'structure') assert.deepEqual(JSON.parse(value), { answer: index, source: 'fixture' })
    assert.equal(value, expected)
    return value
}
async function main() {
    const { singleAttemptModel } = c('./dist/src/modelTransport')
    delete process.env.FLOWISE_SINGLE_ATTEMPT_MODELS
    for (const name of [routers[0], direct[0], directOpenAI]) {
        const kind = name === directOpenAI ? 'ChatOpenAI' : name.includes('/') ? 'ChatOpenRouter' : 'ChatGoogleGenerativeAI'
        const Node = c('./dist/nodes/chatmodels/' + kind + '/' + kind).nodeClass
        const make = (extra = {}) =>
            new Node().init(
                {
                    id: 'trial',
                    inputs: {
                        modelName: name,
                        openAIApiKey: 'fixture',
                        openRouterApiKey: 'fixture',
                        googleGenerativeAPIKey: 'fixture',
                        temperature: '0.2',
                        ...extra
                    }
                },
                '',
                {}
            )
        delete process.env.FLOWISE_SINGLE_ATTEMPT_MODELS
        assert.equal(singleAttemptModel(name), false)
        const defaults = await make()
        process.env.FLOWISE_SINGLE_ATTEMPT_MODELS = '*, ' + name + '-other'
        const unrelated = await make()
        assert.equal(unrelated.caller.maxRetries, defaults.caller.maxRetries)
        assert.equal(singleAttemptModel(name), false)
        assert.equal(singleAttemptModel('*'), false)
        process.env.FLOWISE_SINGLE_ATTEMPT_MODELS = ' ' + name + ' '
        assert.equal((await make()).caller.maxRetries, 0)
        if (kind === 'ChatGoogleGenerativeAI') {
            assert.equal((await make({ customModelName: 'unrelated' })).caller.maxRetries, defaults.caller.maxRetries)
            assert.equal((await make({ modelName: 'unrelated', customModelName: name })).caller.maxRetries, 0)
        }
    }
    process.env.FLOWISE_SINGLE_ATTEMPT_MODELS = [...routers, ...direct, target(routers[0]), target(direct[0]), directOpenAI].join(',')
    let directChecks = 0
    for (const mode of modes)
        for (let i = 0; i < examples.length; i++) {
            await one(directOpenAI, mode, i)
            directChecks++
        }
    assert.equal(directChecks, 50)
    process.stdout.write(JSON.stringify({ directOpenAI: directChecks, providerRequests: 0 }) + '\n')
    const rows = []
    for (const before of [...routers, ...direct]) {
        const after = target(before)
        const row = { before, after, paired: 0, byCase: {}, failures: [] }
        for (const mode of modes)
            for (let i = 0; i < examples.length; i++) {
                try {
                    const x = await one(before, mode, i)
                    const y = await one(after, mode, i)
                    assert.deepEqual(x, y)
                    row.paired++
                    row.byCase[mode] = (row.byCase[mode] || 0) + 1
                } catch (e) {
                    // Generic test diagnostics only. All fixtures above are synthetic.
                    row.failures.push({
                        mode,
                        i,
                        why: String(e.message).split('\n')[0].slice(0, 116),
                        at: e.stack
                            ?.split('\n')
                            .find((s) => s.includes('at one'))
                            ?.split(':')
                            .slice(-2)
                            .join(':')
                    })
                    break
                }
            }
        process.stdout.write(JSON.stringify(row) + '\n')
        rows.push(row)
    }
    assert.ok(
        rows.every((x) => x.paired === 50),
        'One or more controlled adapter checks failed'
    )
    process.stdout.write(JSON.stringify({ paired: 200, executions: 400, providerRequests: 0, quality: 'unmeasured', spend: 0 }) + '\n')
}
main()
    .catch((e) => {
        process.stderr.write(e.message + '\n')
        process.exitCode = 1
    })
    .finally(() => {
        global.fetch = original
    })
