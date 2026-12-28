'use strict'
// No real provider calls, tool invocations, identities or payments.
process.env.TELEMETRY_DISABLED = 'false'
const { test, before, after } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../packages/components/package.json'))
const socket = require('node:net').Socket.prototype
const connect = socket.connect
const fetch = global.fetch
let sends = 0
function refuse() {
    sends++
    throw Error('Offline integration test attempted a network request')
}
before(() => {
    socket.connect = refuse
    global.fetch = refuse
})
after(() => {
    socket.connect = connect
    global.fetch = fetch
    assert.equal(sends, 0)
})

test('Stripe node exposes just the selected product and balance read schemas without executing a tool', async () => {
    const Node = c('./dist/nodes/tools/StripeTool/StripeTool').nodeClass
    const build = (inputs) => new Node().init({ id: 'fixture', inputs: { stripeApiToken: 'synthetic-only', ...inputs } }, '', {})
    const selected = await build({ products: '["read"]', balance: '["read"]' })
    assert.deepEqual(selected.map((x) => x.name).sort(), ['list_products', 'retrieve_balance'])
    assert.ok(selected.every((x) => typeof x.schema.safeParse === 'function' && x.schema.safeParse({}).success))
    assert.deepEqual(await build({}), [])
})
test('Composio retains its LangChain schema, rejects missing credentials and calls no actions', async (t) => {
    const Node = c('./dist/nodes/tools/Composio/Composio').nodeClass
    const read = (inputs) => new Node().init({ id: 'fixture', inputs }, '', {})
    await assert.rejects(read({}), /API Key Required/)
    await assert.rejects(read({ composioApi: 'synthetic-only' }), /App name is required/)
    const { LangchainToolSet } = c('composio-core')
    const toolset = new LangchainToolSet({ apiKey: 'synthetic-only', baseUrl: 'https://fixture.invalid' })
    t.mock.method(toolset, 'getToolsSchema', async () => [
        {
            name: 'READ_FIXTURE',
            appName: 'fixture',
            description: 'Get a synthetic entry',
            parameters: { type: 'object', properties: { unit: { type: 'string' } }, required: ['unit'] }
        }
    ])
    const tools = await toolset.getTools({ actions: ['READ_FIXTURE'] })
    assert.equal(tools.length, 1)
    assert.equal(tools[0].name, 'READ_FIXTURE')
    assert.equal(tools[0].schema.safeParse({ unit: 'maths' }).success, true)
    assert.equal(tools[0].schema.safeParse({ unit: 42 }).success, false)
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(sends, 0)
})
test('retired analytics provider never reads credentials, creates spans or forwards to another provider', async () => {
    assert.throws(() => c.resolve('langwatch'), { code: 'MODULE_NOT_FOUND' })
    assert.equal(c('./dist/src/utils').availableDependencies.includes('langwatch'), false)
    const { additionalCallbacks, AnalyticHandler } = c('./dist/src/handler')
    const legacy = new (c('./dist/nodes/analytic/LangWatch/LangWatch').nodeClass)()
    assert.equal(legacy.name, 'LangWatch')
    assert.match(legacy.deprecateMessage, /unavailable/)
    for (const status of [true, false, 'true']) {
        let consulted = 0
        const opts = {
            chatId: 'local-legacy-analytics',
            analytic: JSON.stringify({ langWatch: { status, credentialId: 'never' }, langFuse: { status: false } }),
            get appDataSource() {
                consulted++
                throw Error('No credential lookup expected')
            }
        }
        const original = opts.analytic
        const session = AnalyticHandler.getInstance({}, opts)
        try {
            await session.init()
            assert.equal(session.hasActiveProviders(), false)
            assert.deepEqual(await additionalCallbacks({}, opts), [])
            assert.equal(consulted, 0)
            assert.equal(sends, 0)
            assert.equal(opts.analytic, original)
        } finally {
            AnalyticHandler.resetInstance(opts.chatId)
        }
    }
})
test('FireCrawl keeps the internal protected transport and document format without the redundant client', async (t) => {
    assert.throws(() => c.resolve('@mendable/firecrawl-js'), { code: 'MODULE_NOT_FOUND' })
    const Node = c('./dist/nodes/documentloaders/FireCrawl/FireCrawl').nodeClass
    const instance = new Node()
    assert.equal(instance.name, 'fireCrawl')
    const url = 'https://example.invalid/article'
    const request = t.mock.method(c('./dist/src/httpSecurity'), 'secureAxiosRequest', async (input) => {
        assert.equal(input.method, 'POST')
        assert.equal(input.url, 'https://api.firecrawl.dev/v1/scrape')
        assert.equal(input.data.url, url)
        assert.equal(input.data.integration, 'flowise')
        assert.deepEqual(input.data.formats, ['markdown'])
        return { status: 200, data: { success: true, data: { markdown: 'Fixture page', metadata: { sourceURL: url } } } }
    })
    const inputs = { url, crawlerType: 'scrape', firecrawlApiToken: 'synthetic-only' }
    const [doc] = await instance.init({ id: 'fixture', inputs, outputs: { output: 'document' } }, '', {})
    assert.equal(doc.pageContent, 'Fixture page')
    assert.equal(doc.metadata.source, url)
    assert.equal(request.mock.callCount(), 1)
})

test('legacy adapters retain their model-facing schema on the selected Zod distribution', async (t) => {
    // Compare only public schema metadata and synthetic validation outcomes. No live account or tool call.
    const { createHash } = require('node:crypto')
    const { convertToOpenAITool } = c('@langchain/core/utils/function_calling')
    const result = {}
    function record(name, value) {
        result[name] = createHash('sha256').update(JSON.stringify(value)).digest('hex')
    }
    const Stripe = c('./dist/nodes/tools/StripeTool/StripeTool').nodeClass
    const choices = Object.fromEntries(
        ['balance', 'prices', 'products', 'customers', 'invoices', 'invoiceItems'].map((name) => [name, '["read"]'])
    )
    const tools = await new Stripe().init({ id: 'fixture', inputs: { stripeApiToken: 'synthetic-only', ...choices } }, '', {})
    assert(tools.length >= 2)
    record(
        'readOnly',
        tools.map((tool) => [convertToOpenAITool(tool), tool.schema.safeParse({}).success])
    )

    const { LangchainToolSet } = c('composio-core')
    const set = new LangchainToolSet({ apiKey: 'synthetic-only', baseUrl: 'https://fixture.invalid' })
    const properties = {
        unit: { type: 'string', description: 'Topic' },
        count: { type: 'integer' },
        include: { type: 'boolean' },
        refs: { type: 'array', items: { type: 'string' } }
    }
    t.mock.method(set, 'getToolsSchema', async () => [
        {
            name: 'READ_UNIT',
            appName: 'fixture',
            description: 'Read a synthetic entry',
            parameters: { type: 'object', properties, required: ['unit', 'count'] }
        }
    ])
    const [tool] = await set.getTools({ actions: ['READ_UNIT'] })
    const clean = { unit: 'algebra', count: 3, include: true, refs: ['one'] }
    const outputs = [
        {},
        clean,
        { ...clean, refs: [0] },
        { ...clean, count: 1.2 },
        { ...clean, unit: false },
        { ...clean, extra: 'ignored' }
    ].map((item) => tool.schema.safeParse(item))
    assert.deepEqual(
        outputs.map((o) => o.success),
        [false, true, false, false, false, true]
    )
    record('schema', [
        convertToOpenAITool(tool),
        outputs.map((o) => (o.success ? o.data : o.error.issues.map(({ code, path }) => ({ code, path }))))
    ])
    const { DataExtractorFields, schemas } = c('@getzep/zep-cloud/extractor')
    const description = 'Local field'
    const input = { topic: { zep_type: 'ZepText', description, value: 'geometry' }, rank: { zep_type: 'ZepNumber', description, value: 4 } }
    assert.equal(DataExtractorFields.safeParse({ topic: { description } }).success, false)
    assert.equal(DataExtractorFields.safeParse({ topic: { ...input.topic, value: 1 } }).success, false)
    record('extractor', [Object.keys(schemas).sort(), DataExtractorFields.parse(input)])
    // Captured from the pre-migration 3.25.76 clients. Changes require review, not regeneration.
    assert.deepEqual(result, {
        readOnly: '42f8c5c3c197f47a65b778afe29822e1bd43dc5b11b54c2e20b86a9ead90b768',
        schema: '9075eb78accf2c934b17bdef915527a013bf56274c8d5860078e44f36e614c1d',
        extractor: '4440bd89dc8dee3aa42ae1352a4e8c7b38949ceae268c219308e4e7d966b4a49'
    })
})

// Enforce the exact patched entry in each shipped adapter, including its module-local resolution.
test('all runtime adapters resolve the same patched Zod 4 distribution and v3 API', () => {
    const api = c('zod/v3')
    assert.equal(c('zod/package.json').version, '4.6.7')
    for (const adapter of ['@getzep/zep-cloud', '@stripe/agent-toolkit/langchain', 'composio-core', 'zod-to-json-schema']) {
        const local = createRequire(c.resolve(adapter))
        assert.equal(local('zod/package.json').version, '4.6.7', adapter)
        assert.equal(local('zod/v3'), api, adapter)
    }
    assert.ok(c('@getzep/zep-cloud/extractor').DataExtractorFields instanceof api.ZodRecord)
})
for (const format of ['require', 'import']) {
    test('compatibility v3 ' + format + ' enforces collection limits before invoking element callbacks', async () => {
        const entry = c.resolve('zod/v3')
        assert.ok(entry.endsWith('index.cjs'))
        const { z } = format === 'require' ? c(entry) : await import(require('node:url').pathToFileURL(entry.slice(0, -3) + 'js'))
        for (const asyncMode of [false, true]) {
            let visits = 0
            const item = z.string().transform((v) => {
                visits++
                return v.toUpperCase()
            })
            for (const [type, method] of [
                ['array', 'max'],
                ['array', 'length'],
                ['set', 'max'],
                ['set', 'size']
            ]) {
                const convert = (v) => (type === 'set' ? new Set(v) : v)
                const schema = z.object({ values: z[type](item)[method](1, 'limit') })
                const parse = (raw) => schema[asyncMode ? 'safeParseAsync' : 'safeParse']({ values: convert(raw) })
                visits = 0
                const valid = await parse(['a'])
                assert.equal(valid.success, true)
                assert.deepEqual(valid.data.values, convert(['A']))
                assert.equal(visits, 1)
                const invalid = await parse([1])
                assert.equal(invalid.success, false)
                assert.deepEqual(invalid.error.issues[0].path, ['values', 0])
                visits = 0
                const excess = await parse(['a', 'b'])
                assert.equal(excess.success, false)
                assert.equal(excess.error.issues[0].code, 'too_big')
                assert.equal(excess.error.issues[0].message, 'limit')
                assert.equal(excess.error.issues[0].maximum, 1)
                assert.deepEqual(excess.error.issues[0].path, ['values'])
                assert.equal(visits, 0, type + '.' + method + ' should stop before visiting elements')
                if (method === 'length' || method === 'size') {
                    const short = await parse([])
                    assert.equal(short.success, false)
                    assert.equal(short.error.issues[0].code, 'too_small')
                }
            }
        }
    })
}
