'use strict'
const { seed, launch, targets } = require('./maintenance-service.cjs')
const { randomUUID } = require('node:crypto')
const { readFileSync } = require('node:fs')
const { createInterface } = require('node:readline')
const { setTimeout: pause } = require('node:timers/promises')
const assert = require('node:assert/strict')
const send = (data) => process.stdout.write('METRIC ' + JSON.stringify(data) + '\n')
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
async function main() {
    assert(['0', '1'].includes(process.env.TT_GUARDED))
    assert.equal(process.env.TT_WAIT_MS, '150')
    await seed()
    const instance = await launch({ guarded: process.env.TT_GUARDED === '1' })
    try {
        await pause(100)
        send({ ready: instance.readyMs, node: process.version, guarded: instance.guarded, idle: snapshot() })
        const lines = createInterface({ input: process.stdin })
        for await (const line of lines) {
            if (line === 'end') break
            const { route, width, batch } = JSON.parse(line)
            assert([0, 1].includes(route) && [1, 3].includes(width) && Number.isSafeInteger(batch) && batch >= 0)
            const from = instance.events.length
            const start = snapshot()
            let high = start.memory
            const tick = setInterval(() => {
                high = Math.max(high, snapshot().memory)
            }, 10)
            const outcomes = await Promise.all(
                Array.from({ length: width }, async (_, i) => {
                    try {
                        const result = await instance.predict(
                            route,
                            randomUUID(),
                            'Synthetic maths case ' + (batch * width + i) + '. Evaluate 7 times 5.',
                            { stream: true }
                        )
                        const data = result.text
                            .split('\n')
                            .filter((v) => v.startsWith('data:'))
                            .map((v) => JSON.parse(v.slice(5)))
                        const reply = data
                            .filter((row) => row.event === 'token')
                            .map((row) => row.data)
                            .join('')
                        const valid =
                            result.status === 200 &&
                            result.kind?.includes('text/event-stream') &&
                            result.first !== null &&
                            reply === 'Synthetic lesson π' &&
                            data.filter((row) => row.event === 'end').length === 1 &&
                            data.filter((row) => row.event === 'metadata').length === 1 &&
                            !data.some((row) => row.event === 'error' || row.event === 'abort')
                        return {
                            i,
                            status: result.status,
                            valid: !!valid,
                            first: result.first,
                            total: result.total,
                            terminal: data.at(-1)?.event,
                            firstEvent: data[0]?.event
                        }
                    } catch (error) {
                        return { i, valid: false, error: error.name }
                    }
                })
            )
            clearInterval(tick)
            const end = snapshot()
            await pause(15)
            const all = instance.events.slice(from)
            const events = all.filter((e) => !e.event.startsWith('fixture-'))
            const maximum = (key) => Math.max(0, ...all.filter((e) => e.event === key).map((e) => e.duration))
            const requests = events.filter((e) => e.event === 'provider')
            send({
                route,
                width,
                batch,
                outcomes,
                events: events.map((e) => e.event),
                correctModel: requests.every((e) => e.name === targets[route] && e.streaming && !e.slow && !e.failure),
                started: width,
                providerCount: requests.length,
                start,
                end,
                ...(process.env.TT_LOOP_PROBE === '1' ? { loopLagMs: maximum('fixture-loop'), gcMs: maximum('fixture-gc') } : {}),
                peakBytes: Math.max(high, end.memory),
                cpuCores: (end.cpuUs - start.cpuUs) / (1000 * (end.when - start.when))
            })
        }
    } finally {
        assert.equal(await instance.stop(), 0)
    }
}
main().catch((e) => {
    process.stderr.write(
        JSON.stringify({
            type: e.name,
            code: e.code,
            at: e.stack?.split('\n').find((x) => x.includes('maintenance-latency.cjs') || x.includes('maintenance-service.cjs'))
        }) + '\n'
    )
    process.exitCode = 1
})
