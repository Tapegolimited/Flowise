'use strict'
// The same calendar must retain its instants before and after the BullMQ parser change.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { createHash } = require('node:crypto')
const s = createRequire(require.resolve('../packages/server/package.json'))
const { getNextMillis, defaultRepeatStrategy } = s('bullmq')
const cron = createRequire(s.resolve('bullmq'))
const inputs = [
    ['*/15 * * * *', 'UTC'],
    ['0 9 * * 1-5', 'Europe/London'],
    ['0 45 10 * * 1,3,5', 'Asia/Kathmandu'],
    ['30 1 * * *', 'Europe/London'],
    ['30 2 * * *', 'America/New_York'],
    ['30 1 * * *', 'America/New_York'],
    ['0 11 L * *', 'UTC'],
    ['0 9 1,15,L * *', 'Australia/Sydney'],
    ['0 0 29 2 *', 'UTC'],
    ['0 0 * * 7', 'Asia/Tokyo'],
    ['5 0,30 9-16 * * 1-5', 'Europe/Paris'],
    ['45 15 13 * * 0', 'Pacific/Auckland'],
    ['0 9 1-7 * 2', 'UTC'],
    ['0 10 */3 * *', 'Europe/London']
]
const dates = [
    '2027-01-30T00:00:00Z',
    '2027-03-13T08:00:00Z',
    '2027-03-27T12:00:00Z',
    '2027-10-30T00:00:00Z',
    '2027-11-06T09:00:00Z',
    '2028-02-28T23:00:00Z'
]
const executions = []
for (const [pattern, tz] of inputs)
    for (const start of dates) {
        let now = Date.parse(start)
        const opts = { pattern, tz }
        const times = []
        for (let i = 0; i < 4; i++) {
            const next = defaultRepeatStrategy(now, opts)
            assert(Number.isFinite(next) && next > now, pattern + ' ' + tz)
            assert.equal(next, getNextMillis(now, opts))
            assert.equal(defaultRepeatStrategy(now, { ...opts, endDate: new Date(next - 1) }), undefined)
            times.push(new Date(next).toISOString())
            now = next
        }
        executions.push([pattern, tz, start, times])
    }
const digest = createHash('sha256').update(JSON.stringify(executions)).digest('hex')
console.log(
    JSON.stringify({
        schedules: inputs.length,
        startDates: dates.length,
        instants: executions.length * 4,
        bull: s('bullmq/package.json').version,
        parser: cron('cron-parser/package.json').version,
        digest
    })
)
assert.equal(digest, '6ef2236a654d257d413bdaf085dff4ea663fb9d7c8d5f785da592b1e300bf6d4')
if (process.env.TT_CALENDAR_DETAIL === '1') console.log(JSON.stringify(executions))
