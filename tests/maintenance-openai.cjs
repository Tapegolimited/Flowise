'use strict'
// All provider transport is in memory. The beta namespace check is structural only.
const { test, after, before } = require('node:test')
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const { getEventListeners } = require('node:events')
const { setTimeout: wait } = require('node:timers/promises')
const c = createRequire(require.resolve('../packages/components/package.json'))
const server = createRequire(require.resolve('../packages/server/package.json'))
const key = 'suppressed-test-only'
const tag = 'Speech example π'
const saved = global.fetch
const socket = require('node:net').Socket.prototype
const connect = socket.connect
const bytes = Buffer.from([3, 5, 8, 13, 21, 34, 55, 89])
let count = 0,
    respond
before(() => {
    socket.connect = () => {
        throw new Error('No real network transport')
    }
    global.fetch = async (url, init) => {
        const r = new Request(url, init)
        // The SDK uses a local data URL once to detect native multipart support.
        if (r.url === 'data:,' && r.method === 'GET') return new Response('')
        count++
        assert.equal(new URL(r.url).origin, 'https://api.openai.com')
        assert.equal(r.headers.get('authorization'), 'Bearer ' + key)
        assert.equal(r.method, 'POST')
        return respond(r)
    }
})
after(() => {
    global.fetch = saved
    socket.connect = connect
})
function speech(ctx) {
    const { runWithAiTrace } = c('./dist/src/posthogAi')
    const { convertTextToSpeechStream } = c('./dist/src/textToSpeech')
    const { convertSpeechToText } = c('./dist/src/speechToText')
    const events = []
    ctx.mock.method(c('./dist/src/utils'), 'getCredentialData', async () => ({ openAIApiKey: key }))
    ctx.mock.method(c('./dist/src/storageUtils'), 'getFileFromStorage', async (file, org, flow, session) => {
        assert.deepEqual([file, org, flow, session], ['sample.wav', 'org', 'flow', 'session'])
        return Buffer.from(bytes)
    })
    const run = (signal, f) => runWithAiTrace((e) => events.push(e), 'speech-fixture', 1, 'speech', undefined, signal, f)
    const play = (ctl, chunks, voice, receive = () => {}, text = tag) =>
        run(ctl.signal, () =>
            convertTextToSpeechStream(
                text,
                { name: 'openai', voice },
                {},
                ctl,
                (format) => chunks.push(format),
                (chunk) => {
                    chunks.push(chunk)
                    receive()
                },
                () => chunks.push('end')
            )
        )
    const transcribe = (i) =>
        run(undefined, () =>
            convertSpeechToText(
                { name: 'sample.wav' },
                { name: 'openAIWhisper', language: 'en', temperature: '0.2', prompt: tag + i },
                { orgId: 'org', chatflowid: 'flow', chatId: 'session' }
            )
        )
    return { play, transcribe, events }
}
function checkTrace(events, n) {
    assert.equal(events.filter((e) => e.event === '$ai_trace').length, n)
    assert.equal(events.filter((e) => e.event === '$ai_generation').length, n)
    for (const forbidden of [key, tag, 'sample.wav', bytes.toString('base64'), 'transcription text', 'openAIApiKey'])
        assert(!JSON.stringify(events).includes(forbidden))
}
test('all 28 legacy symbol paths used by the compiled nodes and services remain present without making an Assistants call', () => {
    const groups = {
        'beta.assistants': 'create delete list retrieve update',
        'beta.threads': 'create delete retrieve',
        'beta.threads.messages': 'create list',
        'beta.threads.runs': 'cancel create list retrieve submitToolOutputs submitToolOutputsStream',
        files: 'content create list retrieve',
        vectorStores: 'create delete list retrieve update',
        'vectorStores.fileBatches': 'createAndPoll',
        'vectorStores.files': 'delete list'
    }
    for (const req of [c, server]) {
        const Client = req('openai').default
        const sdk = new Client({
            apiKey: key,
            maxRetries: 0,
            fetch: () => {
                throw new Error('No hosted call permitted')
            }
        })
        let n = 0
        for (const [name, methods] of Object.entries(groups)) {
            const obj = name.split('.').reduce((item, key) => item[key], sdk)
            for (const m of methods.split(' ')) {
                assert.equal(typeof obj[m], 'function', name + '.' + m)
                n++
            }
        }
        assert.equal(n, 28)
    }
    assert.equal(count, 0)
})
test('transcription keeps file bytes, file name, prompt, language and usage boundaries across 30 synthetic recordings', async (ctx) => {
    const { transcribe, events } = speech(ctx)
    const start = count
    for (let i = 0; i < 30; i++) {
        respond = async (request) => {
            assert.equal(new URL(request.url).pathname, '/v1/audio/transcriptions')
            const form = await request.formData()
            assert.equal(form.get('model'), 'whisper-1')
            assert.equal(form.get('prompt'), tag + i)
            assert.equal(form.get('language'), 'en')
            assert.equal(form.get('temperature'), '0.2')
            const file = form.get('file')
            assert.equal(file.name, 'sample.wav')
            assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes)
            return Response.json({ text: 'transcription text ' + i })
        }
        assert.equal(await transcribe(i), 'transcription text ' + i)
    }
    assert.equal(count - start, 30)
    checkTrace(events, 30)
})
test('thirty synthetic speech streams preserve voice, format, chunk boundaries, byte order and exactly one end', async (ctx) => {
    const { play, events } = speech(ctx)
    const start = count
    for (let i = 0; i < 30; i++) {
        const voice = ['alloy', 'ash', 'coral', 'sage', 'shimmer'][i % 5]
        const data = Buffer.alloc([1, 639, 640, 641, 1280, 1301][i % 6], i + 1)
        data[0] = 255
        respond = async (request) => {
            assert.equal(new URL(request.url).pathname, '/v1/audio/speech')
            assert.deepEqual(await request.json(), { model: 'gpt-4o-mini-tts', voice, input: tag + i, response_format: 'mp3' })
            return new Response(
                new ReadableStream({
                    start(controller) {
                        controller.enqueue(data.subarray(0, 1))
                        if (data.length > 1) controller.enqueue(data.subarray(1))
                        controller.close()
                    }
                })
            )
        }
        const stream = []
        const ctl = new AbortController()
        await play(ctl, stream, voice, undefined, tag + i)
        assert.equal(stream[0], 'mp3')
        assert.equal(stream.at(-1), 'end')
        assert.equal(stream.length, Math.ceil(data.length / 640) + 2)
        assert.deepEqual(Buffer.concat(stream.slice(1, -1)), data)
    }
    assert.equal(count - start, 30)
    checkTrace(events, 30)
})
test('pre-cancelled and interrupted playback emit no later end or provider replay', async (ctx) => {
    const { play } = speech(ctx)
    const start = count
    const cancelled = new AbortController()
    cancelled.abort()
    const none = []
    await assert.rejects(play(cancelled, none, 'alloy'), /aborted/)
    assert.deepEqual(none, [])
    assert.equal(start, count)
    const ctl = new AbortController(),
        chunks = []
    respond = () => new Response(Buffer.alloc(1920, 9))
    await assert.rejects(
        play(ctl, chunks, 'alloy', () => ctl.abort()),
        /aborted/
    )
    await wait(70)
    assert.equal(chunks.length, 2)
    assert.equal(count - start, 1)
})
test('cancellation on the last partial chunk does not signal success', async (ctx) => {
    const { play } = speech(ctx)
    const ctl = new AbortController(),
        chunks = []
    respond = () => new Response(bytes)
    await assert.rejects(
        play(ctl, chunks, 'ash', () => ctl.abort()),
        /aborted/
    )
    await wait(50)
    assert(!chunks.includes('end'))
})
test('provider stream error releases the rate timer and all local abort handlers', async (ctx) => {
    const { play } = speech(ctx)
    const ctl = new AbortController(),
        chunks = []
    const original = global.setTimeout
    let scheduled = 0
    ctx.mock.method(global, 'setTimeout', (cb, ms, ...args) => {
        if (ms === 20) scheduled++
        return original(cb, ms, ...args)
    })
    respond = () =>
        new Response(
            new ReadableStream({
                start(controller) {
                    controller.error(new Error('synthetic interruption'))
                }
            })
        )
    try {
        await assert.rejects(play(ctl, chunks, 'ash'), /synthetic interruption/)
        const before = scheduled
        await wait(85)
        assert.equal(scheduled - before, 0, 'leftover polling after error')
        assert.equal(getEventListeners(ctl.signal, 'abort').length, 0)
        assert.deepEqual(chunks, ['mp3'])
    } finally {
        ctl.abort()
    }
})
test('normal playback leaves no local abort listener on the caller signal', async (ctx) => {
    const { play } = speech(ctx)
    const ctl = new AbortController(),
        chunks = []
    respond = () => new Response(bytes)
    await play(ctl, chunks, 'alloy')
    assert.equal(getEventListeners(ctl.signal, 'abort').length, 0)
})
