'use strict'
// Preload only in the synthetic, offline application container.
const assert = require('node:assert/strict')
const { writeSync } = require('node:fs')
const { setTimeout: delay } = require('node:timers/promises')
assert.equal(process.env.TT_SERVICE_FIXTURE, '1')
assert.equal(process.env.HOST, '127.0.0.1')
assert.equal(process.env.DATABASE_PATH, '/tmp/service/db')
const event = (data) => writeSync(3, JSON.stringify(data) + '\n')
if (process.env.TT_CAPACITY_PROBE === '1') {
    const { Admission } = require('../packages/server/dist/security/Admission')
    const enter = Admission.prototype.enter
    Admission.prototype.enter = async function (signal) {
        const start = performance.now()
        const admission = enter.call(this, signal)
        event({ event: 'fixture-queue', ...this.counts() })
        const lease = await admission
        event({ event: 'fixture-admission', ok: !!lease, wait: performance.now() - start })
        return lease
    }
}
if (process.env.TT_LOOP_PROBE === '1') {
    const { PerformanceObserver } = require('node:perf_hooks')
    const observer = new PerformanceObserver((entries) => {
        for (const entry of entries.getEntries()) {
            if (entry.duration >= 1) event({ event: 'fixture-gc', duration: entry.duration })
        }
    })
    observer.observe({ entryTypes: ['gc'] })
    let previous = performance.now()
    setInterval(() => {
        const now = performance.now()
        if (now - previous >= 8) event({ event: 'fixture-loop', duration: now - previous - 5 })
        previous = now
    }, 5).unref()
}
const sse = (data) => 'data: ' + JSON.stringify(data) + '\n\n'
global.fetch = async (input, init) => {
    const url = new URL(input?.url || String(input))
    const address = url.hostname
    if (address === 'tiktoken.pages.dev' && process.env.TT_EXPECT_RANK_FETCH === '1') {
        const encoding = url.pathname.split('/').pop().split('.')[0]
        assert.match(encoding, /^(?:gpt2|p50k_(?:base|edit)|cl100k_base|r50k_base|o200k_base)$/)
        const resolver = require('node:module').createRequire(require.resolve('../packages/components/package.json'))
        const data = resolver('@dqbd/tiktoken/encoders/' + encoding + '.json')
        event({ event: 'offline-ranks', encoding })
        return new Response(JSON.stringify(data.default || data), { headers: { 'content-type': 'application/json' } })
    }
    const google = address === 'generativelanguage.googleapis.com'
    const open = address === 'fixture.invalid'
    if (!google && !open) {
        event({
            event: 'unrecognised-fetch',
            ...(process.env.TT_DIAGNOSTICS === '1'
                ? {
                      domain: address.slice(-72),
                      modules: String(new Error().stack)
                          .split('\n')
                          .slice(2, 7)
                          .map((s) => s.split('node_modules/').pop().split('/').slice(-2).join('/').slice(0, 75))
                  }
                : {})
        })
        throw Error('Synthetic provider only')
    }
    const body = JSON.parse(init?.body || (await input.clone().text()))
    const streaming = google ? url.pathname.includes('streamGenerateContent') : !!body.stream
    const name = google ? url.pathname.split('/models/')[1]?.split(':')[0] : body.model
    const allowed = ['gemini-2.5-flash', 'gemini-3.5-flash-lite', 'google/gemini-3.8-flash', 'google/gemini-3.6-flash']
    assert(allowed.includes(name))
    const fixture = JSON.stringify(body)
    const text = 'Synthetic lesson π'
    const count = google ? body.contents?.length : body.messages?.length
    const throttled = fixture.includes('rate-service-fixture')
    const failure = throttled || fixture.includes('offline-outage-fixture')
    const slow = fixture.includes('slow-service-fixture')
    const partial = fixture.includes('partial-service-fixture')
    event({ event: 'provider', name, streaming, count, slow, failure })
    if (failure)
        return new Response(
            JSON.stringify({
                error: {
                    code: throttled ? 429 : 503,
                    status: throttled ? 'RESOURCE_EXHAUSTED' : 'UNAVAILABLE',
                    message: 'Controlled outage'
                }
            }),
            {
                status: throttled ? 429 : 503,
                headers: { 'content-type': 'application/json' }
            }
        )
    const chunk = (value, end = false) =>
        google
            ? {
                  candidates: [
                      { index: 0, content: { role: 'model', parts: [{ text: value }] }, ...(end ? { finishReason: 'STOP' } : {}) }
                  ],
                  ...(end ? { usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 4, totalTokenCount: 16 } } : {})
              }
            : {
                  id: 'offline',
                  created: 1,
                  model: name,
                  object: streaming ? 'chat.completion.chunk' : 'chat.completion',
                  choices: [
                      {
                          index: 0,
                          [streaming ? 'delta' : 'message']: { role: 'assistant', content: value },
                          finish_reason: end ? 'stop' : null
                      }
                  ],
                  ...(end ? { usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } } : {})
              }
    const signal = init?.signal || input?.signal
    if (slow || partial) signal?.addEventListener('abort', () => event({ event: 'transport-cancelled', name }), { once: true })
    await delay(fixture.includes('blocked-sink-fixture') ? 6200 : slow ? 1200 : Number(process.env.TT_WAIT_MS || 15), null, { signal })
    if (!streaming) return new Response(JSON.stringify(chunk(text, true)), { headers: { 'content-type': 'application/json' } })
    return new Response(
        new ReadableStream({
            async start(controller) {
                try {
                    const write = (data) => controller.enqueue(new TextEncoder().encode(data))
                    write(sse(chunk('Synthetic ')))
                    await delay(partial ? 1200 : 12, null, { signal })
                    write(sse(chunk('lesson π', true)))
                    if (!google) write('data: [DONE]\n\n')
                    controller.close()
                } catch {
                    controller.error(Error('cancelled'))
                }
            }
        }),
        { headers: { 'content-type': 'text/event-stream' } }
    )
}
