'use strict'
const { test } = require('node:test')
const { once } = require('node:events')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const server = createRequire(require.resolve('../packages/server/package.json'))
const components = createRequire(require.resolve('../packages/components/package.json'))
const sdk = '@modelcontextprotocol/sdk/'
const { Client } = components(sdk + 'client/index.js')
const { StreamableHTTPClientTransport } = components(sdk + 'client/streamableHttp.js')
const { Server } = server(sdk + 'server/index.js')
const { StreamableHTTPServerTransport } = server(sdk + 'server/streamableHttp.js')
const { ListToolsRequestSchema, CallToolRequestSchema } = server(sdk + 'types.js')
const express = server('express')
const { localRequest } = require('./maintenance-loopback.cjs')

async function listen(t, app) {
    const s = app.listen(0, '127.0.0.1')
    await once(s, 'listening')
    t.after(() => {
        s.closeAllConnections()
        s.close()
    })
    return s.address().port
}
test('loopback fixtures reject other origins and refuse redirects', async (t) => {
    const app = express()
    app.get('/', (_req, res) => res.redirect('/next'))
    const port = await listen(t, app)
    for (const route of ['//example.org', '/\\example.org', 'https://example.org']) assert.throws(() => localRequest(port, route))
    await assert.rejects(localRequest(port, '/'), TypeError)
})
test('Express 4 matches optional route IDs, applies byte limits and respects a configured trusted proxy', async (t) => {
    const app = express()
    app.use(express.json({ limit: 32 }))
    app.post('/prediction/:id?', (req, res) => res.json({ id: req.params.id, ip: req.ip }))
    app.use((err, req, res, next) => res.sendStatus(err.status || 500))
    const port = await listen(t, app)
    const post = (route, body = '{}') =>
        localRequest(port, route, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '192.0.2.12' },
            body
        })
    assert.deepEqual(await (await post('/prediction')).json(), { ip: '127.0.0.1' })
    app.set('trust proxy', 'loopback')
    assert.deepEqual(await (await post('/prediction/demo')).json(), { ip: '192.0.2.12', id: 'demo' })
    assert.equal((await post('/prediction/demo/extra')).status, 404)
    assert.equal((await post('/prediction/demo', JSON.stringify({ message: 'x'.repeat(33) }))).status, 413)
    assert.equal((await post('/prediction/demo', '{')).status, 400)
})
test('Streamable HTTP MCP client and server can negotiate, list and call a single fixture tool', { timeout: 12000 }, async (t) => {
    const app = express()
    app.use(express.json({ limit: '16kb' }))
    const port = await listen(t, app)
    const session = new Server({ name: 'test-service', version: '1.0.0' }, { capabilities: { tools: {} } })
    let executions = 0
    session.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{ name: 'fixture', description: 'test', inputSchema: { type: 'object', properties: {} } }]
    }))
    session.setRequestHandler(CallToolRequestSchema, async (req) => {
        assert.equal(req.params.name, 'fixture')
        executions++
        return { content: [{ type: 'text', text: 'ok' }] }
    })
    const incoming = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'test-session', enableJsonResponse: true })
    await session.connect(incoming)
    app.all('/mcp', async (req, res) => {
        if (req.get('Authorization') !== 'Bearer fixture') return res.sendStatus(401)
        await incoming.handleRequest(req, res, req.body)
    })
    const client = new Client({ name: 'test-client', version: '1.0.0' })
    const target = new URL('http://127.0.0.1/mcp')
    target.port = String(port)
    t.after(async () => {
        await client.close()
        await session.close()
    })
    assert.equal((await localRequest(port, '/mcp', { method: 'POST' })).status, 401)
    const outgoing = new StreamableHTTPClientTransport(target, { requestInit: { headers: { Authorization: 'Bearer fixture' } } })
    await client.connect(outgoing)
    assert.equal((await client.listTools()).tools[0].name, 'fixture')
    assert.equal((await client.callTool({ name: 'fixture', arguments: {} })).content[0].text, 'ok')
    assert.equal(executions, 1)
    await outgoing.terminateSession()
})

// Run only the pinned local CLI against a loopback-only synthetic MCP server. No service credentials or tools.
for (const mode of ['sse', 'streamableHttp']) {
    test('Supergateway ' + mode + ' preserves tool discovery and redacts header values', { timeout: 20000 }, async (t) => {
        const { StdioClientTransport } = components(sdk + 'client/stdio.js')
        const { SSEServerTransport } = server(sdk + 'server/sse.js')
        const app = express()
        app.use(express.json({ limit: '16kb' }))
        const target = new URL('http://127.0.0.1/fixture')
        target.port = String(await listen(t, app))
        const session = new Server({ name: 'local-test', version: '1.0.0' }, { capabilities: { tools: {} } })
        const tool = { name: 'local_read', description: 'Fixture schema', inputSchema: { type: 'object', properties: {} } }
        let calls = 0
        session.setRequestHandler(ListToolsRequestSchema, async () => {
            calls++
            return { tools: [tool] }
        })
        const marker = 'non-secret-fixture-header-728'
        let received = false
        app.use((req, res, next) => {
            if (req.get('Authorization') !== 'Bearer ' + marker) return res.sendStatus(401)
            received = true
            next()
        })
        if (mode === 'sse') {
            let incoming
            app.get('/fixture', async (_, res) => {
                incoming = new SSEServerTransport('/message', res)
                await session.connect(incoming)
            })
            app.post('/message', async (req, res) => {
                if (!incoming || req.query.sessionId !== incoming.sessionId) return res.sendStatus(404)
                await incoming.handlePostMessage(req, res, req.body)
            })
        } else {
            const incoming = new StreamableHTTPServerTransport({ sessionIdGenerator: () => 'local-only', enableJsonResponse: true })
            await session.connect(incoming)
            app.all('/fixture', async (req, res) => incoming.handleRequest(req, res, req.body))
        }
        const transport = new StdioClientTransport({
            command: process.execPath,
            args: [components.resolve('supergateway/dist/index.js'), '--' + mode, target.href, '--oauth2Bearer', marker],
            stderr: 'pipe'
        })
        let valueLogged = false
        let suffix = ''
        transport.stderr.on('data', (data) => {
            const chunk = suffix + data.toString()
            valueLogged ||= chunk.includes(marker)
            suffix = chunk.slice(1 - marker.length)
        })
        const client = new Client({ name: 'local-probe', version: '1.0.0' })
        try {
            await client.connect(transport, { timeout: 8000 })
            const result = await client.listTools({}, { timeout: 6000 })
            assert.equal(result.tools.length, 1)
            assert.equal(result.tools[0].name, tool.name)
            assert.deepEqual(result.tools[0].inputSchema, tool.inputSchema)
            assert.equal(calls, 1)
            assert.equal(received, true)
        } finally {
            await client.close()
            await session.close()
        }
        assert.equal(valueLogged, false, 'CLI logged the synthetic header value')
    })
}

test('The compiled Supergateway node leaves CLI execution disabled without operator grants', async (t) => {
    const restore = ['CUSTOM_MCP_ALLOWED_COMMANDS', 'CUSTOM_MCP_SECURITY_CHECK'].map((name) => [name, process.env[name]])
    t.after(() => {
        for (const [name, value] of restore) {
            if (value === undefined) delete process.env[name]
            else process.env[name] = value
        }
    })
    process.env.CUSTOM_MCP_ALLOWED_COMMANDS = ''
    process.env.CUSTOM_MCP_SECURITY_CHECK = 'true'
    const Node = components('./dist/nodes/tools/MCP/Supergateway/SupergatewayMCP').nodeClass
    const node = new Node()
    assert.equal(node.name, 'supergatewayMCP')
    const initialize = t.mock.method(components('./dist/nodes/tools/MCP/core').MCPToolkit.prototype, 'initialize', async () => {
        throw new Error('Unexpected transport initialization')
    })
    await assert.rejects(node.getTools({ inputs: { arguments: '--sse https://fixture.invalid/mcp' } }, {}), /Command 'node' is not allowed/)
    assert.equal(initialize.mock.callCount(), 0)
})
