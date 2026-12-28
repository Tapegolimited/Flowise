'use strict'
const { test, before, after, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { ChatGoogleGenerativeAI: Gemini } = c('./dist/nodes/chatmodels/ChatGoogleGenerativeAI/FlowiseChatGoogleGenerativeAI')
const { ChatPromptTemplate } = c('@langchain/core/prompts')
const { SystemMessage, HumanMessage } = c('@langchain/core/messages')
const { z } = c('zod')
const socket = require('node:net').Socket.prototype
const original = { fetch: global.fetch, connect: socket.connect }
const model = 'gemini-2.5-flash'
const key = 'synthetic-marker-only'
const budget = { contextWindowTokens: 1000, marginTokens: 100, timeoutMs: 1200 }
const safety = () => [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }]
const tool = () => [
    {
        functionDeclarations: [
            {
                name: 'source',
                description: 'Consult a fixture',
                parameters: { type: 'object', properties: { section: { type: 'string' } } }
            }
        ]
    }
]
const instance = (streaming, enabled = true, options = {}) =>
    new Gemini(
        'test',
        { model, apiKey: key, streaming, maxOutputTokens: 200, safetySettings: safety(), maxRetries: 0, ...options },
        enabled ? budget : undefined
    )
const prompts = (id, include = true) => [...(include ? [new SystemMessage('Scope ' + id)] : []), new HumanMessage('Question ' + id)]
const chunk = (part, finish = 'STOP', total = 32) => ({
    candidates: [{ index: 0, ...(part ? { content: { role: 'model', parts: [part] } } : {}), ...(finish ? { finishReason: finish } : {}) }],
    ...(total ? { usageMetadata: { promptTokenCount: 27, candidatesTokenCount: total - 27, totalTokenCount: total } } : {})
})
const events = (...frames) =>
    new Response(frames.map((f) => 'data: ' + JSON.stringify(f) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
let log, respond
before(() => {
    socket.connect = () => {
        throw Error('Offline fixtures only')
    }
    global.fetch = async (url, init) => {
        const req = new Request(url, init)
        const address = new URL(req.url)
        const body = await req.json()
        const count = address.pathname.endsWith(':countTokens')
        const stream = address.pathname.endsWith(':streamGenerateContent')
        log.push({ address, body, count, stream })
        const custom = await respond({ req, address, body, count, stream })
        if (custom) return custom
        if (count) return Response.json({ totalTokens: 100 })
        const frame = chunk({ text: 'Accepted.' })
        return stream ? events(frame) : Response.json(frame)
    }
})
beforeEach(() => {
    log = []
    respond = () => {}
})
after(() => {
    socket.connect = original.connect
    global.fetch = original.fetch
})
const exact = (count, send) => {
    assert.equal(count.count, true)
    assert.equal(send.count, false)
    assert.deepEqual(count.body, { generateContentRequest: { model: 'models/' + model, ...send.body } })
}
for (const streaming of [false, true]) {
    const name = streaming ? 'stream' : 'ordinary'
    for (const enabled of [true, false]) {
        test(name + ' / reused model isolates consecutive instructions, budget ' + enabled, async () => {
            const llm = instance(streaming, enabled)
            await llm.invoke(prompts(1))
            await llm.invoke(prompts(2, false))
            const actual = log.filter((r) => !r.count)
            assert.equal(actual.length, 2)
            assert.equal(actual[0].body.systemInstruction.parts[0].text, 'Scope 1')
            assert.equal(Object.hasOwn(actual[1].body, 'systemInstruction'), false)
            assert.equal(JSON.stringify(actual[1].body).includes('Scope'), false)
            if (enabled) {
                exact(log[0], log[1])
                exact(log[2], log[3])
            }
            assert.equal(log.length, enabled ? 4 : 2)
        })
        test(name + ' / an in-flight abort reaches transport, budget ' + enabled, async () => {
            const llm = instance(streaming, enabled)
            const controller = new AbortController()
            let observed = false
            respond = async ({ req, count }) => {
                if (count) return
                return new Promise((resolve, reject) => {
                    const safetyTimer = setTimeout(() => reject(Error('late transport')), 1000)
                    req.signal.addEventListener(
                        'abort',
                        () => {
                            observed = true
                            clearTimeout(safetyTimer)
                            reject(req.signal.reason)
                        },
                        { once: true }
                    )
                    controller.abort()
                })
            }
            await assert.rejects(llm._generate(prompts('abort'), { signal: controller.signal }), /abort/i)
            assert.equal(observed, true)
            assert.equal(log.length, enabled ? 2 : 1)
        })
    }
    test(name + ' / overlapping turns have distinct instructions and counts', async () => {
        const llm = instance(streaming)
        const n = 16
        respond = async ({ count, body }) => {
            if (count)
                await new Promise((resolve) =>
                    setTimeout(resolve, (n - Number(body.generateContentRequest.contents[0].parts[0].text.split(' ')[1])) % 7)
                )
        }
        const result = await Promise.all(Array.from({ length: n }, (_, i) => llm.invoke(prompts(i, i % 2 === 0))))
        assert.equal(result.length, n)
        assert.equal(log.length, n * 2)
        for (let i = 0; i < n; i++) {
            const hasTurn = (b) => b.contents[0].parts[0].text === 'Question ' + i
            const counts = log.filter((r) => r.count && hasTurn(r.body.generateContentRequest))
            const sent = log.filter((r) => !r.count && hasTurn(r.body))
            assert.equal(counts.length, 1)
            assert.equal(sent.length, 1)
            exact(counts[0], sent[0])
            assert.equal(sent[0].body.systemInstruction?.parts[0].text, i % 2 === 0 ? 'Scope ' + i : undefined)
        }
    })
    test(name + ' / counted safety, tools and expanded content survive later mutation', async () => {
        const settings = safety()
        const llm = instance(streaming, true, { safetySettings: settings })
        const tools = tool()
        const content = [
            { type: 'text', text: 'Synthetic PDF text' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AQID' } }
        ]
        respond = ({ count }) => {
            if (!count) return
            settings[0].threshold = 'BLOCK_NONE'
            tools[0].functionDeclarations[0].name = 'changed'
            content[0].text = 'changed'
            content[1].image_url.url = 'data:image/jpeg;base64,AwIB'
        }
        await llm.invoke([new SystemMessage('Synthetic instruction'), new HumanMessage({ content })], { tools })
        assert.equal(log.length, 2)
        exact(...log)
        assert.deepEqual(log[1].body.safetySettings, safety())
        assert.equal(log[1].body.tools[0].functionDeclarations[0].name, 'source')
        assert.equal(log[1].body.contents[0].parts[0].text, 'Synthetic PDF text')
        assert.equal(log[1].body.contents[0].parts[1].inlineData.data, 'AQID')
    })
    test(name + ' / one failed token count cannot generate or retry', async () => {
        const llm = instance(streaming)
        respond = () => Response.json({ error: { code: 503, message: 'private-marker' } }, { status: 503 })
        await assert.rejects(llm.invoke(prompts(4)), { message: 'toby_context_budget_unavailable' })
        assert.equal(log.length, 1)
        assert(log[0].count)
    })
    test(name + ' / prompt pipe, constrained tool and thought signature', async () => {
        const llm = instance(streaming)
        respond = ({ count, stream }) => {
            if (count) return
            const reply = chunk({ functionCall: { name: 'source', args: { section: 'three' } }, thoughtSignature: 'AQID' })
            return stream ? events(reply) : Response.json(reply)
        }
        const pipe = ChatPromptTemplate.fromMessages([
            ['system', 'Use this lesson'],
            ['human', '{input}']
        ]).pipe(llm.bindTools(tool(), { tool_choice: 'source' }))
        const result = await pipe.invoke({ input: 'Find the section' })
        exact(...log)
        assert.deepEqual(log[1].body.toolConfig.functionCallingConfig.allowedFunctionNames, ['source'])
        const [call] = result.tool_calls
        assert.deepEqual(call.args, { section: 'three' })
        assert.equal(result.additional_kwargs.__gemini_function_call_thought_signatures__[call.id], 'AQID')
    })
    test(name + ' / custom gateway keeps host and API path for count and generation', async () => {
        const llm = instance(streaming, true, { baseUrl: 'https://fixture.invalid/google', apiVersion: 'v1beta' })
        await llm.invoke(prompts(5))
        exact(...log)
        assert(
            log.every(
                (r) =>
                    r.address.origin === 'https://fixture.invalid' && r.address.pathname.startsWith('/google/v1beta/models/' + model + ':')
            )
        )
    })
}
test('JSON schema via zod is serialized as a schema, no parser internals', async () => {
    const llm = instance(false)
    respond = ({ count }) => (count ? undefined : Response.json(chunk({ text: '{"answer":"yes"}' })))
    const structured = llm.withStructuredOutput(z.object({ answer: z.string() }), { method: 'jsonSchema' })
    assert.deepEqual(await structured.invoke('Continue'), { answer: 'yes' })
    exact(...log)
    const config = log[1].body.generationConfig
    const schema = config.responseJsonSchema ?? config.responseSchema
    assert.equal(schema.properties.answer.type.toLowerCase(), 'string')
    assert(!JSON.stringify(schema).includes('~standard'))
    assert.equal(config.responseMimeType, 'application/json')
})
test('structured function calling returns a verified object', async () => {
    const llm = instance(false)
    respond = ({ count }) => (count ? undefined : Response.json(chunk({ functionCall: { name: 'answer', args: { value: 'ok' } } })))
    const structured = llm.withStructuredOutput(z.object({ value: z.string() }), { method: 'functionCalling', name: 'answer' })
    assert.deepEqual(await structured.invoke('Continue'), { value: 'ok' })
    exact(...log)
    assert.equal(log[1].body.tools[0].functionDeclarations[0].name, 'answer')
})
test('truncated streams cannot be reported as complete, including streaming invoke', async () => {
    const llm = instance(true)
    respond = ({ count }) => (count ? undefined : events(chunk({ text: 'Partial' }, null)))
    await assert.rejects(llm.invoke('Synthetic'), /finish signal/i)
    await assert.rejects(async () => {
        for await (const _ of await llm.stream('Synthetic')) {
            /* consume */
        }
    }, /finish signal/i)
    assert.equal(log.length, 4)
})
test('finish-only chunk and intermediate usage gap preserve content, totals and completion', async () => {
    const llm = instance(true)
    respond = ({ count }) =>
        count ? undefined : events(chunk({ text: 'First' }, null, 29), chunk({ text: ' second' }, null, null), chunk(null, 'STOP', 32))
    const result = await llm.invoke('Synthetic')
    assert.equal(result.text, 'First second')
    assert.equal(result.usage_metadata.input_tokens, 27)
    assert.equal(result.usage_metadata.output_tokens, 5)
    assert.equal(result.usage_metadata.total_tokens, 32)
    assert.equal(result.response_metadata.finish_reason, 'STOP')
})
test('serialization and traces omit key material', async () => {
    const llm = instance(false)
    await llm.invoke('Synthetic')
    for (const value of [llm, llm.toJSON(), llm.getLsParams({}), llm.invocationParams({})])
        assert.equal(JSON.stringify(value).includes(key), false)
})
test('stored zero thinking budget remains omitted on 2.5 Flash only', async () => {
    for (const name of [model, 'gemini-2.5-flash-lite']) {
        const options = { model: name, thinkingConfig: { thinkingBudget: 0, includeThoughts: true } }
        const llm = instance(false, true, options)
        await llm.invoke('Synthetic')
        const sent = log.at(-1).body.generationConfig
        assert.deepEqual(sent.thinkingConfig, name === model ? { includeThoughts: true } : options.thinkingConfig)
        assert.equal(options.thinkingConfig.thinkingBudget, 0)
    }
})
test('duplicate safety settings are rejected by the transport', () => {
    assert.throws(() => instance(false, true, { safetySettings: [...safety(), ...safety()] }), /unique/)
    assert.equal(log.length, 0)
})
