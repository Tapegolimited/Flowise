'use strict'
// Run only with the companion offline container runner. It feeds synthetic state via memory.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: pause } = require('node:timers/promises')
const { createHash } = require('node:crypto')
const { resolve } = require('node:path')
const stage = process.argv[2]
const state = '/tmp/fixture/.flowise'
assert(['seed', 'restore', 'advance', 'restart', 'revert'].includes(stage))
assert.equal(process.env.TT_LOCAL_RECOVERY, '1')
assert.equal(process.env.DATABASE_PATH, state)
assert.equal(process.env.SECRETKEY_PATH, state)
assert.equal(process.env.HOST, '127.0.0.1')
assert.equal(process.env.DATABASE_TYPE, 'sqlite')
assert.equal(process.env.STORAGE_TYPE, 'local')
assert.equal(process.env.DISABLE_FLOWISE_TELEMETRY, 'true')
assert(!process.env.FLOWISE_SECRETKEY_OVERWRITE)
assert(!fs.existsSync('packages/server/.env'))
const s = createRequire(resolve('packages/server/package.json'))
const c = createRequire(resolve('packages/components/package.json'))
const hash = (value) => createHash('sha256').update(value).digest('hex')
const report = { stage }
const clock = () => Math.round(performance.now())
const flow = '00000000-0000-4000-8000-000000000001'
const session = '00000000-0000-4000-8000-000000000002'
const other = '00000000-0000-4000-8000-000000000003'
const synthetic = { testValue: 'unused-local-credential' }
const payload = Buffer.from('lesson fixture π')
const get = (path) => fetch('http://127.0.0.1:3000' + path, { signal: AbortSignal.timeout(2000) })
async function boot() {
    let log = ''
    const start = clock()
    const child = spawn(process.execPath, ['packages/server/bin/run', 'start'], { stdio: ['ignore', 'pipe', 'pipe'] })
    const close = once(child, 'close')
    for (const stream of [child.stdout, child.stderr])
        stream.on('data', (b) => {
            log += b.toString()
        })
    try {
        let ready = false
        for (let count = 0; count < 600; count++) {
            assert.equal(child.exitCode, null, 'startup exited early')
            try {
                const r = await get('/api/v1/ping')
                ready = r.ok && (await r.text()) === 'pong'
            } catch {}
            if (ready) break
            await pause(200)
        }
        report.readyMs = clock() - start
        assert(ready)
        assert.match(log, /All initialization steps completed successfully/)
        assert.match(log, /Database migrations completed successfully/)
        assert.doesNotMatch(log, /Error during initDatabase|Error during Data Source initialization|uncaughtException|unhandledRejection/)
        assert.match(log, /Synced 0 schedule/)
        const shell = await get('/')
        assert.equal(shell.status, 200)
        const src = (await shell.text()).match(/src="(\/assets\/[^"]+\.js)"/)?.[1]
        assert(src)
        const js = await get(src)
        assert.equal(js.status, 200)
        assert.match(js.headers.get('content-type'), /javascript/)
        await js.arrayBuffer()
        const checks = await Promise.all(
            Array.from({ length: 20 }, async () => {
                const r = await get('/api/v1/chatflows')
                await r.arrayBuffer()
                return r.status
            })
        )
        assert.deepEqual([...new Set(checks)], [401])
        report.unauthenticatedDenied = checks.length
    } finally {
        child.kill('SIGTERM')
        const [code] = await close
        assert.equal(code, 0, 'expected a graceful drain')
    }
}
async function check() {
    await boot()
    const { init, getDataSource } = s('./dist/DataSource')
    const { encryptCredentialData, decryptCredentialData } = s('./dist/utils')
    const storage = c('./dist/src/storageUtils')
    const { IndexFlatL2 } = c('faiss-node')
    const { NodesPool } = s('./dist/NodesPool')
    const pool = new NodesPool()
    await pool.initialize()
    const nodes = Object.keys(pool.componentNodes).sort()
    const credentials = Object.keys(pool.componentCredentials).sort()
    assert(nodes.length > 100 && credentials.length > 50)
    Object.assign(report, {
        nodes: nodes.length,
        nodeDigest: hash(JSON.stringify(nodes)),
        credentials: credentials.length,
        credentialDigest: hash(JSON.stringify(credentials))
    })
    await init()
    const ds = getDataSource()
    await ds.initialize()
    try {
        const migrations = await ds.query('SELECT name FROM migrations ORDER BY id')
        assert.equal(await ds.showMigrations(), false)
        report.migrations = migrations.length
        report.migrationDigest = hash(JSON.stringify(migrations))
        assert.equal((await ds.query('PRAGMA integrity_check'))[0].integrity_check, 'ok')
        const history = ds.getRepository('ChatMessage')
        const creds = ds.getRepository('Credential')
        const add = async (who, id) => {
            const data = { role: 'userMessage', chatflowid: flow, content: 'turn-' + id, chatType: 'INTERNAL', chatId: who, sessionId: who }
            return history.save(history.create(data))
        }
        const rows = async (who) => (await history.findBy({ chatId: who, sessionId: who, chatflowid: flow })).map((x) => x.content).sort()
        if (stage === 'seed') {
            assert.equal(await history.count(), 0)
            const owner = '00000000-0000-4000-8000-000000000004'
            const actor = { createdBy: owner, updatedBy: owner }
            await ds
                .getRepository('User')
                .insert({ id: owner, ...actor, name: 'Fixture', email: 'owner@example.invalid', status: 'unverified' })
            const org = await ds.getRepository('Organization').save({ ...actor, name: 'Fixture Organization' })
            await ds.getRepository('Workspace').insert({ id: flow, ...actor, name: 'Fixture Workspace', organizationId: org.id })
            await ds
                .getRepository('ChatFlow')
                .insert({
                    id: flow,
                    name: 'Fixture flow',
                    workspaceId: flow,
                    flowData: '{"nodes":[],"edges":[]}',
                    isPublic: false,
                    deployed: false
                })
            await creds.save(
                creds.create({
                    name: 'local-recovery',
                    credentialName: 'fixture',
                    workspaceId: flow,
                    encryptedData: await encryptCredentialData(synthetic)
                })
            )
            await add(session, 0)
            await add(other, 999)
            await storage.addSingleFileToStorage('text/plain', payload, 'lesson.txt', flow, session)
            const idx = new IndexFlatL2(3)
            idx.add([1, 0, 0, 0, 1, 0, 0, 0, 1])
            idx.write(state + '/index.faiss')
        }
        const cred = await creds.findOneByOrFail({ name: 'local-recovery', workspaceId: flow })
        assert.deepEqual(await decryptCredentialData(cred.encryptedData), synthetic)
        assert.equal(await creds.count(), 1)
        assert.deepEqual(await storage.getFileFromStorage('lesson.txt', flow, session), payload)
        await assert.rejects(storage.getFileFromStorage('lesson.txt', flow, other))
        const idx = IndexFlatL2.read(state + '/index.faiss')
        assert.equal(idx.ntotal(), 3)
        assert.equal(idx.search([0, 1, 0], 1).labels[0], 1)
        if (stage === 'advance') {
            assert.deepEqual(await rows(session), ['turn-0'])
            for (let n = 1; n <= 20; n++) await add(session, n)
        }
        const count = stage === 'seed' || stage === 'restore' ? 1 : 21
        assert.deepEqual(await rows(session), Array.from({ length: count }, (_, i) => 'turn-' + i).sort())
        assert.deepEqual(await rows(other), ['turn-999'])
        assert.equal(await history.count(), count + 1)
        report.acknowledgedRows = count + 1
        report.fileScope = true
        report.faiss = true
        report.decrypt = true
        assert.deepEqual(await ds.query('PRAGMA foreign_key_check'), [])
        const checks = await ds.query('PRAGMA wal_checkpoint(TRUNCATE)')
        assert.equal(checks[0].busy, 0)
    } finally {
        await ds.destroy()
    }
}
check()
    .then(() => {
        fs.writeFileSync('/tmp/result', JSON.stringify(report))
        process.exit(0)
    })
    .catch((e) => {
        console.error(
            stage,
            e.name,
            e.message?.slice(0, 120),
            e.stack
                ?.split('\n')
                .filter((l) => l.includes('maintenance-recovery'))
                .join(' ')
                .slice(0, 240)
        )
        process.exit(1)
    })
