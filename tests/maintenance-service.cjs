'use strict'
const assert = require('node:assert/strict')
const path = require('node:path')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { randomUUID, generateKeyPairSync } = require('node:crypto')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { setTimeout: delay } = require('node:timers/promises')
const { createInterface } = require('node:readline')
const s = createRequire(path.resolve('packages/server/package.json'))
const jwt = s('jsonwebtoken')
const root = '/tmp/service'
const { localRequest } = require('./maintenance-loopback.cjs')
const user = randomUUID(),
    course = randomUUID()
const graphs = [randomUUID(), randomUUID()]
const targets = ['gemini-3.5-flash-lite', 'google/gemini-3.8-flash']
const { generateAPIKey, generateSecretHash } = s('./dist/utils/apiKey')
const nativeKey = generateAPIKey()
const cancelKey = generateAPIKey()
const keypair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const publicKeys = { fixture: keypair.publicKey.export({ type: 'spki', format: 'pem' }) }
const grants = graphs.flatMap((graph, i) =>
    ['predict', 'upload', 'read', 'abort', 'inventory', 'editor', 'tools', 'streaming'].map((operation) => {
        const operator = ['inventory', 'editor', 'tools'].includes(operation)
        return {
            id: operation + i,
            alias: 'lesson' + i,
            course,
            workspace: course,
            role: operator ? 'operator' : 'student',
            graph: operator ? 'operator' : graph,
            operation,
            issuer: 'fixture',
            origin: '',
            perMinute: 300,
            maxBytes: (operation === 'upload' ? 6 : 2) * 1024 * 1024,
            overrides: ['sessionId', 'vars', 'ttIndependentChatId', 'ttBoundSourceUploads']
        }
    })
)
const worker = randomUUID()
grants.push({ ...grants.find((r) => r.id === 'predict1'), id: 'job1', role: 'worker', alias: 'scheduled' })
const fixture = { version: 1, revision: 'offline', publicKeys, grants, concurrency: 3, queueMs: 5000 }
function guard() {
    assert.equal(process.env.TT_SERVICE_FIXTURE, '1')
    assert.equal(process.env.HOME, '/tmp')
    assert.equal(process.env.DATABASE_PATH, root + '/db')
    assert.equal(process.env.SECRETKEY_PATH, root + '/db')
    assert.equal(process.env.DATABASE_TYPE, 'sqlite')
    assert.equal(process.env.DISABLE_FLOWISE_TELEMETRY, 'true')
    assert.equal(process.env.HOST, '127.0.0.1')
    assert(!fs.existsSync('packages/server/.env'))
    assert(!process.env.FLOWISE_SECRETKEY_OVERWRITE)
    assert(!process.env.OPENAI_API_KEY && !process.env.E2B_APIKEY && !process.env.GOOGLE_API_KEY)
}
function graphData(index) {
    const data = JSON.parse(fs.readFileSync('packages/server/marketplaces/chatflows/Conversation Chain.json', 'utf8'))
    const model = data.nodes.find((n) => n.data.name === 'chatOpenAI')
    const kind = index ? 'chatOpenRouter' : 'chatGoogleGenerativeAI'
    model.data.name = kind
    model.data.type = index ? 'ChatOpenRouter' : 'ChatGoogleGenerativeAI'
    model.data.label = model.data.type
    model.data.baseClasses[0] = model.data.type
    model.data.inputs = {
        modelName: targets[index],
        temperature: '0.1',
        streaming: true,
        ...(index
            ? { openRouterApiKey: 'fixture-only', maxTokens: '256', basepath: 'https://fixture.invalid/v1' }
            : { googleGenerativeAPIKey: 'fixture-only', maxOutputTokens: '256' })
    }
    for (const n of data.nodes) {
        delete n.data.credential
        if (n.data.name === 'conversationChain') n.data.inputs.systemMessagePrompt = 'Answer with a synthetic lesson.'
    }
    return JSON.stringify({ nodes: data.nodes, edges: data.edges })
}
async function seed({ files = false } = {}) {
    guard()
    fs.mkdirSync(root + '/db', { recursive: true })
    const { init, getDataSource } = s('./dist/DataSource')
    await init()
    const db = getDataSource()
    await db.initialize()
    try {
        await db.runMigrations({ transaction: 'each' })
        assert.equal(await db.getRepository('ChatMessage').count(), 0)
        const actor = { createdBy: user, updatedBy: user }
        await db.getRepository('User').insert({ id: user, ...actor, name: 'Fixture', email: 'owner@example.invalid', status: 'unverified' })
        const org = await db.getRepository('Organization').save({ ...actor, name: 'Synthetic organisation' })
        await db.getRepository('Workspace').insert({ id: course, ...actor, name: 'Synthetic workspace', organizationId: org.id })
        const apiKeyId = 'synthetic-service'
        await db.getRepository('ApiKey').insert({
            id: apiKeyId,
            keyName: 'offline',
            workspaceId: course,
            apiKey: nativeKey,
            apiSecret: generateSecretHash(nativeKey),
            permissions: ['chatflows:view']
        })
        await db.getRepository('ApiKey').insert({
            id: 'synthetic-abort',
            keyName: 'cancel-only-via-signed-policy',
            workspaceId: course,
            apiKey: cancelKey,
            apiSecret: generateSecretHash(cancelKey),
            permissions: ['chatflows:update']
        })
        for (const [i, id] of graphs.entries()) {
            await db.getRepository('ChatFlow').insert({
                id,
                workspaceId: course,
                name: 'Synthetic lesson ' + i,
                flowData: graphData(i),
                ...(files
                    ? {
                          chatbotConfig: JSON.stringify({
                              fullFileUpload: {
                                  status: true,
                                  allowedUploadFileTypes: 'application/pdf,text/plain',
                                  pdfFile: { usage: 'perPage' }
                              }
                          })
                      }
                    : {}),
                apikeyid: apiKeyId,
                isPublic: false,
                deployed: false
            })
        }
    } finally {
        await db.destroy()
    }
}

async function launch({ guarded = true, invalid = false, limits = {}, debug = false } = {}) {
    guard()
    const t = performance.now()
    const config = { ...fixture, ...limits }
    if (guarded) fs.writeFileSync(root + '/grants.json', invalid ? 'null' : JSON.stringify(config), { mode: 0o600 })
    const env = { ...process.env, FLOWISE_SINGLE_ATTEMPT_MODELS: targets.join(',') }
    if (guarded) env.FLOWISE_ORIGIN_POLICY_FILE = root + '/grants.json'
    const events = []
    let log = ''
    const child = spawn(
        process.execPath,
        ['--require', path.resolve('tests/maintenance-provider.cjs'), 'packages/server/bin/run', 'start'],
        { env, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }
    )
    const close = once(child, 'close')
    createInterface({ input: child.stdio[3] }).on('line', (line) => events.push(JSON.parse(line)))
    let startupFault = false
    for (const p of [child.stdout, child.stderr])
        p.on('data', (b) => {
            const next = log + b.toString()
            if (/Error during initDatabase|Error during Data Source initialization|uncaughtException|unhandledRejection/.test(next))
                startupFault = true
            log = next.slice(-20000)
        })
    let ready = false
    for (let i = 0; i < 320 && child.exitCode === null; i++) {
        try {
            const response = await localRequest(3000, '/api/v1/ping', { signal: AbortSignal.timeout(900) })
            ready = response.status === 200 && (await response.text()) === 'pong'
        } catch {
            /* Early readiness or non-JSON response */
        }
        if (ready) break
        await delay(100)
    }
    const readyMs = Math.round(performance.now() - t)
    const stop = async () => {
        if (child.exitCode === null) child.kill('SIGTERM')
        const [code] = await close
        const paths = fs.existsSync(root + '/logs') ? fs.readdirSync(root + '/logs', { recursive: true }) : []
        const reports = paths
            .map((entry) => path.join(root, 'logs', entry))
            .filter((file) => fs.statSync(file).isFile() && file.endsWith('.log'))
        const all = [log, ...reports.map((file) => fs.readFileSync(file, 'utf8'))].join('\n')
        for (const value of [
            nativeKey,
            cancelKey,
            'x-flowise-approval',
            'fixture-only',
            'private-prompt-marker',
            'partial-service-fixture'
        ])
            assert(!all.includes(value), 'Synthetic marker in application logs')
        return code
    }
    if (invalid) {
        const status = await stop()
        assert(!ready && status !== 0 && log.includes('Origin policy unavailable'))
        return { refused: true }
    }
    if (!ready || startupFault) {
        await stop()
        throw Error(startupFault ? 'Synthetic application reported a startup error' : 'Synthetic application failed to boot')
    }
    const api = guarded ? s('./dist/security/OriginPolicy') : null
    async function call(index, operation, url, body, chat = '', object = '', options = {}) {
        const rule = config.grants.find((r) => r.id === (options.job ? 'job' : operation) + index)
        const actor = options.job ? worker : user
        const method = options.method || (body === undefined ? 'GET' : 'POST')
        const headers = {
            authorization: 'Bearer ' + (options.disabled ? 'disabled' : options.abortScope ? cancelKey : nativeKey),
            accept: '*/*'
        }
        const raw = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))
        if (body !== undefined) headers['content-type'] = options.type || 'application/json'
        if (guarded && !options.unsigned) {
            headers['x-flowise-grant'] = rule.id
            headers['x-flowise-approval'] = jwt.sign(
                {
                    iss: rule.issuer,
                    aud: 'flowise-origin',
                    jti: randomUUID(),
                    sub: actor,
                    owner: actor,
                    course,
                    workspace: rule.workspace,
                    alias: rule.alias,
                    grant: rule.id,
                    role: rule.role,
                    graph: rule.graph,
                    operation,
                    revision: config.revision,
                    resource: api.resourceDigest(rule.graph, chat, object),
                    proof: api.requestDigest({ method, url, headers }, raw)
                },
                keypair.privateKey,
                { algorithm: 'ES256', expiresIn: 30 }
            )
        }
        const start = performance.now()
        const response = await localRequest(3000, url, {
            method,
            headers,
            body: body === undefined ? undefined : raw,
            signal: options.signal || AbortSignal.timeout(debug ? 4500 : 15000)
        })
        const decoder = new TextDecoder()
        let text = '',
            first = null
        for await (const chunk of response.body) {
            text += decoder.decode(chunk, { stream: true })
            if (first === null && text.includes('Synthetic')) {
                first = performance.now() - start
                options.onFirst?.()
            }
        }
        text += decoder.decode()
        const total = performance.now() - start
        if (debug) {
            let data
            try {
                data = JSON.parse(text)
            } catch {
                /* Early readiness or non-JSON response */
            }
            const reason = String(data?.message || '')
                .replace(/[a-zA-Z0-9_-]{20,}/g, '[ref]')
                .slice(0, 180)
            process.stdout.write(
                JSON.stringify({
                    operation,
                    index,
                    status: response.status,
                    fields: data ? Object.keys(data).slice(0, 9) : [],
                    reason,
                    contentType: response.headers.get('content-type'),
                    chars: text.length,
                    synthetic: text.includes('Synthetic lesson'),
                    frames: text.match(/"event":"[a-z_]+"/gi)?.slice(0, 9)
                }) + '\n'
            )
        }
        return {
            status: response.status,
            text,
            total,
            first,
            kind: response.headers.get('content-type'),
            retryAfter: response.headers.get('retry-after')
        }
    }
    const predict = (index, chat, question = 'unit', options = {}) =>
        call(
            index,
            'predict',
            '/api/v1/prediction/' + graphs[index],
            { question, chatId: chat, streaming: !!options.stream, ...options.fields },
            chat,
            options.memory || '',
            options
        )
    return { predict, call, readyMs, stop, events, guarded }
}
async function acceptance() {
    await seed()
    assert((await launch({ invalid: true })).refused)
    const service = await launch({ debug: process.env.TT_DIAGNOSTICS === '1' })
    const { call, predict, events, stop, readyMs } = service
    try {
        assert.equal((await call(0, 'editor', '/', undefined, '', '/', { unsigned: true })).status, 401)
        assert.equal((await call(0, 'editor', '/', undefined, '', '/')).status, 200)
        const inventory = '/api/v1/chatflows'
        assert.equal((await call(0, 'inventory', inventory, undefined, '', inventory, { disabled: true })).status, 401)
        const tools = '/api/v1/tools'
        assert.equal((await call(0, 'tools', tools, undefined, '', tools)).status, 403)
        const result = await call(0, 'inventory', inventory, undefined, '', inventory)
        assert.equal(result.status, 200)
        for (const id of graphs) assert(result.text.includes(id))
        for (const [index, id] of graphs.entries()) {
            const chat = randomUUID()
            assert.equal((await predict(index, chat, 'unit', { unsigned: true })).status, 401)
            for (const stream of [false, true]) {
                const missing = await predict(index, chat, 'unit', { disabled: true, stream })
                assert.equal(missing.status, 401)
                assert.match(missing.kind, /application\/json/)
                assert.doesNotMatch(missing.text, /stack|[.]ts|[.]js|Services|Bearer/)
            }
            const standard = await predict(index, chat, 'private-prompt-marker')
            assert.equal(standard.status, 200)
            assert.equal(JSON.parse(standard.text).text, 'Synthetic lesson π')
            const stream = await predict(index, chat, 'follow up', { stream: true })
            assert.equal(stream.status, 200)
            assert.match(stream.kind, /text\/event-stream/)
            assert(stream.text.includes('Synthetic') && stream.text.includes('lesson π'))
            const history = await call(index, 'read', '/api/v1/chatmessage/' + id + '?chatId=' + chat, undefined, chat)
            assert.equal(history.status, 200)
            const rows = JSON.parse(history.text)
            assert.equal(rows.length, 4)
            assert(rows.every((row) => row.chatId === chat))
            const other = randomUUID()
            const absent = await call(index, 'read', '/api/v1/chatmessage/' + id + '?chatId=' + other, undefined, other)
            assert.equal(JSON.parse(absent.text).length, 0)
            const before = events.length
            assert.equal((await call(index, 'read', '/api/v1/chatmessage/' + id + '?chatId=' + chat, undefined, other)).status, 403)
            assert.equal(events.length, before)
        }
        assert.equal(events.filter((x) => x.event === 'provider').length, 4)
        assert.equal(events.filter((x) => x.event !== 'provider' && x.event !== 'offline-ranks').length, 0)
        const rankRequests = events.filter((x) => x.event === 'offline-ranks').length
        assert.equal(rankRequests, process.env.TT_EXPECT_RANK_FETCH === '1' ? 1 : 0)
        process.stdout.write(
            JSON.stringify({
                readyMs,
                invalidPolicyRefused: true,
                operators: 1,
                graphs: graphs.length,
                historyRows: 8,
                providerStubs: 4,
                rankRequests,
                externalRequests: 0
            }) + '\n'
        )
    } finally {
        if (process.env.TT_DIAGNOSTICS === '1') process.stdout.write(JSON.stringify({ events }) + '\n')
        assert.equal(await stop(), 0)
    }
}
module.exports = { guard, seed, launch, graphs, targets }
if (require.main === module)
    acceptance().catch((e) => {
        process.stderr.write(
            [
                e.name,
                e.code,
                e.message.replace(/[a-zA-Z0-9_-]{20,}/g, '[ref]').slice(0, 160),
                e.stack?.split('\n').find((x) => x.includes('maintenance-service.cjs'))
            ].join(' ') + '\n'
        )
        process.exitCode = 1
    })
