'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter, once } = require('node:events')
const { Readable } = require('node:stream')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../packages/components/package.json'))
const s = createRequire(require.resolve('../packages/server/package.json'))
process.env.AZURE_BLOB_STORAGE_CONNECTION_STRING = 'UseDevelopmentStorage=true'
process.env.AZURE_BLOB_STORAGE_CONTAINER_NAME = 'offline-fixture'
c('./dist/src/utils')
const { AzureBlobStorageProvider } = c('./dist/src/storage/AzureBlobStorageProvider')
const bytes = Buffer.from('test π')
function fixture(mode = 'normal') {
    const req = new EventEmitter()
    const file = { originalname: 'one.pdf', mimetype: 'application/pdf', stream: Readable.from([bytes]) }
    const seen = []
    const etag = '"receipt"'
    const container = {
        createIfNotExists: async ({ abortSignal }) => {
            seen.push('ensure')
            if (mode === 'cancel') req.emit('aborted')
            if (mode === 'limit') file.stream.emit('limit')
            if (mode === 'disconnect') req.emit('close')
            if (mode === 'complete') {
                req.complete = true
                req.emit('close')
            }
            if (mode === 'storage') throw Error('private fixture diagnostics')
            if (abortSignal.aborted) throw Error('cancelled')
        },
        getBlockBlobClient(path) {
            return {
                url: 'https://fixture.invalid/' + path + '?sig=private#private',
                async uploadStream(stream, bufferSize, concurrency, options) {
                    seen.push('send')
                    assert.deepEqual(options.conditions, { ifNoneMatch: '*' })
                    assert.equal(bufferSize, 1048576)
                    assert.equal(concurrency, 2)
                    assert.equal(options.blobHTTPHeaders.blobContentType, file.mimetype)
                    assert.equal(options.blobHTTPHeaders.blobContentDisposition, 'inline')
                    if (mode === 'collision') throw Error('conflict')
                    const data = []
                    for await (const chunk of stream) data.push(chunk)
                    assert.ok(Buffer.concat(data).equals(bytes))
                    if (mode === 'late') req.emit('aborted')
                    return { etag }
                },
                async getProperties({ conditions }) {
                    seen.push('properties')
                    assert.deepEqual(conditions, { ifMatch: etag })
                    if (mode === 'metadata') throw Error('private metadata')
                    return { contentLength: bytes.length, metadata: {}, blobType: 'BlockBlob' }
                },
                async deleteIfExists({ conditions }) {
                    seen.push('cleanup')
                    assert.deepEqual(conditions, { ifMatch: etag })
                }
            }
        }
    }
    const provider = new AzureBlobStorageProvider()
    provider.containerClient = container
    const storage = provider.getMulterStorage().storage
    const handle = () =>
        new Promise((resolve, reject) => storage._handleFile(req, file, (err, info) => (err ? reject(err) : resolve(info))))
    const remove = (info) => new Promise((resolve, reject) => storage._removeFile(req, info, (err) => (err ? reject(err) : resolve())))
    return { file, req, seen, handle, remove }
}
test('Azure returns a private upload path and a scoped receipt, preserving the Multer contract', async () => {
    const { handle, remove, seen, req } = fixture('complete')
    const info = await handle()
    assert.equal(info.path, info.blobName)
    assert.match(info.path, /^uploads\/[a-f0-9-]{36}\/one\.pdf$/)
    assert.equal(info.size, bytes.length)
    assert.equal(info.blobSize, bytes.length)
    assert.equal(info.container, 'offline-fixture')
    assert.equal(info.url, 'https://fixture.invalid/' + info.path)
    assert.equal(req.listenerCount('aborted'), 0)
    await assert.rejects(remove({ path: info.path }), /Missing Azure upload receipt/)
    await assert.rejects(remove({ ...info, blobName: 'other' }), /Missing Azure upload receipt/)
    await remove(info)
    assert.deepEqual(seen, ['ensure', 'send', 'properties', 'cleanup'])
})
test('Azure refuses invalid names, truncation, disconnects, collisions and aborts without deleting other objects', async () => {
    for (const mode of ['unsafe', 'cancel', 'disconnect', 'limit', 'storage', 'collision', 'metadata', 'late']) {
        const { handle, file, seen, req } = fixture(mode)
        if (mode === 'unsafe') file.originalname = '../not-allowed.pdf'
        await assert.rejects(handle(), /^Error: Azure upload (?:cancelled|unavailable)$/)
        assert.equal(req.listenerCount('aborted'), 0)
        assert.equal(seen.includes('send'), ['collision', 'metadata', 'late'].includes(mode), mode)
        assert.equal(seen.includes('cleanup'), ['metadata', 'late'].includes(mode), mode)
    }
})
if (process.env.TT_LOCAL_AZURITE === '1')
    test(
        'isolated Azurite handles real Multer multipart upload, download, excess file cleanup and deletion',
        { timeout: 25000 },
        async (t) => {
            const provider = new AzureBlobStorageProvider()
            const container = provider.containerClient
            assert.equal(new URL(container.url).hostname, '127.0.0.1')
            const app = s('express')()
            const upload = provider.getMulterStorage()
            upload.limits = { files: 1, fileSize: 1024 * 1024 }
            app.post('/fixture', upload.array('files'), (req, res) =>
                res.json(
                    req.files.map(({ path, blobName, container, blobSize, size, url }) => ({
                        path,
                        blobName,
                        container,
                        blobSize,
                        size,
                        url
                    }))
                )
            )
            app.use((err, req, res, _next) => res.status(400).json({ code: err.code || 'storage' }))
            const listener = app.listen(0, '127.0.0.1')
            await once(listener, 'listening')
            t.after(() => {
                listener.closeAllConnections()
                listener.close()
            })
            const submit = async (files) => {
                const form = new FormData()
                for (const data of files) form.append('files', new Blob([data], { type: 'application/pdf' }), 'fixture.pdf')
                const result = await fetch('http://127.0.0.1:' + listener.address().port + '/fixture', { method: 'POST', body: form })
                return [result.status, await result.json()]
            }
            const [status, body] = await submit([bytes])
            assert.equal(status, 200, body.code)
            const [info] = body
            assert.equal(info.size, bytes.length)
            assert.equal(info.blobSize, bytes.length)
            assert.equal(info.path, info.blobName)
            assert.equal(info.container, 'offline-fixture')
            assert.equal(new URL(info.url).search, '')
            assert.ok((await provider.getFileFromUpload('/' + info.path)).equals(bytes))
            const before = await container.getBlockBlobClient(info.path).getProperties()
            assert.equal(before.contentType, 'application/pdf')
            assert.equal(before.contentDisposition, 'inline')
            assert.deepEqual(await submit([bytes, bytes]), [400, { code: 'LIMIT_FILE_COUNT' }])
            assert.deepEqual(await submit([Buffer.alloc(1024 * 1024 + 1)]), [400, { code: 'LIMIT_FILE_SIZE' }])
            const listed = []
            for await (const blob of container.listBlobsFlat()) listed.push(blob.name)
            assert.deepEqual(listed, [info.path])
            await provider.removeSpecificFileFromUpload(info.path)
            assert.equal(await container.getBlockBlobClient(info.path).exists(), false)
        }
    )
