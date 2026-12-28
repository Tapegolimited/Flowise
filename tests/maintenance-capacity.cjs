'use strict'
// A real service and multipart parser, two private synthetic graphs and no egress.
const { seed, launch, graphs } = require('./maintenance-service.cjs')
const { randomUUID } = require('node:crypto')
const { readFileSync, readdirSync } = require('node:fs')
const path = require('node:path')
const { setTimeout: pause } = require('node:timers/promises')
const assert = require('node:assert/strict')
const report = (data) => process.stdout.write('CAPACITY ' + JSON.stringify(data) + '\n')
function snapshot() {
    const file = (name) => readFileSync('/sys/fs/cgroup/' + name, 'utf8').trim()
    const cpu = Object.fromEntries(
        file('cpu.stat')
            .split('\n')
            .map((row) => row.split(' '))
    )
    return {
        when: performance.now(),
        memory: Number(file('memory.current')),
        peak: Number(file('memory.peak')),
        cpuUs: Number(cpu.usage_usec),
        periods: Number(cpu.nr_periods),
        throttled: Number(cpu.nr_throttled),
        cpuMax: file('cpu.max'),
        memoryMax: file('memory.max')
    }
}

const fixture = (name) => readFileSync(path.join(__dirname, 'fixtures', 'pdf', name + '.pdf'))
const original = fixture('multi')
async function main() {
    process.env.TT_CAPACITY_PROBE = '1'
    await seed({ files: true })
    const { call, predict, stop, readyMs, events } = await launch({ debug: process.env.TT_DIAGNOSTICS === '1' })
    const saved = () => readdirSync('/tmp/service/files', { recursive: true }).filter((name) => name.endsWith('/fixture.pdf'))
    const upload = (chat, data, options = {}) => {
        const boundary = 'boundary' + randomUUID()
        const body = Buffer.concat([
            Buffer.from(
                '--' +
                    boundary +
                    '\r\nContent-Disposition: form-data; name="files"; filename="fixture.pdf"\r\nContent-Type: application/pdf\r\n\r\n'
            ),
            data,
            Buffer.from('\r\n--' + boundary + '--\r\n')
        ])
        return call(0, 'upload', '/api/v1/attachments/' + graphs[0] + '/' + chat, body, options.boundChat || chat, '', {
            type: 'multipart/form-data; boundary=' + boundary,
            ...options
        })
    }
    function textResult(response) {
        assert.equal(response.status, 200)
        const rows = JSON.parse(response.text)
        assert.equal(rows.length, 1)
        assert.equal(rows[0].content, 'Résumé page une\nÜber page trois')
    }
    function lesson(response, stream) {
        assert.equal(response.status, 200)
        if (stream) {
            assert.match(response.kind, /text\/event-stream/)
            const rows = response.text
                .split('\n')
                .filter((v) => v.startsWith('data:'))
                .map((v) => JSON.parse(v.slice(5)))
            assert.equal(
                rows
                    .filter((r) => r.event === 'token')
                    .map((r) => r.data)
                    .join(''),
                'Synthetic lesson π'
            )
            assert.equal(rows.filter((r) => r.event === 'end').length, 1)
            assert(!rows.some((r) => r.event === 'error' || r.event === 'abort'))
        } else assert.equal(JSON.parse(response.text).text, 'Synthetic lesson π')
    }
    const waitUntil = async (condition) => {
        const start = performance.now()
        while (!condition() && performance.now() - start < 3000) await pause(5)
        assert(condition(), 'service did not reach expected state')
    }
    const providers = () => events.filter((e) => e.event === 'provider').length
    const stream = () => predict(0, randomUUID(), 'slow-service-fixture', { stream: true })
    const job = () => predict(1, randomUUID(), 'slow-service-fixture', { job: true })
    async function sample(name, run) {
        const from = events.length
        const start = snapshot()
        let high = start.memory
        const tick = setInterval(() => {
            high = Math.max(high, snapshot().memory)
        }, 10)
        let responses
        try {
            responses = await run()
        } finally {
            clearInterval(tick)
        }
        const end = snapshot()
        await pause(25)
        const window = events.slice(from)
        const waits = window.filter((e) => e.event === 'fixture-admission')
        report({
            name,
            startBytes: start.memory,
            peakBytes: Math.max(high, end.memory),
            incrementBytes: Math.max(high, end.memory) - start.memory,
            highWaterBytes: end.peak,
            duration: Math.round(end.when - start.when),
            cpuCores: +((end.cpuUs - start.cpuUs) / (1000 * (end.when - start.when))).toFixed(3),
            cpuPeriods: end.periods - start.periods,
            throttled: end.throttled - start.throttled,
            maxActive: Math.max(0, ...window.map((e) => e.active || 0)),
            maxWaiting: Math.max(0, ...window.map((e) => e.waiting || 0)),
            admitted: waits.filter((e) => e.ok).length,
            rejected: waits.filter((e) => !e.ok).length,
            queueMs: waits.map((e) => Math.round(e.wait)),
            providerCalls: window.filter((e) => e.event === 'provider').length,
            timings: responses.map((r) => ({
                status: r.status,
                ms: Math.round(r.total),
                first: r.first === null ? null : Math.round(r.first)
            }))
        })
        if (name === 'full-queue') {
            assert.equal(waits.filter((e) => !e.ok).length, 1)
            assert.equal(waits.filter((e) => e.ok).length, 6)
            assert.equal(waits.filter((e) => e.ok && e.wait > 200 && e.wait < 5000).length, 3)
        }
    }
    try {
        await pause(250)
        report({ readyMs, idle: snapshot() })
        await sample('one-stream', async () => {
            const r = await stream()
            lesson(r, true)
            return [r]
        })
        const chat = randomUUID()
        await sample('one-pdf', async () => {
            const r = await upload(chat, original)
            textResult(r)
            return [r]
        })
        await sample('one-job', async () => {
            const r = await job()
            lesson(r, false)
            return [r]
        })
        await sample('two-stream-job', async () => {
            const results = await Promise.all([stream(), job()])
            lesson(results[0], true)
            lesson(results[1], false)
            return results
        })
        await sample('three-stream-job-upload', async () => {
            const results = await Promise.all([stream(), job(), upload(randomUUID(), original)])
            lesson(results[0], true)
            lesson(results[1], false)
            textResult(results[2])
            return results
        })
        await sample('full-queue', async () => {
            const from = events.length,
                attempts = providers()
            const active = Promise.all([stream(), job(), stream()])
            await waitUntil(() => providers() === attempts + 3)
            const pending = Promise.all(Array.from({ length: 3 }, () => predict(0, randomUUID())))
            await waitUntil(() => events.slice(from).some((e) => e.waiting === 3))
            const refusal = await predict(0, randomUUID())
            assert.equal(refusal.status, 429)
            assert.deepEqual(JSON.parse(refusal.text), { error: 'busy' })
            const completed = await active,
                delayed = await pending
            completed.forEach((r, i) => lesson(r, i !== 1))
            delayed.forEach((r) => lesson(r, false))
            assert.equal(providers(), attempts + 6)
            return [...completed, ...delayed, refusal]
        })
        await sample('deadline', async () => {
            const attempts = providers()
            const active = Promise.all(
                Array.from({ length: 3 }, () => predict(0, randomUUID(), 'blocked-sink-fixture', { signal: AbortSignal.timeout(15000) }))
            )
            await waitUntil(() => providers() === attempts + 3)
            const refusal = await predict(0, randomUUID(), 'unit', { signal: AbortSignal.timeout(14000) })
            assert.equal(refusal.status, 429)
            assert.deepEqual(JSON.parse(refusal.text), { error: 'busy' })
            assert.equal(refusal.retryAfter, '5')
            assert(refusal.total >= 4950 && refusal.total < 6000)
            const done = await active
            done.forEach((r) => lesson(r, false))
            assert.equal(providers(), attempts + 3)
            return [...done, refusal]
        })
        await sample('recovery', async () => {
            const r = await predict(0, randomUUID())
            lesson(r, false)
            return [r]
        })
        const owners = saved()
        assert.equal(owners.length, 2)
        assert.equal((await upload(chat, original, { boundChat: randomUUID() })).status, 403)
        assert.equal((await upload(chat, original, { disabled: true })).status, 401)
        assert.equal((await upload(chat, original, { unsigned: true })).status, 401)
        for (const [data, expected, status] of [
            [fixture('image'), 'NO_TEXT', 400],
            [fixture('encrypted'), 'ENCRYPTED', 400],
            [Buffer.from('%PDF-1.4\nincomplete\n'), 'CORRUPT', 400],
            [fixture('over'), 'TOO_LARGE', 413],
            [Buffer.concat([original, Buffer.alloc(5 * 1024 * 1024 + 1 - original.length)]), 'TOO_LARGE', 413]
        ]) {
            const failure = await upload(chat, data)
            assert.equal(failure.status, status)
            const safe = JSON.parse(failure.text)
            assert.equal(safe.code, expected)
            assert.equal(safe.success, false)
            assert.equal(safe.statusCode, status)
            assert(safe.message?.length > 10)
            assert.doesNotMatch(failure.text, /\/tmp|[.]js|stack|fixture|Bearer|Services/)
            assert.deepEqual(saved(), owners)
            owners.forEach((name) => assert.deepEqual(readFileSync(path.join('/tmp/service/files', name)), original))
        }
        assert.equal(events.filter((e) => e.event === 'unrecognised-fetch').length, 0)
        report({ passed: true, denials: 3, typedFailures: 5, acceptedOriginalsPreserved: owners.length, providerCalls: providers() })
    } finally {
        assert.equal(await stop(), 0)
    }
}
main().catch((error) => {
    process.stderr.write(
        [
            error.name,
            error.code,
            error.stack?.split('\n').find((x) => x.includes('maintenance-capacity.cjs')),
            typeof error.actual === 'number' ? error.actual : '',
            typeof error.expected === 'number' ? error.expected : ''
        ].join(' ') + '\n'
    )
    process.exitCode = 1
})
