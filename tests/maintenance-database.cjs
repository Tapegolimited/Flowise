'use strict'
// Cross-version application storage trial. Run only on the disposable companion socket with no network.
const { strict: assert } = require('node:assert')
const { createRequire } = require('node:module')
const { createHash, randomUUID } = require('node:crypto')
const { readFileSync, existsSync } = require('node:fs')
const { join, dirname } = require('node:path')
const s = createRequire(require.resolve('../packages/server/package.json'))
const stage = process.argv[2]
assert(['seed', 'advance', 'revert', 'restart'].includes(stage))
assert.equal(process.env.TT_PG_FIXTURE, '1')
assert(existsSync('/var/run/postgresql/.s.PGSQL.5432'))
assert.equal(process.env.HOME, '/tmp')
for (const name of [
    'PGHOST',
    'PGPASSWORD',
    'DATABASE_URL',
    'DATABASE_HOST',
    'DATABASE_PASSWORD',
    'DATABASE_SSL',
    'DATABASE_SSL_KEY_BASE64'
])
    assert(!process.env[name])
Object.assign(process.env, {
    DATABASE_TYPE: 'postgres',
    DATABASE_HOST: '/var/run/postgresql',
    DATABASE_NAME: 'memory_fixture',
    DATABASE_USER: 'memory_fixture',
    DATABASE_PASSWORD: 'local-only',
    DATABASE_PORT: '5432',
    DISABLE_FLOWISE_TELEMETRY: 'true',
    LOG_PATH: '/tmp'
})
const { init, getDataSource } = s('./dist/DataSource')
const { ChatMessage } = s('./dist/database/entities/ChatMessage')
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const version = (name) => JSON.parse(readFileSync(join(dirname(s.resolve(name)), 'package.json'))).version
const started = performance.now()
const flow = '00000000-0000-4000-8000-000000000012'
const chat = '00000000-0000-4000-8000-000000000013'
const index = ['seed', 'advance', 'revert', 'restart'].indexOf(stage)
const row = (i) => ({
    id: randomUUID(),
    role: i % 2 === 0 ? 'userMessage' : 'apiMessage',
    chatflowid: flow,
    content: "π learner's synthetic " + i,
    chatType: 'EXTERNAL',
    chatId: chat,
    sessionId: chat,
    sourceDocuments: '[]'
})
const format = (result) => result.map((a) => a.content).sort()
async function main() {
    await init()
    const db = getDataSource()
    assert.equal(db.options.synchronize, false)
    await db.initialize()
    try {
        const [server] = await db.query(
            "select current_database() as db, current_setting('listen_addresses') addresses, current_setting('server_version') version"
        )
        assert.equal(server.db, 'memory_fixture')
        assert.equal(server.addresses, '')
        const before = await db.showMigrations()
        assert.equal(before, index === 0)
        const applied = await db.runMigrations({ transaction: 'each' })
        const list = (await db.query('SELECT name FROM migrations ORDER BY id')).map((m) => m.name)
        // Frozen 4079351 control on the pinned PostgreSQL 16.15 fixture.
        assert.equal(list.length, 60)
        assert.equal(hash(list), '0fdf65ae63e22055629fc70ca8107a9f9580eb899b195ea368cf7c33f9f68b49')
        assert.deepEqual(
            list,
            db.migrations.map((m) => m.constructor.name).sort((a, b) => Number(a.slice(-13)) - Number(b.slice(-13)))
        )
        assert.equal(applied.length, index === 0 ? list.length : 0)
        assert.equal(await db.showMigrations(), false)
        assert.equal((await db.runMigrations({ transaction: 'each' })).length, 0)
        const columns = await db.query(
            "SELECT table_name,column_name,is_nullable,udt_name,column_default FROM information_schema.columns WHERE table_schema='public' ORDER BY table_name,ordinal_position"
        )
        assert.equal(hash(columns), '8cf2613c77b9f926c764a12043e296ad797a9bc9e572f8e63e742d027881ef32')
        const read = () => db.getRepository(ChatMessage).findBy({ chatId: chat, chatflowid: flow })
        const expected = Array.from({ length: index }, (_, i) => row(i).content).sort()
        assert.deepEqual(format(await read()), expected)
        await assert.rejects(
            db.transaction(async (manager) => {
                await manager.getRepository(ChatMessage).insert(row(99))
                throw new Error('rollback fixture')
            }),
            /rollback fixture/
        )
        assert.deepEqual(format(await read()), expected)
        const next = row(index)
        await db.getRepository(ChatMessage).insert(next)
        await assert.rejects(db.getRepository(ChatMessage).insert(next), (e) => e.code === '23505')
        expected.push(next.content)
        assert.deepEqual(format(await read()), expected.sort())
        assert.deepEqual(await db.getRepository(ChatMessage).findBy({ chatId: randomUUID() }), [])
        await db.destroy()
        await db.initialize()
        assert.deepEqual(format(await read()), expected)
        assert.equal(await db.showMigrations(), false)
        const sessions = await Promise.all(
            Array.from({ length: 12 }, (_, k) => db.query('SELECT $1::int AS n, $2::text AS content', [k, row(k).content]).then(([r]) => r))
        )
        for (let i = 0; i < sessions.length; i++) assert.deepEqual(sessions[i], { n: i, content: row(i).content })
        console.log(
            'DB_TRIAL ' +
                JSON.stringify({
                    stage,
                    pg: s('pg/package.json').version,
                    orm: version('typeorm'),
                    postgres: server.version,
                    migrations: list.length,
                    applied: applied.length,
                    namesHash: hash(list),
                    columns: columns.length,
                    schemaHash: hash(columns),
                    retained: expected.length,
                    parallel: sessions.length,
                    rolledBack: true,
                    reconnected: true,
                    elapsedMs: Math.round(performance.now() - started)
                })
        )
    } finally {
        if (db.isInitialized) await db.destroy()
    }
}
main().catch((e) => {
    console.error(e)
    process.exitCode = 1
})
