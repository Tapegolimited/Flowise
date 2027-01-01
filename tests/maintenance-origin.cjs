'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { once } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { randomUUID, generateKeyPairSync } = require('node:crypto')
const server = require('node:module').createRequire(require.resolve('../packages/server/package.json'))
const { guardedServer } = server('./dist/security/Origin')
const { OriginPolicy, requestDigest, resourceDigest, loadPolicy } = server('./dist/security/OriginPolicy')
const { Admission } = server('./dist/security/Admission')
const jwt = server('jsonwebtoken')
const actor = randomUUID(),
    course = randomUUID(),
    graph = randomUUID()
const auth = 'Bearer local-fixture'
const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
const pem = keys.publicKey.export({ type: 'spki', format: 'pem' })
const operations = [
    'predict',
    'abort',
    'read',
    'download',
    'upload',
    'feedback',
    'change-feedback',
    'speak',
    'silence',
    'config',
    'streaming',
    'inventory',
    'editor',
    'tools',
    'settings',
    'mcp'
]
function settings(options = {}) {
    const grants = operations.map((id) => {
        const role = ['inventory', 'editor', 'tools', 'settings'].includes(id) ? 'operator' : id === 'mcp' ? 'worker' : 'student'
        return {
            id,
            issuer: 'synthetic',
            alias: 'lesson',
            course,
            workspace: course,
            role,
            operation: id,
            graph: role === 'operator' ? 'operator' : graph,
            origin: '',
            maxBytes: 8192,
            perMinute: 120,
            overrides: ['vars', 'sessionId', 'ttIndependentChatId']
        }
    })
    return { version: 1, revision: 'trial-1', publicKeys: { synthetic: pem }, grants, concurrency: 2, queueMs: 250, ...options }
}
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const waitFor = async (check) => {
    for (let i = 0; i < 200; i++) {
        if (check()) return
        await delay(5)
    }
    throw new Error('Missing expected transition')
}
async function setup(t, config = settings()) {
    const received = []
    const parked = []
    const native = http.createServer(async (req, res) => {
        let value = ''
        for await (const chunk of req) value += chunk.toString()
        received.push({ url: req.url, method: req.method, value, headers: req.headers })
        if (req.headers.authorization !== auth) {
            res.writeHead(401)
            res.end()
            return
        }
        if (value.includes('"hold"')) {
            parked.push(res)
            return
        }
        if (value.includes('"stream"')) {
            res.writeHead(200, { 'content-type': 'text/event-stream' })
            res.write('data: first\n\n')
            await delay(5)
            res.end('data: last\n\n')
            return
        }
        res.end('ok')
    })
    const outer = await guardedServer(native, config)
    assert.equal(typeof native.address(), 'string')
    assert.equal(fs.statSync(path.dirname(native.address())).mode & 0o777, 0o700)
    outer.listen(0, '127.0.0.1')
    await once(outer, 'listening')
    t.after(async () => {
        for (const p of parked) if (!p.writableEnded) p.end('stop')
        outer.closeAllConnections()
        await new Promise((resolve) => outer.close(resolve))
    })
    const call = ({ url, method = 'GET', headers = {}, raw = Buffer.alloc(0), signal }) =>
        new Promise((resolve, reject) => {
            const req = http.request(
                { host: '127.0.0.1', port: outer.address().port, path: url, method, headers, signal, agent: false },
                (res) => {
                    let text = ''
                    res.on('data', (v) => {
                        text += v
                    })
                    res.once('end', () => resolve({ status: res.statusCode, text, headers: res.headers }))
                    res.once('error', reject)
                }
            )
            req.once('error', reject)
            req.end(raw)
        })
    const make = (id, method, url, body, resource, change = {}) => {
        const rule = config.grants.find((r) => r.id === id)
        const raw = Buffer.isBuffer(body) ? body : body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body))
        const headers = {
            authorization: auth,
            'content-length': String(raw.length),
            'x-flowise-grant': id,
            ...(raw.length ? { 'content-type': 'application/json' } : {}),
            ...change.headers
        }
        const now = Math.floor(Date.now() / 1000)
        const approval = jwt.sign(
            {
                iat: now,
                exp: now + 25,
                iss: rule.issuer,
                aud: 'flowise-origin',
                jti: randomUUID(),
                sub: actor,
                owner: actor,
                course,
                workspace: rule.workspace,
                alias: rule.alias,
                graph: rule.graph,
                revision: config.revision,
                role: rule.role,
                grant: id,
                operation: rule.operation,
                resource,
                proof: requestDigest({ method, url, headers }, raw),
                ...change.claims
            },
            keys.privateKey,
            { algorithm: 'ES256' }
        )
        return { method, url, headers: { ...headers, 'x-flowise-approval': approval }, raw }
    }
    const predict = (question = 'unit', change = {}, payload = {}) =>
        make(
            'predict',
            'POST',
            '/api/v1/prediction/' + graph,
            { question, chatId: 'chat', ...payload },
            resourceDigest(graph, 'chat'),
            change
        )
    const stop = () => make('abort', 'PUT', '/api/v1/chatmessage/abort/' + graph + '/chat', [], resourceDigest(graph, 'chat'))
    return { call, make, predict, stop, received, parked, native }
}

test('invalid policy, unreviewed grants, wildcard origins and excessive queues fail before listening', () => {
    assert.throws(() => new Admission(0, 1))
    assert.throws(() => new Admission(1, 5001))
    assert.throws(() => loadPolicy(''))
    const file = path.join(os.tmpdir(), randomUUID())
    try {
        for (const text of ['', 'null', '{']) {
            fs.writeFileSync(file, text, { mode: 0o600 })
            assert.throws(() => loadPolicy(file), /malformed/)
        }
    } finally {
        fs.unlinkSync(file)
    }
    for (const bad of [
        { role: 'unknown' },
        { operation: 'create-key' },
        { role: 'parent', operation: 'read' },
        { role: 'tutor', operation: 'upload' },
        { origin: '*' },
        { course: '*' },
        { maxBytes: -1 },
        { overrides: ['unreviewed'] }
    ]) {
        const config = settings()
        Object.assign(config.grants[0], bad)
        assert.throws(() => new OriginPolicy(config))
    }
    const p = settings()
    p.grants.push({ ...p.grants[0] })
    assert.throws(() => new OriginPolicy(p))
})
test('anonymous health only and signed request bindings preserve native authentication', async (t) => {
    const { call, predict, received } = await setup(t)
    assert.equal((await call({ url: '/api/v1/ping' })).text, 'pong')
    for (const url of [
        '/',
        '/api/v1/tools',
        '/api/v1/credentials',
        '/api/v1/variables',
        '/api/v1/chatflows',
        '/api/v1/mcp-server/' + graph,
        '/api/v1/prediction/' + graph
    ])
        assert.equal((await call({ url })).status, 401)
    const valid = predict('unit', {
        headers: {
            'x-tt-ai-trace': 'signed-trace-fixture',
            'x-flowise-workspace': 'untrusted',
            'x-flowise-graph': 'untrusted',
            'x-forwarded-for': '192.0.2.1',
            'x-extra': 'fixture'
        }
    })
    assert.equal((await call(valid)).status, 200)
    assert.equal((await call(valid)).status, 403)
    for (const key of ['x-flowise-grant', 'x-flowise-approval', 'x-extra', 'x-forwarded-for']) assert(!received[0].headers[key])
    assert.equal(received[0].headers.authorization, auth)
    assert.equal(received[0].headers['x-flowise-workspace'], course)
    assert.equal(received[0].headers['x-flowise-graph'], graph)
    assert.equal(received[0].headers['x-tt-ai-trace'], 'signed-trace-fixture')
    assert.equal(received[0].value, valid.raw.toString())
    const badNative = predict('unit', { headers: { authorization: 'Bearer intentionally-disabled' } })
    assert.equal((await call(badNative)).status, 401)
    assert.equal(received.length, 2)
})
test('deny the wrong actor, stale grants, method, path, credential, query, origin, scope, content type or body', async (t) => {
    const { call, predict, make, received } = await setup(t)
    const past = Math.floor(Date.now() / 1000) - 100
    for (const claims of [
        { owner: randomUUID() },
        { course: '' },
        { course: randomUUID() },
        { workspace: randomUUID() },
        { role: 'parent' },
        { graph: randomUUID() },
        { alias: 'unapproved' },
        { operation: 'read' },
        { aud: 'another' },
        { revision: 'old' },
        { grant: 'read' },
        { iat: past, exp: past + 10 },
        { resource: resourceDigest(graph, 'other') }
    ]) {
        assert([401, 403].includes((await call(predict('unit', { claims }))).status))
    }
    for (const headers of [
        { origin: 'https://fixture.invalid' },
        { 'x-request-from': 'internal' },
        { cookie: 'untrusted=1' },
        { 'content-type': 'text/plain' },
        { authorization: '' }
    ])
        assert.equal((await call(predict('unit', { headers }))).status, 403)
    for (const mutate of [
        (r) => {
            r.method = 'PUT'
        },
        (r) => {
            r.url += '?scope=other'
        },
        (r) => {
            r.url = '/api/v1/tools'
        },
        (r) => {
            r.headers.authorization = 'Bearer changed'
        },
        (r) => {
            r.headers['x-tt-ai-trace'] = 'different'
        },
        (r) => {
            r.raw = Buffer.from(r.raw.toString().replace('unit', 'diff'))
        }
    ]) {
        const req = predict()
        mutate(req)
        assert.equal((await call(req)).status, 403)
    }
    assert.equal((await call(predict('x'.repeat(8300)))).status, 413)
    assert.equal((await call(predict('unit', {}, { history: Array(513).fill(1) }))).status, 413)
    assert.equal((await call(predict('unit', {}, { overrideConfig: { provider: 'unused' } }))).status, 403)
    for (const fields of [{ evaluation: true }, { evaluationRunId: 'private' }, { streaming: 'unspecified' }])
        assert.equal((await call(predict('unit', {}, fields))).status, 403)
    const query = '/api/v1/chatmessage/' + graph + '?chatId=chat'
    assert.equal((await call(make('read', 'GET', query + '&chatId=other', undefined, resourceDigest(graph, 'chat')))).status, 403)
    assert.equal((await call(make('read', 'GET', query, undefined, resourceDigest(graph, 'other')))).status, 403)
    assert.equal(received.length, 0)
})
test('reading PDF override requires an explicit prediction grant', async (t) => {
    const path = '/api/v1/prediction/' + graph
    const payload = {
        question: 'Help with this page',
        chatId: 'chat',
        overrideConfig: {
            sessionId: 'memory',
            ttBoundSourceUploads: true,
            ttReadingPdf: { name: 'tt-hub-26-123456789abc.pdf', sha256: '123456789abc' + '0'.repeat(52), bytes: 256 }
        }
    }
    for (const enabled of [false, true]) {
        const config = settings()
        const grant = config.grants.find((item) => item.operation === 'predict')
        grant.overrides.push('ttBoundSourceUploads')
        if (enabled) grant.overrides.push('ttReadingPdf')
        const { call, make, received } = await setup(t, config)
        const result = await call(make('predict', 'POST', path, payload, resourceDigest(graph, 'chat', 'memory')))
        assert.equal(result.status, enabled ? 200 : 403)
        assert.equal(received.length, enabled ? 1 : 0)
    }
})
test('chat and memory identities, fresh allocations and streamed events stay distinct', async (t) => {
    const { call, make, predict, received } = await setup(t)
    const path = '/api/v1/prediction/' + graph
    const payload = { question: 'follow up', chatId: 'chat', overrideConfig: { sessionId: 'memory', vars: { sessionId: 'memory' } } }
    const valid = make('predict', 'POST', path, payload, resourceDigest(graph, 'chat', 'memory'))
    assert.equal((await call(valid)).status, 200)
    assert.deepEqual(JSON.parse(received[0].value), payload)
    assert.equal((await call(make('predict', 'POST', path, payload, resourceDigest(graph, 'chat', 'other')))).status, 403)
    delete payload.chatId
    payload.overrideConfig.ttIndependentChatId = true
    assert.equal((await call(make('predict', 'POST', path, payload, resourceDigest(graph, '', 'memory')))).status, 200)
    const response = await call(predict('stream'))
    assert.equal(response.text, 'data: first\n\ndata: last\n\n')
    assert.equal(response.headers['content-type'], 'text/event-stream')
})
test('only designated resource pairs reach history, attachment, speech, feedback, management and MCP handlers', async (t) => {
    const { call, make, received } = await setup(t)
    const chat = resourceDigest(graph, 'chat')
    const speech = { chatflowId: graph, chatId: 'chat', chatMessageId: 'item' }
    const item = resourceDigest(graph, 'chat', 'item')
    const file = Buffer.from(
        '--fixture\r\nContent-Disposition: form-data; name="files"; filename="fixture.pdf"\r\n\r\noffline\r\n--fixture--\r\n'
    )
    const cases = [
        ['read', 'GET', 'chatmessage/' + graph + '?chatId=chat', undefined, chat],
        ['read', 'GET', 'chatmessage/' + graph + '?chatId=chat&sessionId=memory', undefined, resourceDigest(graph, 'chat', 'memory')],
        ['abort', 'PUT', 'chatmessage/abort/' + graph + '/chat', [], chat],
        [
            'upload',
            'POST',
            'attachments/' + graph + '/chat',
            file,
            chat,
            { headers: { 'content-type': 'multipart/form-data; boundary=fixture' } }
        ],
        [
            'download',
            'GET',
            'get-upload-file?chatflowId=' + graph + '&chatId=chat&fileName=math.pdf',
            undefined,
            resourceDigest(graph, 'chat', 'math.pdf')
        ],
        ['speak', 'POST', 'text-to-speech/generate', speech, item],
        ['silence', 'POST', 'text-to-speech/abort', speech, item],
        ['feedback', 'POST', 'feedback/' + graph, { chatflowid: graph, chatId: 'chat', messageId: 'item' }, item],
        ['change-feedback', 'PUT', 'feedback/item', { chatId: 'chat' }, item],
        ['config', 'GET', 'public-chatbotConfig/' + graph, undefined, resourceDigest(graph)],
        ['streaming', 'GET', 'chatflows-streaming/' + graph, undefined, resourceDigest(graph)],
        ['inventory', 'GET', 'chatflows', undefined, resourceDigest('operator', '', '/api/v1/chatflows')],
        ['tools', 'GET', 'tools', undefined, resourceDigest('operator', '', '/api/v1/tools')],
        ['settings', 'GET', 'settings', undefined, resourceDigest('operator', '', '/api/v1/settings')],
        ['mcp', 'POST', 'mcp/' + graph, { jsonrpc: '2.0', method: 'tools/list' }, resourceDigest(graph, '', 'tools/list')]
    ]
    for (const [id, method, suffix, body, resource, change] of cases) {
        const url = '/api/v1/' + suffix
        assert.equal((await call(make(id, method, url, body, resource, change))).status, 200, id)
        assert.equal((await call(make(id, method, url, body, resourceDigest(graph, 'other'), change))).status, 403, id)
    }
    assert.equal((await call(make('editor', 'GET', '/', undefined, resourceDigest('operator', '', '/')))).status, 200)
    assert.equal(
        (
            await call(
                make(
                    'mcp',
                    'POST',
                    '/api/v1/mcp/' + graph,
                    { jsonrpc: '2.0', method: 'tools/call' },
                    resourceDigest(graph, '', 'tools/call')
                )
            )
        ).status,
        403
    )
    assert.equal(received.length, cases.length + 1)
})
test('one actor cannot consume the other actor quota, and cancellation bypasses a saturated lane', async (t) => {
    const p = settings({ concurrency: 1, queueMs: 150 })
    p.grants[0].perMinute = 1
    const { call, predict, stop, received, parked } = await setup(t, p)
    const waiting = call(predict('hold'))
    await waitFor(() => parked.length === 1)
    assert.equal((await call(predict())).status, 429)
    assert.equal((await call(stop())).status, 200)
    const other = randomUUID()
    const next = call(predict('next', { claims: { sub: other, owner: other } }))
    parked[0].end('ok')
    assert.equal((await waiting).status, 200)
    assert.equal((await next).status, 200)
    assert.equal(received.length, 3)
})
test('one waiting place, no duplicate work after busy response, cancellation and recovery', async (t) => {
    const { call, predict, parked, received } = await setup(t, settings({ concurrency: 1, queueMs: 150 }))
    const pending = call(predict('hold'))
    await waitFor(() => parked.length === 1)
    const waiting = call(predict())
    await delay(20)
    const busy = await call(predict())
    assert.equal(busy.status, 429)
    assert.equal(JSON.parse(busy.text).error, 'busy')
    assert.equal((await waiting).status, 429)
    assert.equal(received.length, 1)
    const controller = new AbortController()
    const cancelled = call({ ...predict(), signal: controller.signal })
    await delay(15)
    controller.abort()
    await assert.rejects(cancelled, { name: 'AbortError' })
    parked[0].end('ok')
    assert.equal((await pending).status, 200)
    assert.equal((await call(predict())).status, 200)
    assert.equal(received.length, 2)
})
test('an unavailable native listener returns one unavailable outcome', async (t) => {
    const { call, predict, native } = await setup(t)
    await new Promise((resolve) => native.close(resolve))
    assert.equal((await call({ url: '/api/v1/ping' })).status, 503)
    const response = await call(predict())
    assert.equal(response.status, 502)
    assert.equal(JSON.parse(response.text).error, 'unavailable')
})
