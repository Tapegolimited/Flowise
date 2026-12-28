'use strict'
const assert = require('node:assert/strict')
const { test } = require('node:test')
const http = require('node:http')
const { once } = require('node:events')
const { createRequire } = require('node:module')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const server = createRequire(require.resolve('../packages/server/package.json'))
const components = createRequire(require.resolve('../packages/components/package.json'))
const express = server('express')
const axios = components('axios')
const Form = components('form-data')
const { WebSocket, WebSocketServer } = components('ws')
const { SSEStreamer } = server('./dist/utils/SSEStreamer')

async function loopback(t, handler) {
    const listener = http.createServer(handler)
    listener.listen(0, '127.0.0.1')
    await once(listener, 'listening')
    t.after(() => {
        listener.closeAllConnections()
        listener.close()
    })
    return [listener, 'http://127.0.0.1:' + listener.address().port]
}

test('Axios sends a bounded multipart body with the file preserved and cleans an incomplete upload', { timeout: 8000 }, async (t) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'flowise-upload-fixture-'))
    const previous = process.env.BLOB_STORAGE_PATH
    process.env.BLOB_STORAGE_PATH = directory
    t.after(() => {
        if (previous === undefined) delete process.env.BLOB_STORAGE_PATH
        else process.env.BLOB_STORAGE_PATH = previous
        fs.rmSync(directory, { recursive: true, force: true })
    })
    components('./dist/src/utils')
    const { LocalStorageProvider } = components('./dist/src/storage')
    const upload = new LocalStorageProvider().getMulterStorage()
    upload.limits = { files: 1, fileSize: 8 }
    const app = express()
    app.post('/files', upload.single('file'), (req, res) => {
        const content = fs.readFileSync(req.file.path, 'utf8')
        fs.unlinkSync(req.file.path)
        res.json({ content })
    })
    app.use((error, req, res, next) => res.status(413).json({ code: error.code }))
    app.get('/redirect', (_, res) => res.redirect('/status'))
    app.get('/status', (_, res) => res.send('ok'))
    const [, baseURL] = await loopback(t, app)
    const client = axios.create({ baseURL, timeout: 2000, proxy: false, maxRedirects: 0, validateStatus: () => true })
    assert.equal((await client.get('/redirect')).status, 302)
    assert.equal((await client.get('/redirect', { maxRedirects: 1 })).data, 'ok')
    for (const content of ['12345678', '123456789']) {
        const form = new Form()
        form.append('file', Buffer.from(content), 'fixture.txt')
        const r = await client.post('/files', form, { headers: form.getHeaders() })
        assert.equal(r.status, content.length === 8 ? 200 : 413)
        assert.deepEqual(r.data, content.length === 8 ? { content } : { code: 'LIMIT_FILE_SIZE' })
        assert.deepEqual(fs.readdirSync(path.join(directory, 'uploads')), [])
    }
    const clientRequest = http.request(baseURL + '/files', {
        method: 'POST',
        headers: { 'Content-Type': 'multipart/form-data; boundary=fixture' }
    })
    clientRequest.on('error', () => {})
    clientRequest.write(
        '--fixture\r\nContent-Disposition: form-data; name="file"; filename="sample.txt"\r\nContent-Type: text/plain\r\n\r\nhalf'
    )
    async function hasFiles(expected) {
        for (let i = 0; i < 100; ++i) {
            if (Boolean(fs.readdirSync(path.join(directory, 'uploads')).length) === expected) return
            await new Promise((resolve) => setTimeout(resolve, 10))
        }
        assert.fail('temporary upload lifecycle did not reach state ' + expected)
    }
    await hasFiles(true)
    clientRequest.destroy()
    await hasFiles(false)
})
test('a disconnected SSE client does not receive further tokens or affect a different chat', () => {
    const s = new SSEStreamer()
    const data = []
    s.addExternalClient('fixture-a', {
        write() {
            throw Error('disconnected')
        }
    })
    s.addExternalClient('fixture-b', {
        write(chunk) {
            data.push(chunk)
        },
        end() {}
    })
    s.streamTokenEvent('fixture-a', 'first')
    assert.ok(!s.hasClient('fixture-a'))
    s.streamTokenEvent('fixture-b', 'second')
    s.removeClient('fixture-b')
    s.streamTokenEvent('fixture-b', 'third')
    assert.match(data.join(''), /second/)
    assert.doesNotMatch(data.join(''), /first|third/)
    assert.ok(!s.hasClient('fixture-b'))
})
test('WebSocket closes cleanly on a loopback echo exchange', { timeout: 5000 }, async (t) => {
    const [listener, url] = await loopback(t)
    const wsServer = new WebSocketServer({ server: listener, maxPayload: 1024 })
    t.after(() => {
        for (const client of wsServer.clients) client.terminate()
        wsServer.close()
    })
    wsServer.on('connection', (socket) => socket.on('message', (data) => socket.send(data)))
    const client = new WebSocket(url.replace('http:', 'ws:'))
    await once(client, 'open')
    const reply = once(client, 'message')
    client.send('example')
    assert.equal(String((await reply)[0]), 'example')
    client.close(1000)
    assert.equal((await once(client, 'close'))[0], 1000)
})
