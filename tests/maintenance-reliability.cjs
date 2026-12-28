'use strict'
const { seed, launch, graphs } = require('./maintenance-service.cjs')
const { randomUUID } = require('node:crypto')
const { setTimeout: delay } = require('node:timers/promises')
const assert = require('node:assert/strict')
async function waitFor(check) {
    for (let i = 0; i < 300; i++) {
        if (check()) return
        await delay(10)
    }
    throw Error('Missing expected transition in synthetic service')
}
async function main() {
    await seed()
    const service = await launch({ debug: process.env.TT_DIAGNOSTICS === '1' })
    const { events, predict, call, stop } = service
    const providers = () => events.filter((e) => e.event === 'provider').length
    const cancelled = () => events.filter((e) => e.event === 'transport-cancelled').length
    const rows = async (index, chat) =>
        JSON.parse((await call(index, 'read', '/api/v1/chatmessage/' + graphs[index] + '?chatId=' + chat, undefined, chat)).text).length
    try {
        for (const [index, id] of graphs.entries()) {
            const abort = (chat, abortScope) =>
                call(index, 'abort', '/api/v1/chatmessage/abort/' + id + '/' + chat, [], chat, '', { method: 'PUT', abortScope })
            for (const stream of [false, true]) {
                const chat = randomUUID()
                for (const question of ['rate-service-fixture', 'offline-outage-fixture']) {
                    const before = providers()
                    const response = await predict(index, chat, question, { stream })
                    assert.equal(providers() - before, 1)
                    if (stream) {
                        assert.equal(response.status, 200)
                        assert.equal((response.text.match(/"event":"error"/g) || []).length, 1)
                        assert.equal((response.text.match(/"event":"end"/g) || []).length, 1)
                    } else assert.equal(response.status, 500)
                    assert.doesNotMatch(response.text, /stack|Controlled outage|Bearer|fixture|lesson|\.ts|\.js/)
                }
                assert.equal(await rows(index, chat), 0)
            }
            for (const [disconnect, partial] of [
                [false, false],
                [true, false],
                [false, true]
            ]) {
                let visible = false
                const chat = randomUUID()
                const before = providers()
                const cancelledBefore = cancelled()
                const controller = new AbortController()
                const active = predict(index, chat, partial ? 'partial-service-fixture' : 'slow-service-fixture', {
                    stream: true,
                    signal: controller.signal,
                    onFirst: () => {
                        visible = true
                    }
                }).catch((e) => ({
                    aborted: e.name === 'AbortError'
                }))
                await waitFor(() => providers() > before && (!partial || visible))
                assert.equal((await predict(index, chat, 'duplicate', { stream: true })).status, 409)
                assert.equal((await abort(chat, false)).status, 403)
                if (!disconnect) assert.equal((await abort(chat, true)).status, 200)
                else controller.abort()
                const result = await active
                if (disconnect) assert(result.aborted)
                else {
                    assert.equal(result.status, 200)
                    assert.equal(result.text.includes('Synthetic'), partial)
                    assert.doesNotMatch(result.text, /lesson|\.ts|\.js|fixture|Bearer/)
                    assert.equal((result.text.match(/"event":"abort"/g) || []).length, 1)
                    assert.equal((result.text.match(/"event":"end"/g) || []).length, 1)
                }
                await waitFor(() => cancelled() > cancelledBefore)
                await delay(1250)
                assert.equal(providers(), before + 1)
                assert.equal(await rows(index, chat), 0)
                const recovery = await predict(index, chat, 'fresh after abort', { stream: true })
                assert.equal(recovery.status, 200)
                assert.match(recovery.text, /Synthetic/)
                assert.equal(await rows(index, chat), 2)
            }
        }
        assert.equal(events.filter((e) => e.event === 'unrecognised-fetch').length, 0)
        process.stdout.write(
            JSON.stringify({
                routes: graphs.length,
                deniedAborts: 6,
                conflicts: 6,
                controlledFailures: 8,
                disconnects: 2,
                explicitStops: 4,
                afterFirstToken: 2,
                providerStubs: providers(),
                transportCancellations: cancelled(),
                recoveries: 6,
                delayedWrites: 0
            }) + '\n'
        )
    } finally {
        if (process.env.TT_DIAGNOSTICS === '1') process.stdout.write(JSON.stringify({ events }) + '\n')
        assert.equal(await stop(), 0)
    }
}
main().catch((e) => {
    process.stderr.write([e.name, e.code, e.stack?.split('\n').find((s) => s.includes('maintenance-reliability.cjs'))].join(' ') + '\n')
    process.exitCode = 1
})
