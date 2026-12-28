'use strict'
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { connect, setup, issue, sessions } = require('./fixtures/pg-sessions.cjs')
let now = Date.parse('2026-12-01T00:00:00.000Z')
const instant = () => new Date(now)
const turn = (expected, tag = 'A') => ({
    id: randomUUID(),
    expected,
    question: tag + '-question-' + expected,
    answer: 'reply π ' + expected
})
const blocked = (data, code = 'DENIED') => assert.rejects(data, { code })
const ordered = (rows) => rows.map((t) => t.seq)
async function main() {
    let db = connect()
    try {
        const server = await setup(db)
        const approved = { org: randomUUID(), principal: randomUUID(), subject: randomUUID(), chat: randomUUID() }
        const a = await issue(db, approved)
        const others = await Promise.all(Object.keys(approved).map((key) => issue(db, { ...approved, [key]: randomUUID() })))
        let app = sessions(db, instant)
        assert.deepEqual(await app.read(a), [])
        const first = turn(1)
        const receipts = await Promise.all(Array.from({ length: 12 }, () => app.append(a, first)))
        assert.equal(receipts.filter((r) => r.inserted).length, 1)
        assert(receipts.every((r) => r.seq === 1))
        await blocked(app.append(a, { ...first, question: 'different' }), 'TURN_CONFLICT')
        await blocked(app.append(a, turn(3)), 'TURN_CONFLICT')
        await blocked(app.append(a, { ...turn(2), question: '' }), 'BAD_INPUT')
        await blocked(app.append(a, { ...turn(2), answer: 'x'.repeat(65537) }), 'BAD_INPUT')
        for (const key of Object.keys(approved)) {
            const wrong = { ...a, [key]: randomUUID() }
            await blocked(app.read(wrong))
            await blocked(app.export(wrong))
            await blocked(app.append(wrong, turn(2)))
            await blocked(app.clear(wrong))
            await blocked(app.erase(wrong))
        }
        for (const limit of [0, -1, 51, 1.1, '1']) await blocked(app.read(a, limit), 'BAD_INPUT')
        await Promise.all(others.map((g, i) => app.append(g, turn(1, 'B' + i))))
        await Promise.all(others.map(async (g, i) => assert.equal((await app.read(g))[0].question, 'B' + i + '-question-1')))
        for (let i = 2; i <= 24; i++) await app.append(a, turn(i))
        assert.deepEqual(ordered(await app.read(a)), [20, 21, 22, 23, 24])
        const page1 = await app.export(a)
        const page2 = await app.export(a, page1.at(-1).seq)
        assert.equal(page1.length, 20)
        assert.equal(page2.length, 4)
        assert.deepEqual(
            ordered([...page1, ...page2]),
            Array.from({ length: 24 }, (_, i) => i + 1)
        )
        assert.equal(page2.at(-1).answer, 'reply π 24')
        // Simulate an unavailable connection without killing any other session.
        await db.end()
        await blocked(app.read(a), 'MEMORY_UNAVAILABLE')
        await blocked(app.append(a, turn(25)), 'MEMORY_UNAVAILABLE')
        db = connect()
        app = sessions(db, instant)
        assert.equal((await app.read(a)).at(-1).seq, 24)
        assert.equal((await app.append(a, first)).inserted, false)
        now += 59 * 60 * 1000
        await app.append(a, turn(25))
        assert.deepEqual(ordered(await app.read(a)), [21, 22, 23, 24, 25])
        now += 60000
        assert.deepEqual(ordered(await app.read(a)), [25])
        assert.equal((await app.export(a)).length, 1)
        assert.equal(await app.expire(), 28)
        assert.equal(await app.expire(), 0)
        await blocked(app.append(a, first), 'TURN_CONFLICT')
        await app.append(others[0], turn(2, 'survivor'))
        const current = await app.clear(a)
        await blocked(app.append(a, turn(26)))
        await blocked(app.read(a))
        assert.deepEqual(await app.read(current), [])
        await app.append(current, turn(1, 'after-clear'))
        assert.equal((await app.read(current))[0].question, 'after-clear-question-1')
        assert.equal(await app.erase(current), 1)
        await blocked(app.read(current))
        await blocked(app.export(current))
        await blocked(app.append(current, turn(2)))
        assert.equal((await db.query('SELECT 1 FROM fixture.turns WHERE scope=$1', [current.scope])).rowCount, 0)
        assert.equal((await db.query('SELECT 1 FROM fixture.sessions WHERE scope=$1', [current.scope])).rowCount, 0)
        assert.equal((await app.read(others[0]))[0].question, 'survivor-question-2')
        const reopened = await issue(db, approved)
        assert.notEqual(reopened.scope, a.scope)
        assert.deepEqual(await app.read(reopened), [])
        process.stdout.write(
            JSON.stringify({
                passed: true,
                server,
                driver: require('../packages/components/node_modules/pg/package.json').version,
                scopes: 5,
                deniedOperations: 20,
                simultaneousDuplicates: 12,
                receiptsInserted: 1,
                exported: 24,
                reconnected: true,
                expired: 28,
                erased: true,
                lateOldGenerationDenied: true,
                liveReads: 0,
                liveWrites: 0
            }) + '\n'
        )
    } finally {
        if (!db.ended) await db.end()
    }
}
main().catch((e) => {
    process.stderr.write([e.name, e.code, e.stack?.split('\n').find((line) => line.includes('maintenance-postgres.cjs'))].join(' ') + '\n')
    process.exitCode = 1
})
