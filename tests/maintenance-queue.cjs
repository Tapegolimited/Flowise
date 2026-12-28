'use strict'
// Requires an ephemeral, otherwise empty Redis instance inside a network-disabled namespace.
const { strict: assert } = require('node:assert')
const { createRequire } = require('node:module')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const s = createRequire(require.resolve('../packages/server/package.json'))
const stage = process.argv[2]
const idx = ['seed', 'upgrade', 'revert', 'restart'].indexOf(stage)
assert(idx >= 0)
assert.equal(process.env.TT_QUEUE_FIXTURE, '1')
assert.equal(process.env.HOME, '/tmp')
assert(!process.env.REDIS_URL && !process.env.REDIS_PASSWORD)
assert.equal(process.env.REDIS_HOST, '127.0.0.1')
assert.equal(process.env.REDIS_PORT, '6379')
const { BaseQueue } = s('./dist/queue/BaseQueue')
const { ScheduleQueue } = s('./dist/queue/ScheduleQueue')
const Redis = s('ioredis')
const connection = { host: '127.0.0.1', port: 6379, maxRetriesPerRequest: null }
let active = 0,
    peak = 0,
    retries = 0
const counts = new Map()
const timeout = setTimeout(() => {
    console.error('Fixture deadline exceeded')
    process.exit(1)
}, 45000)
class Probe extends BaseQueue {
    getQueue() {
        return this.queue
    }
    getQueueName() {
        return this.queue.name
    }
    async processJob({ key }) {
        assert.match(key, /^[a-z0-9-]{1,50}$/)
        counts.set(key, (counts.get(key) || 0) + 1)
        active++
        peak = Math.max(active, peak)
        try {
            if (key === 'retry-' + stage && retries++ === 0) throw new Error('Synthetic read failed once')
            if (key === 'fail-' + stage) throw new Error('Synthetic permanent failure')
            await delay(25)
            return { result: key }
        } finally {
            active--
        }
    }
}
async function run() {
    const db = new Redis(connection)
    const q = new Probe('fixture', connection)
    const queue = q.getQueue(),
        events = q.getQueueEvents()
    const schedule = new ScheduleQueue('fixture-schedule', connection, {})
    const scheduled = schedule.getQueue()
    const report = { stage, bullmq: s('bullmq/package.json').version, ioredis: s('ioredis/package.json').version }
    try {
        const info = await db.info('server')
        report.redis = info.match(/redis_version:([0-9.]+)/)[1]
        assert.equal((await db.config('GET', 'bind'))[1], '127.0.0.1')
        await Promise.all([
            events.waitUntilReady(),
            queue.waitUntilReady(),
            scheduled.waitUntilReady(),
            schedule.getQueueEvents().waitUntilReady(),
            schedule.redisPublisher.connect()
        ])
        assert.equal(await db.get('last-stage'), idx === 0 ? null : String(idx - 1))
        const waiting = await queue.getWaiting()
        assert.equal(waiting.length, idx === 0 ? 0 : 1)
        if (idx > 0) {
            assert.equal(waiting[0].data.key, 'carry-' + (idx - 1))
            const before = await scheduled.getJobSchedulers()
            assert.equal(before.length, 1)
            assert.equal(before[0].pattern, '0 9 * * 1-5')
        }
        const record = {
            id: 'synthetic-record',
            targetId: 'synthetic-flow',
            workspaceId: 'synthetic-workspace',
            cronExpression: '0 9 * * 1-5',
            timezone: 'Europe/London'
        }
        await schedule.upsertJobScheduler(record)
        await schedule.upsertJobScheduler(record)
        let records = await scheduled.getJobSchedulers()
        assert.equal(records.length, 1)
        assert.equal(records[0].tz, record.timezone)
        assert.equal(records[0].pattern, record.cronExpression)
        report.schedulers = records.length
        const first = await q.addJob({ id: 'turn-' + stage, key: 'first-' + stage })
        const second = await q.addJob({ id: 'turn-' + stage, key: 'second-' + stage })
        assert.equal(first.name, second.name)
        assert.notEqual(first.id, second.id)
        const dedup = await Promise.all(
            Array.from({ length: 10 }, () => queue.add('read-only', { key: 'one-' + stage }, { jobId: 'unique-' + stage }))
        )
        assert.equal(new Set(dedup.map((j) => j.id)).size, 1)
        const retry = await queue.add('repeat-safe-read', { key: 'retry-' + stage }, { attempts: 2, backoff: { type: 'fixed', delay: 20 } })
        const failure = await q.addJob({ key: 'fail-' + stage })
        const jobs = await Promise.all(Array.from({ length: 10 }, (_, i) => q.addJob({ key: 'job-' + i + '-' + stage })))
        const expected = [...waiting, first, second, dedup[0], retry, ...jobs]
        const verify = Promise.all([
            ...expected.map(async (j) => assert.deepEqual(await j.waitUntilFinished(events, 15000), { result: j.data.key })),
            assert.rejects(failure.waitUntilFinished(events, 15000), /Synthetic permanent failure/)
        ])
        const worker = q.createWorker()
        report.defaultConcurrency = worker.concurrency
        if (typeof s('./dist/queue/BaseQueue').workerConcurrency === 'function') {
            assert.equal(worker.concurrency, 1)
        }
        await worker.waitUntilReady()
        await verify
        assert.equal(retries, 2)
        assert.equal(counts.get('fail-' + stage), 1)
        assert.equal(counts.get('one-' + stage), 1)
        assert.equal(counts.get('first-' + stage), 1)
        assert.equal(counts.get('second-' + stage), 1)
        assert.equal(active, 0)
        report.arrivals = expected.length + 1
        report.peak = peak
        assert(peak > 0 && peak <= report.defaultConcurrency)
        report.readAttempts = retries
        report.dedupSubmitted = dedup.length
        report.dedupProcessed = counts.get('one-' + stage)
        const client = await queue.client
        const ready = once(client, 'ready')
        client.disconnect(true)
        await ready
        assert.equal(await client.ping(), 'PONG')
        const after = await q.addJob({ key: 'reconnected-' + stage })
        assert.deepEqual(await after.waitUntilFinished(events, 8000), { result: 'reconnected-' + stage })
        report.reconnected = true
        const running = once(worker, 'active')
        const last = await q.addJob({ key: 'drained-' + stage })
        const done = last.waitUntilFinished(events, 8000)
        const [current] = await running
        assert.equal(current.id, last.id)
        await worker.close()
        assert.deepEqual(await done, { result: 'drained-' + stage })
        assert.equal(active, 0)
        assert.equal(await queue.getActiveCount(), 0)
        assert.equal(await queue.getWaitingCount(), 0)
        report.drained = true
        if (idx < 3) await q.addJob({ key: 'carry-' + idx })
        else {
            await schedule.removeJobScheduler(record.id)
            assert.equal((await scheduled.getJobSchedulers()).length, 0)
        }
        await db.set('last-stage', String(idx))
        report.carryReceived = waiting.length
        console.log('QUEUE_TRIAL ' + JSON.stringify(report))
    } finally {
        if (q.getWorker()) await q.getWorker().close()
        await Promise.all([
            events.close(),
            queue.close(),
            schedule.getQueueEvents().close(),
            scheduled.close(),
            schedule.redisPublisher.disconnect(),
            db.quit()
        ])
    }
}
run()
    .then(() => clearTimeout(timeout))
    .catch((e) => {
        console.error(e)
        process.exit(1)
    })
