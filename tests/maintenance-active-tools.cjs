'use strict'
const { test, after } = require('node:test')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')
const assert = require('node:assert/strict')
const c = createRequire(require.resolve('../packages/components/package.json'))
const original = global.fetch
const key = 'fixture-only-synthetic'
const results = []
const query = 'mass & time + π?'
let reply
global.fetch = async (url, options = {}) => {
    if (url instanceof Request) {
        options = { method: url.method, redirect: url.redirect, signal: url.signal, headers: url.headers }
        url = url.url
    }
    results.push([new URL(url), options])
    return reply(options)
}
after(() => {
    global.fetch = original
})

// Golden values from the three original compiled nodes. Keep the instructions sent to models stable.
const fixtures = [
    ['Calculator', 'calculator', '9893a14681019bd0382916018f83673ecd140161bd28be59d4cea798f6da2a37'],
    ['Serper', 'search', '12a02c0171b410448fb5ca4c3390005ae0542cb1c89589bfd55632b48ff4d19a'],
    ['WolframAlpha', 'wolfram_alpha', 'ad92ad32f448a3e5281b483ea0109c728ac9910f871e3412bb0620597bc9ecb3']
]
async function tool(name, inputs = { serperApiKey: key, wolframAlphaAppId: key }) {
    const Node = c('./dist/nodes/tools/' + name + '/' + name).nodeClass
    const instance = new Node()
    assert.deepEqual(instance.baseClasses, [name, 'Tool', 'StructuredTool', 'Runnable'])
    return instance.init({ inputs }, '', {})
}

for (const [name, modelName, digest] of fixtures) {
    test(name + ' retains tool identity, instructions and serialized credential privacy', async () => {
        const t = await tool(name)
        assert.equal(t.name, modelName)
        assert.equal(t.constructor.lc_name(), name === 'WolframAlpha' ? name + 'Tool' : name)
        assert.deepEqual(t.lc_namespace, name === 'Calculator' ? ['langchain', 'tools', 'calculator'] : ['langchain', 'tools'])
        assert.equal(createHash('sha256').update(t.description).digest('hex'), digest)
        assert(!JSON.stringify(t).includes(key))
    })
}

test('calculator keeps decimal, precedence, power and invalid-expression behaviour', async () => {
    const t = await tool('Calculator')
    const start = results.length
    for (const [expr, expected] of [
        ['6+3*2', '12'],
        ['3^2', '9'],
        ['(0.5+2)*3', '7.5'],
        ['?', "I don't know how to do that."]
    ]) {
        assert.equal(await t.invoke(expr), expected)
    }
    assert.equal(results.length, start)
})

test('Serper keeps every observed answer shape and its first-match order', async () => {
    const t = await tool('Serper')
    const record = {
        answerBox: { answer: '1', snippet: '2', snippet_highlighted_words: ['3', 'ignore'] },
        sportsResults: { game_spotlight: '4' },
        knowledgeGraph: { description: '5' },
        organic: [{ snippet: '6' }]
    }
    const start = results.length
    for (const [container, field, expected] of [
        [record.answerBox, 'answer', '1'],
        [record.answerBox, 'snippet', '2'],
        [record.answerBox, 'snippet_highlighted_words', '3'],
        [record, 'sportsResults', '4'],
        [record, 'knowledgeGraph', '5'],
        [record, 'organic', '6'],
        [record, 'none', 'No good search result found']
    ]) {
        reply = () => Response.json(record)
        assert.equal(await t.invoke(query), expected)
        const [url, opts] = results.at(-1)
        assert.equal(url.href, 'https://google.serper.dev/search')
        assert.equal(opts.method, 'POST')
        assert.deepEqual(Object.fromEntries(new Headers(opts.headers)), { 'content-type': 'application/json', 'x-api-key': key })
        assert.deepEqual(JSON.parse(opts.body), { q: query })
        delete container[field]
    }
    assert.equal(results.length - start, 7)
})

test('Wolfram Alpha sends only appid and input, preserving Unicode, spaces and special characters', async () => {
    const t = await tool('WolframAlpha')
    reply = () => new Response('π ≈ 3.14159')
    assert.equal(await t.invoke(query), 'π ≈ 3.14159')
    const [url, opts] = results.at(-1)
    assert.equal(url.origin + url.pathname, 'https://www.wolframalpha.com/api/v1/llm-api')
    assert.deepEqual(
        [...url.searchParams],
        [
            ['appid', key],
            ['input', query]
        ]
    )
    assert.equal(opts.method || 'GET', 'GET')
    assert.equal(opts.body, undefined)
})

for (const name of ['Serper', 'WolframAlpha']) {
    test(name + ' restricts transport, sanitizes failures, bounds streamed bytes and never retries', async () => {
        const t = await tool(name)
        let cancelled = 0
        for (const failure of [
            () => new Response(key, { status: 429, statusText: key }),
            () => new Response(key, { status: 302 }),
            () => new Response('tiny', { headers: { 'content-length': String(256 * 1024 + 1) } }),
            () =>
                new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new Uint8Array(256 * 1024))
                            controller.enqueue(new Uint8Array(1))
                        },
                        cancel() {
                            cancelled++
                        }
                    })
                ),
            () => {
                throw new Error(query + '/' + key)
            }
        ]) {
            const start = results.length
            reply = failure
            await assert.rejects(
                t.invoke(query),
                (err) => !err.message.includes(key) && !err.message.includes(query) && /request failed/.test(err.message)
            )
            const options = results.at(-1)[1]
            assert.equal(options.redirect, 'error')
            assert(options.signal instanceof AbortSignal)
            assert.equal(results.length - start, 1)
        }
        assert.equal(cancelled, 1)
        assert(!JSON.stringify({ ...t }).includes(key))
    })
    test(name + ' propagates cancellation through the public tool to the in-flight fetch', async () => {
        const abort = new AbortController()
        const t = await tool(name)
        let received
        reply = ({ signal }) =>
            new Promise((_, reject) => {
                received = signal
                signal.addEventListener('abort', () => reject(new Error(key)), { once: true })
                abort.abort()
            })
        await assert.rejects(t.invoke(query, { signal: abort.signal }), (err) => !err.message.includes(key))
        assert(received.aborted)
    })
}

test('Serper redacts unusable data and Wolfram encodes app IDs', async () => {
    const sr = await tool('Serper')
    reply = () => new Response(key)
    await assert.rejects(sr.invoke(query), /^Error: Invalid Serper response$/)
    const appid = 'synthetic+a&b=c #1'
    const wa = await tool('WolframAlpha', { wolframAlphaAppId: appid })
    reply = () => new Response('ok')
    await wa.invoke(query)
    assert.deepEqual(
        [...results.at(-1)[0].searchParams],
        [
            ['appid', appid],
            ['input', query]
        ]
    )
    await assert.rejects(tool('WolframAlpha', {}), /app ID not set/)
})

test('a single 15 second deadline caps provider wait without a real timer or network', async (ctx) => {
    const t = await tool('Serper')
    const timeout = new AbortController()
    const clock = ctx.mock.method(AbortSignal, 'timeout', () => timeout.signal)
    const start = results.length
    reply = ({ signal }) =>
        new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new Error(key)), { once: true })
            timeout.abort()
        })
    await assert.rejects(t.invoke(query), /^Error: Serper request timed out$/)
    assert.deepEqual(
        clock.mock.calls.map(({ arguments: args }) => args),
        [[15000]]
    )
    assert.equal(results.length - start, 1)
})
