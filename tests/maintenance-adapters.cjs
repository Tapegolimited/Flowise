'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const c = createRequire(require.resolve('../packages/components/package.json'))
const s = createRequire(require.resolve('../packages/server/package.json'))

test('the pinned SQLite source installer extracts its packaged source with the synchronous archive API', async (t) => {
    const dir = path.dirname(s.resolve('sqlite3/package.json'))
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'flowise-sqlite-'))
    t.after(() => fs.rm(root, { recursive: true, force: true }))
    const deps = path.join(dir, 'deps')
    const names = (await fs.readdir(deps)).filter((name) => /^sqlite-autoconf-\d+\.tar\.gz$/.test(name))
    assert.equal(names.length, 1)
    execFileSync(process.execPath, [path.join(deps, 'extract.js'), path.join(deps, names[0]), root], { timeout: 15000 })
    assert.ok((await fs.stat(path.join(root, names[0].replace('.tar.gz', ''), 'sqlite3.c'))).size > 1000000)
    const sqlite = s('sqlite3')
    const db = new sqlite.Database(':memory:')
    const row = await new Promise((resolve, reject) => db.get('SELECT 17 AS marker', (err, r) => (err ? reject(err) : resolve(r))))
    assert.equal(row.marker, 17)
    db.close()
})

test('Momento supplies pre-generated bindings without a CLI install step', () => {
    const sdk = c('@gomomento/sdk')
    assert.equal(typeof sdk.CacheClient, 'function')
    assert.equal(typeof sdk.CredentialProvider, 'function')
    const types = createRequire(c.resolve('@gomomento/sdk'))
    assert.doesNotThrow(() => types('@gomomento/generated-types'))
})

test('the packaged web loader uses Puppeteer without the old archive installer', async () => {
    const { PuppeteerWebBaseLoader } = c('@langchain/community/document_loaders/web/puppeteer')
    const options = {
        launchOptions: {
            executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
            headless: true,
            args: [
                '--disable-background-networking',
                '--disable-component-update',
                '--no-first-run',
                '--no-default-browser-check',
                ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [])
            ]
        },
        gotoOptions: { waitUntil: 'domcontentloaded', timeout: 10000 },
        evaluate: async (page) => await page.evaluate(() => document.querySelector('main').textContent)
    }
    const url = 'data:text/html;charset=utf-8,' + encodeURIComponent('<main>Review π</main>')
    const loader = new PuppeteerWebBaseLoader(url, options)
    const { launch } = await PuppeteerWebBaseLoader.imports()
    assert.equal(typeof launch, 'function')
    const launcher = createRequire(c.resolve('puppeteer'))
    assert.equal(typeof launcher('@puppeteer/browsers').computeExecutablePath, 'function')
    if (process.env.PUPPETEER_EXECUTABLE_PATH) {
        const result = await loader.load()
        assert.equal(result[0].pageContent, 'Review π')
    }
})

test('the active calculator remains independent of the retired memory integration', async () => {
    const { nodeClass: Calculator } = c('./dist/nodes/tools/Calculator/Calculator')
    const tool = await new Calculator().init()
    assert.equal(String(await tool.invoke('2+3*4')), '14')
})

test('both image consumers retain pixel dimensions and PNG output with a shared native module', async () => {
    for (const name of ['@xenova/transformers', '@browserbasehq/stagehand']) {
        const sharp = createRequire(c.resolve(name))('sharp')
        assert.equal(sharp.versions.sharp, '0.35.6')
        const fixture = await sharp({ create: { width: 80, height: 40, channels: 3, background: '#117733' } })
            .resize({ width: 32 })
            .png()
            .toBuffer()
        const { format, width, height } = await sharp(fixture).metadata()
        assert.deepEqual([format, width, height], ['png', 32, 16])
    }
})
test('GeoIP retains local lookup semantics with no remote request or real user', () => {
    const geoip = s('geoip-lite')
    assert.equal(geoip.lookup('127.0.0.1'), null)
    assert.equal(geoip.lookup('not-an-address'), null)
    assert.match(geoip.lookup('8.8.8.8').country, /^[A-Z]{2}$/)
})
test('concurrent EPUB loads preserve chapter order and leave no shared files', async () => {
    const { nodeClass: Epub } = c('./dist/nodes/documentloaders/Epub/Epub')
    const Zip = createRequire(c.resolve('mammoth'))('jszip')
    const before = async () => (await fs.readdir(os.tmpdir())).filter((f) => f.startsWith('flowise-epub-')).sort()
    const names = await before()
    const book = async (label, usage) => {
        const zip = new Zip()
        zip.file('mimetype', 'application/epub+zip')
        zip.file(
            'META-INF/container.xml',
            '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'
        )
        zip.file(
            'content.opf',
            '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Lesson</dc:title></metadata><manifest><item id="a" href="a.xhtml" media-type="application/xhtml+xml"/><item id="b" href="b.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/><itemref idref="b"/></spine></package>'
        )
        for (const ch of ['a', 'b'])
            zip.file(ch + '.xhtml', '<html xmlns="http://www.w3.org/1999/xhtml"><body><p>' + label + ch + '</p></body></html>')
        const epubFile = 'data:application/epub+zip;base64,' + (await zip.generateAsync({ type: 'base64' })) + ',filename:book.epub'
        const result = await new Epub().init({ inputs: { epubFile, usage }, outputs: { output: 'document' } }, '', {})
        return result.map((doc) => doc.pageContent.trim())
    }
    const [chapters, whole] = await Promise.all([book('Unit 1 ', 'perChapter'), book('Unit 2 ', 'perFile')])
    assert.deepEqual(chapters, ['Unit 1 a', 'Unit 1 b'])
    assert.deepEqual(whole, ['Unit 2 a\n\nUnit 2 b'])
    assert.deepEqual(await before(), names)
})

test('legacy Mem0 graphs remain readable, with no SDK, credential read, data access or activation', async () => {
    const { createHash } = require('node:crypto')
    for (const moduleName of ['@mem0/community', 'mem0ai']) assert.throws(() => c.resolve(moduleName), { code: 'MODULE_NOT_FOUND' })
    const { nodeClass: Mem0 } = c('./dist/nodes/memory/Mem0/Mem0')
    const node = new Mem0()
    assert.deepEqual([node.name, node.type, node.version, node.category], ['mem0', 'Mem0', 1.1, 'Memory'])
    assert.deepEqual(node.baseClasses, ['Mem0', 'BaseChatMemory', 'BaseMemory'])
    assert.equal(
        createHash('sha256')
            .update(JSON.stringify({ inputs: node.inputs, credential: node.credential }))
            .digest('hex'),
        '240c1b7fc3d18aba744624449e887abba2a152b4a387186d0b058452a24e06b8'
    )
    assert.match(node.deprecateMessage, /Mem0 is unavailable/)
    let accessed = 0
    const fail = new Proxy(
        {},
        {
            get() {
                accessed++
                throw Error('No access to settings or storage permitted')
            }
        }
    )
    await assert.rejects(node.init(fail, '', fail), { message: node.deprecateMessage })
    for (const useFlowiseChatId of [false, true])
        for (const searchOnly of [false, true]) {
            await assert.rejects(
                node.init({ credential: 'fixture', inputs: { useFlowiseChatId, user_id: 'synthetic', searchOnly } }, 'synthetic', fail),
                { message: node.deprecateMessage }
            )
        }
    assert.equal(accessed, 0)
})

test('compiled analytics handler produces one parent and two nested spans through an in-memory trace client', async () => {
    const { AnalyticHandler } = c('./dist/src/handler')
    const chatId = 'analytics-fixture'
    const handler = AnalyticHandler.getInstance({ inputs: {} }, { chatId })
    const created = [],
        updated = []
    const client = {
        async createRun(run) {
            created.push({ id: run.id, kind: run.run_type, parent: run.parent_run_id })
        },
        async updateRun(id, run) {
            updated.push({ id, ended: !!run.end_time })
        }
    }
    try {
        const off = await handler.onChainStart('fixture', 'local')
        assert.deepEqual(off.langSmith, {})
        handler.handlers.langSmith = { client, langSmithProject: 'local-only', chainRun: {}, toolRun: {} }
        const root = await handler.onChainStart('root', 'input')
        const nested = await handler.onChainStart('child', 'input', root.langSmith ? { langSmith: root.langSmith } : {})
        const tool = await handler.onToolStart('tool', 'value', nested)
        await handler.onToolEnd(tool, 'ok')
        await handler.onChainEnd(nested, 'ok')
        await handler.onChainEnd(root, 'ok')
        assert.deepEqual(
            created.map((x) => x.kind),
            ['chain', 'chain', 'tool']
        )
        assert.equal(created[1].parent, created[0].id)
        assert.equal(created[2].parent, created[1].id)
        assert.deepEqual(
            updated.map((x) => x.id),
            created.map((x) => x.id).reverse()
        )
        assert.ok(updated.every((x) => x.ended))
    } finally {
        AnalyticHandler.resetInstance(chatId)
    }
})

test('self-hosted Zep vector import and retrieval still use the 0.9 client, filters and embedding dimensions', async (t) => {
    const zep = c('@getzep/zep-js')
    const community = createRequire(c.resolve('@langchain/community/vectorstores/zep'))
    assert.equal(community('@getzep/zep-js').ZepClient, zep.ZepClient)
    assert.equal(typeof zep.ZepClient.init, 'function')
    const { nodeClass: Zep } = c('./dist/nodes/vectorstores/Zep/Zep')
    const app = new Zep()
    const inputs = {
        zepCollection: 'offline-set',
        dimension: 3,
        baseURL: 'https://synthetic.invalid',
        apiKey: 'offline',
        topK: '2',
        zepMetadataFilter: { subject: 'maths', revision: 9 },
        document: [
            { pageContent: 'One', metadata: { page: 1 } },
            { pageContent: 'Two', metadata: { page: 2 } }
        ],
        embeddings: {
            embedDocuments: async (texts) => {
                assert.deepEqual(texts, ['One', 'Two'])
                return [
                    [1, 0, 0],
                    [0, 1, 0]
                ]
            },
            embedQuery: async () => [0, 1, 0]
        }
    }
    let added = 0,
        read = 0
    const collection = {
        is_auto_embedded: false,
        async addDocuments(rows) {
            assert.deepEqual(
                rows.map((r) => [r.content, r.metadata.page, [...r.embedding]]),
                [
                    ['One', 1, [1, 0, 0]],
                    ['Two', 2, [0, 1, 0]]
                ]
            )
            added++
            return ['id1', 'id2']
        },
        async search(request, k) {
            read++
            assert.deepEqual([...request.embedding], [0, 1, 0])
            assert.equal(k, 2)
            assert.deepEqual(
                request.metadata.where.and.map((f) => f.jsonpath),
                ['$[*] ? (@.subject == "maths")', '$[*] ? (@.revision == 9)']
            )
            return [{ content: 'Two', metadata: { page: 2 }, score: 0.97 }]
        }
    }
    t.mock.method(zep.ZepClient, 'init', async (url, token) => {
        assert.equal(url, inputs.baseURL)
        assert.equal(token, inputs.apiKey)
        return {
            document: {
                getCollection: async (name) => {
                    assert.equal(name, inputs.zepCollection)
                    return collection
                }
            }
        }
    })
    const addedDocs = await app.vectorStoreMethods.upsert({ inputs }, {})
    assert.equal(addedDocs.numAdded, 2)
    const retriever = await app.init({ inputs, outputs: { output: 'retriever' } }, '', {})
    const result = await retriever.invoke('second')
    assert.equal(result[0].pageContent, 'Two')
    assert.equal(result[0].metadata.page, 2)
    assert.equal(added, 1)
    assert.equal(read, 1)
})
