'use strict'
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const { getEventListeners, EventEmitter } = require('node:events')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-pdf-fixture-'))
process.env.BLOB_STORAGE_PATH = root
process.env.STORAGE_TYPE = 'local'
process.env.LOG_PATH = root
after(() => fs.rmSync(root, { recursive: true, force: true }))
const c = createRequire(require.resolve('../packages/components/package.json'))
const s = createRequire(require.resolve('../packages/server/package.json'))
const { loadPdf, PDF_LIMITS } = c('./dist/src/pdfLoader')
const file = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', 'pdf', name + '.pdf'))
const basic = file('basic'),
    multi = file('multi')
const uri = (bytes, mime = 'application/pdf', name = 'example.pdf') =>
    'data:' + mime + ';base64,' + bytes.toString('base64') + ',filename:' + name
const pages = ['Résumé page une', 'Über page trois']
const opts = [true, false, 'true', 'false', undefined]

test('pinned worker loads in the compiled CommonJS package and preserves UTF-8, original citation numbers and source', async () => {
    const docs = await loadPdf(multi, { sourceRef: 'approved.pdf' })
    assert.deepEqual(
        docs.map((x) => x.pageContent),
        pages
    )
    assert.deepEqual(
        docs.map((x) => x.metadata.loc.pageNumber),
        [1, 3]
    )
    assert.equal(docs[0].metadata.pdf.version, '6.5.438')
    assert.equal(docs[0].metadata.pdf.totalPages, 3)
    assert.equal(docs[0].metadata.source, 'approved.pdf')
    assert.ok(docs[0].metadata.pdf.info)
    const [whole] = await loadPdf(multi, { usage: 'perFile' })
    assert.equal(whole.pageContent, pages.join('\n\n'))
    assert.equal(whole.metadata.pdf.totalPages, 3)
    assert.ok(!('loc' in whole.metadata))
})
test('encrypted, textless, invalid, corrupt and malformed inputs have safe failures', async () => {
    for (const [bytes, code] of [
        [file('image'), 'NO_TEXT'],
        [file('encrypted'), 'ENCRYPTED'],
        [Buffer.from('unknown'), 'INVALID_TYPE'],
        [Buffer.from('%PDF-1.7 incomplete'), 'CORRUPT']
    ]) {
        await assert.rejects(loadPdf(bytes), { code })
    }
    for (const options of [
        { usage: 'mixed' },
        { legacyBuild: 1 },
        { legacyBuild: 'yes' },
        { limits: { pages: undefined } },
        { limits: { pages: 101 } },
        { limits: { bytes: 0 } }
    ]) {
        await assert.rejects(loadPdf(basic, options), { code: 'BAD_OPTIONS' })
    }
})
test('file, page and extracted byte ceilings include exact boundary values', async () => {
    const max = Buffer.alloc(PDF_LIMITS.bytes, 32)
    basic.copy(max)
    assert.equal((await loadPdf(max))[0].pageContent, 'Synthetic page one')
    await assert.rejects(loadPdf(Buffer.alloc(PDF_LIMITS.bytes + 1)), { code: 'TOO_LARGE' })
    assert.equal((await loadPdf(file('pages'))).length, 100)
    await assert.rejects(loadPdf(file('over')), { code: 'TOO_LARGE' })
    const textBytes = Buffer.byteLength(pages.join('\n\n'))
    assert.equal((await loadPdf(multi, { limits: { textBytes } })).length, 2)
    await assert.rejects(loadPdf(multi, { limits: { textBytes: textBytes - 1 } }), { code: 'TOO_LARGE' })
})
test('deadline, cancellation, concurrent rejection and recovery release worker slots and listeners', async () => {
    await assert.rejects(loadPdf(basic, { limits: { timeoutMs: 1 } }), { code: 'TIMEOUT' })
    const controller = new AbortController()
    const running = loadPdf(file('pages'), { signal: controller.signal })
    controller.abort()
    await assert.rejects(running, { code: 'ABORTED' })
    await assert.rejects(loadPdf(basic, { signal: controller.signal }), { code: 'ABORTED' })
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    const results = await Promise.allSettled([loadPdf(basic), loadPdf(multi), loadPdf(basic)])
    assert.deepEqual(
        results.map((r) => r.reason?.code || r.value.length),
        [1, 2, 'BUSY']
    )
    assert.equal((await loadPdf(basic)).length, 1)
})
test('File and Pdf nodes preserve both modes, both flag types, omitted options, splitters and metadata', async () => {
    for (const type of ['File', 'Pdf']) {
        const Node = c('./dist/nodes/documentloaders/' + type + '/' + type).nodeClass
        const instance = new Node()
        const key = type === 'File' ? 'file' : 'pdfFile'
        for (const legacyBuild of opts)
            for (const usage of ['perPage', 'perFile']) {
                const docs = await instance.init(
                    { inputs: { [key]: uri(multi), usage, legacyBuild, metadata: { tag: 'test' } }, outputs: { output: 'document' } },
                    '',
                    {}
                )
                assert.deepEqual(
                    docs.map((x) => x.pageContent),
                    usage === 'perFile' ? [pages.join('\n\n')] : pages
                )
                assert.equal(docs[0].metadata.tag, 'test')
                assert.equal(docs[0].metadata.pdf.totalPages, 3)
                assert.equal(docs.at(-1).metadata.loc?.pageNumber, usage === 'perFile' ? undefined : 3)
            }
        const textSplitter = { splitDocuments: async (docs) => docs.map((x) => ({ ...x, pageContent: 'split ' + x.pageContent })) }
        const [part] = await instance.init(
            { inputs: { [key]: uri(basic), textSplitter, omitMetadataKeys: 'pdf' }, outputs: { output: 'document' } },
            '',
            {}
        )
        assert.equal(part.pageContent, 'split Synthetic page one')
        assert.equal(part.metadata.loc.pageNumber, 1)
        assert.equal(part.metadata.pdf, undefined)
        await assert.rejects(instance.init({ inputs: { [key]: uri(file('image')) }, outputs: { output: 'document' } }, '', {}), {
            code: 'NO_TEXT'
        })
    }
})
test('Arxiv uses bounded fetching and the same extractor without any network request', async (t) => {
    const id = c.resolve('node-fetch')
    const fetch = c('node-fetch')
    const requested = []
    t.mock.method(c('axios'), 'get', async (url, options) => {
        assert.equal(url, 'https://export.arxiv.org/api/query')
        assert.equal(options.maxRedirects, 0)
        assert.equal(options.maxContentLength, 4 * 1024 * 1024)
        assert.ok(options.signal)
        requested.push(url + '?' + options.params)
        return { data: '<feed/>' }
    })
    require.cache[id].exports = Object.assign(async (url, options) => {
        assert.equal(options.redirect, 'error')
        assert.ok(options.signal)
        requested.push(String(url))
        assert.equal(options.size, PDF_LIMITS.bytes)
        return new fetch.Response(multi, { status: 200 })
    }, fetch)
    try {
        const { ArxivTool } = c('./dist/nodes/tools/Arxiv/core')
        for (const legacyBuild of [true, false, undefined])
            assert.equal(await new ArxivTool({ legacyBuild }).downloadAndExtractPdf('2401.12345'), pages.join('\n\n'))
        const tool = new ArxivTool()
        for (const bad of ['../other', 'https://example.org/abs/2401.12345', '2401.12345?x', '2401.12345#x', '2401.12345%2f']) {
            await assert.rejects(tool.downloadAndExtractPdf(bad), /Invalid arXiv paper ID/)
        }
        await tool.downloadAndExtractPdf('http://arxiv.org/abs/hep-th/9901001v2')
        await tool.downloadAndExtractPdf('https://arxiv.org/abs/1501.0001v3')
        await tool.fetchResults('2401.12345')
        assert.deepEqual(requested, [
            ...Array(3).fill('https://arxiv.org/pdf/2401.12345.pdf'),
            'https://arxiv.org/pdf/hep-th/9901001v2.pdf',
            'https://arxiv.org/pdf/1501.0001v3.pdf',
            'https://export.arxiv.org/api/query?id_list=2401.12345&max_results=3'
        ])
    } finally {
        require.cache[id].exports = fetch
    }
})
test('attachment path preserves base64 bypass, MIME rules, session storage keys, rollback and text/CSV support', async () => {
    const orgId = randomUUID(),
        workspaceId = randomUUID(),
        chatflowId = randomUUID(),
        chatId = randomUUID()
    const config = {
        status: true,
        allowedUploadFileTypes: 'application/pdf,text/plain,text/csv,image/png,audio/mpeg',
        pdfFile: { legacyBuild: true }
    }
    const app = {
        nodesPool: { componentNodes: { fileLoader: { filePath: c.resolve('./dist/nodes/documentloaders/File/File') } } },
        AppDataSource: { getRepository: () => ({ findOneBy: async () => ({ chatbotConfig: JSON.stringify({ fullFileUpload: config }) }) }) }
    }
    for (const [id, exports] of [
        ['./dist/utils/getRunningExpressApp', { getRunningExpressApp: () => app }],
        ['./dist/utils/quotaUsage', { checkStorage: async () => {}, updateStorageUsage: async () => {} }]
    ]) {
        const resolved = s.resolve(id)
        require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports }
    }
    const { createFileAttachment } = s('./dist/utils/createAttachment')
    const folder = path.join(root, 'uploads')
    fs.mkdirSync(folder, { recursive: true })
    const request = async (bytes, base64 = false, name = 'paper.pdf', mimetype = 'application/pdf', size = bytes.length) => {
        const filename = path.join(folder, randomUUID())
        fs.writeFileSync(filename, bytes)
        const req = Object.assign(new EventEmitter(), {
            params: { chatflowId, chatId },
            user: { activeOrganizationId: orgId, activeWorkspaceId: workspaceId },
            body: { base64 },
            files: [{ size, mimetype, path: filename, originalname: name }]
        })
        try {
            return (await createFileAttachment(req))[0]
        } finally {
            assert.ok(!fs.existsSync(filename))
            assert.equal(req.listenerCount('aborted'), 0)
        }
    }
    for (const legacyBuild of [true, false, undefined]) {
        config.pdfFile.legacyBuild = legacyBuild
        assert.equal((await request(multi, 'false')).content, pages.join('\n'))
    }
    const { getFileFromStorage } = c('./dist/src/storageUtils')
    assert.deepEqual(await getFileFromStorage('paper.pdf', orgId, chatflowId, chatId), multi)
    await assert.rejects(getFileFromStorage('paper.pdf', orgId, chatflowId, randomUUID()))
    await assert.rejects(request(file('image')), { code: 'NO_TEXT' })
    assert.deepEqual(await getFileFromStorage('paper.pdf', orgId, chatflowId, chatId), multi)
    await assert.rejects(request(multi, true, 'paper.pdf', 'application/pdf', PDF_LIMITS.bytes + 1), { code: 'TOO_LARGE' })
    await assert.rejects(request(multi, true, 'file.pdf', 'application/unknown'))
    assert.equal((await request(file('encrypted'), true)).content, file('encrypted').toString('base64'))
    for (const [name, mime] of [
        ['test.mp3', 'audio/mpeg'],
        ['test.png', 'image/png']
    ]) {
        const data = Buffer.from('synthetic binary transport')
        assert.equal((await request(data, true, name, mime)).content, data.toString('base64'))
    }
    assert.equal((await request(Buffer.from('hello'), false, 'read.txt', 'text/plain')).content, 'hello')
    assert.match((await request(Buffer.from('name,value\nfixture,42'), false, 'read.csv', 'text/csv')).content, /fixture/)
    assert.deepEqual(fs.readdirSync(folder), [])
})

test('bounded PDF streams stop the producer on bytes, abort and declared oversize', async () => {
    const { PassThrough, Readable } = require('node:stream')
    const { readPdfStream, readPdfResponse } = c('./dist/src/pdfSource')
    const large = Readable.from([Buffer.alloc(PDF_LIMITS.bytes), Buffer.alloc(1)])
    await assert.rejects(readPdfStream(large, 1), { code: 'TOO_LARGE' })
    assert.equal(large.destroyed, true)
    const response = new Response(basic, { headers: { 'content-length': String(PDF_LIMITS.bytes + 1) } })
    await assert.rejects(readPdfResponse(response), { code: 'TOO_LARGE' })
    const controller = new AbortController()
    const delayed = new PassThrough()
    const inFlight = readPdfStream(delayed, undefined, controller.signal)
    controller.abort()
    await assert.rejects(inFlight, { code: 'ABORTED' })
    assert.equal(delayed.destroyed, true)
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0)
    assert.deepEqual(await readPdfResponse(new Response(multi)), multi)
})
const loaderNode = (name) => new (c('./dist/nodes/documentloaders/' + name + '/' + name).nodeClass)()
test('Folder keeps original page numbers and user-selected whole mode, never indexes a partial folder', async () => {
    const previous = process.cwd()
    const folder = path.join(root, 'approved')
    fs.mkdirSync(folder)
    fs.writeFileSync(path.join(folder, 'document.pdf'), multi)
    fs.writeFileSync(path.join(folder, 'text.txt'), 'Fixture')
    const reader = loaderNode('Folder')
    const load = (pdfUsage) =>
        reader.init({ inputs: { folderPath: 'approved', pdfUsage, recursive: true }, outputs: { output: 'document' } }, '', {})
    try {
        process.chdir(root)
        const docs = (await load('perPage')).filter((d) => d.metadata.pdf)
        assert.deepEqual(
            docs.map((d) => d.metadata.loc.pageNumber),
            [1, 3]
        )
        assert.equal(docs[0].metadata.source, fs.realpathSync(path.join(folder, 'document.pdf')))
        assert.ok((await load('perFile')).some((d) => d.pageContent === pages.join('\n\n')))
        fs.writeFileSync(path.join(folder, 'unreadable.pdf'), file('image'))
        await assert.rejects(load('perPage'), { code: 'NO_TEXT' })
    } finally {
        process.chdir(previous)
    }
})
test('S3 built-in file and directory keep stable object citations and clean failed batches', async (t) => {
    const { Readable } = require('node:stream')
    const { S3Client } = c('@aws-sdk/client-s3')
    const key = 'lesson/multi.pdf'
    let error = false
    let bytes = multi
    const before = () =>
        fs
            .readdirSync(os.tmpdir())
            .filter((s) => s.startsWith('s3fileloader-'))
            .sort()
    const dirNames = before()
    t.mock.method(S3Client.prototype, 'send', async (cmd) => {
        const kind = cmd.constructor.name
        if (kind === 'HeadObjectCommand') return { ContentType: 'application/pdf' }
        if (kind === 'ListObjectsV2Command')
            return {
                Contents: [
                    { Key: key, ETag: 'one' },
                    { Key: 'lesson/note.txt', ETag: 'two' }
                ]
            }
        assert.equal(kind, 'GetObjectCommand')
        if (cmd.input.Key === key) return { Body: Readable.from([bytes]), ContentLength: error ? PDF_LIMITS.bytes + 1 : bytes.byteLength }
        await new Promise((r) => setTimeout(r, 30))
        return { Body: Readable.from([Buffer.from('fixture')]) }
    })
    const init = (name, pdfUsage) =>
        loaderNode(name).init(
            {
                inputs: { bucketName: 'synthetic', keyName: key, region: 'eu-west-1', fileProcessingMethod: 'builtIn', pdfUsage },
                outputs: { output: 'document' }
            },
            '',
            {}
        )
    const single = await init('S3File')
    assert.deepEqual(
        single.map((d) => [d.metadata.pageIndex, d.metadata.totalPages, d.metadata.loc.pageNumber]),
        [
            [0, 3, 1],
            [2, 3, 3]
        ]
    )
    assert.equal(single[1].metadata.source, 's3://synthetic/' + key)
    const directory = (await init('S3Directory', 'perFile')).find((d) => d.metadata.pdf)
    assert.equal(directory.metadata.source, 's3://synthetic/' + key)
    assert.equal(directory.pageContent, pages.join('\n\n'))
    bytes = file('encrypted')
    await assert.rejects(init('S3File'), { code: 'ENCRYPTED' })
    await assert.rejects(init('S3Directory'), { code: 'ENCRYPTED' })
    error = true
    for (const name of ['S3File', 'S3Directory']) await assert.rejects(init(name), { code: 'TOO_LARGE' })
    assert.deepEqual(before(), dirNames)
})
test('Google Drive native PDFs and drawing exports are bounded, cite original pages and propagate failure', async (t) => {
    const reader = loaderNode('GoogleDrive')
    const info = { id: 'file-1', name: 'synthetic.pdf', webViewLink: 'https://example.invalid/approved' }
    const run = (mimeType, signal) => reader.processFile({ ...info, mimeType }, 'synthetic', signal)
    let bytes = multi
    t.mock.method(global, 'fetch', async (url) => {
        assert.ok(url.endsWith('alt=media') || url.endsWith('mimeType=application%2Fpdf'))
        return new Response(bytes)
    })
    const temp = t.mock.method(reader, 'createTempFile', async () => {
        throw Error('PDF must remain in memory')
    })
    for (const mimeType of ['application/pdf', 'application/vnd.google-apps.drawing']) {
        bytes = multi
        const docs = await run(mimeType)
        assert.deepEqual(
            docs.map((d) => d.pageContent),
            pages
        )
        assert.equal(docs[1].metadata.totalPages, 3)
        assert.equal(docs[1].metadata.pageIndex, 2)
        assert.equal(docs[1].metadata.source, info.webViewLink)
        bytes = file('encrypted')
        await assert.rejects(run(mimeType), { code: 'ENCRYPTED' })
        await assert.rejects(run(mimeType, AbortSignal.abort()), { code: 'ABORTED' })
    }
    assert.equal(temp.mock.callCount(), 0)
})
