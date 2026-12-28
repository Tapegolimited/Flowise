import http, { IncomingMessage, ServerResponse, Server } from 'node:http'
import { mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { Admission } from './Admission'
import { matches, OriginPolicy, Policy } from './OriginPolicy'

// Bound untrusted collections before third-party schema validation. File payloads
// count against the byte allowance on the grant, never against a separate bypass.
function bounded(raw: Buffer) {
    let body
    try {
        body = JSON.parse(raw.toString('utf8'))
    } catch {
        return false
    }
    const pending: Array<[unknown, number]> = [[body, 0]]
    let entries = 0
    while (pending.length) {
        const [current, depth] = pending.pop()!
        if (depth > 32 || ++entries > 8192) return false
        if (current && typeof current === 'object') {
            const keys = Object.keys(current)
            if (keys.length > 512) return false
            for (const key of keys) {
                if (key.length > 256 || ['__proto__', 'constructor', 'prototype'].includes(key)) return false
                pending.push([(current as Record<string, unknown>)[key], depth + 1])
            }
        }
    }
    return true
}

function fail(res: ServerResponse, status: number) {
    if (res.destroyed || res.writableEnded) return
    if (res.headersSent) {
        res.destroy()
        return
    }
    if (status === 429 || status === 503) res.setHeader('retry-after', '5')
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' })
    res.end(JSON.stringify({ error: status === 429 ? 'busy' : status === 413 ? 'too_large' : status >= 500 ? 'unavailable' : 'denied' }))
}
function forward(
    req: IncomingMessage,
    res: ServerResponse,
    raw: Buffer,
    socketPath: string,
    signal: AbortSignal,
    workspace: string,
    graph: string
) {
    // No forwarded client IP, ingress approval or grant is exposed to Express.
    const headers: http.OutgoingHttpHeaders = {}
    for (const key of [
        'content-type',
        'content-length',
        'authorization',
        'accept',
        'cookie',
        'origin',
        'x-request-from',
        'x-tt-ai-trace'
    ]) {
        if (req.headers[key] !== undefined) headers[key] = req.headers[key]
    }
    // These two values come exclusively from the verified rule, never from input headers.
    headers['x-flowise-workspace'] = workspace
    headers['x-flowise-graph'] = graph
    const backend = http.request({ socketPath, agent: false, method: req.method, path: req.url, headers, signal }, (upstream) => {
        const safe: http.OutgoingHttpHeaders = {}
        for (const key of [
            'content-type',
            'content-length',
            'content-disposition',
            'cache-control',
            'content-security-policy',
            'etag',
            'x-content-type-options',
            'x-frame-options',
            'retry-after',
            'set-cookie'
        ]) {
            if (upstream.headers[key] !== undefined) safe[key] = upstream.headers[key]
        }
        res.writeHead(upstream.statusCode || 502, safe)
        upstream.once('error', () => fail(res, 502))
        upstream.pipe(res)
    })
    backend.once('error', () => fail(res, 502))
    backend.end(raw)
}

// Optional signed ingress for a single instance. The original application is
// reachable only on a fresh socket inside an owner-only directory. Its native
// sessions, graph keys and permission checks still run on every forwarded call.
export async function guardedServer(native: Server, policy: Policy) {
    const grants = new OriginPolicy(policy)
    const queue = new Admission(policy.concurrency, policy.queueMs)
    const cancellations = new Admission(1, 0)
    const folder = mkdtempSync(join(tmpdir(), 'flowise-'))
    const socket = join(folder, 'native.sock')
    if (process.platform === 'win32' || Buffer.byteLength(socket) > 102) {
        rmdirSync(folder)
        throw new Error('Origin requires a short private Unix socket path')
    }
    native.listen(socket)
    await once(native, 'listening')
    const serve = async (req: IncomingMessage, res: ServerResponse) => {
        if (req.method === 'GET' && req.url === '/api/v1/ping') {
            if (!native.listening) return fail(res, 503)
            res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' })
            res.end('pong')
            return
        }
        const now = () => Math.floor(Date.now() / 1000)
        const allowed = grants.verify(req, now())
        if (typeof allowed === 'number') {
            fail(res, allowed)
            return
        }
        const abort = new AbortController()
        const stop = () => abort.abort()
        req.once('aborted', stop)
        res.once('close', stop)
        const lane = ['abort', 'silence'].includes(allowed.rule.operation) ? cancellations : queue
        const release = await lane.enter(abort.signal)
        if (!release) {
            fail(res, 429)
            return
        }
        if (abort.signal.aborted) {
            release()
            return
        }
        const deadline = setTimeout(
            () => {
                fail(res, 504)
                stop()
            },
            allowed.rule.role === 'worker' ? 240000 : 30000
        )
        const done = () => {
            clearTimeout(deadline)
            release()
        }
        res.once('close', done)
        res.once('finish', done)
        const chunks: Buffer[] = []
        let bytes = 0
        for await (const chunk of req) {
            bytes += chunk.length
            if (bytes > allowed.rule.maxBytes) {
                fail(res, 413)
                return
            }
            chunks.push(chunk)
        }
        const raw = Buffer.concat(chunks, bytes)
        chunks.length = 0
        if (abort.signal.aborted || now() >= allowed.expires || !matches(allowed, req, raw)) {
            fail(res, 403)
            return
        }
        if (req.headers['content-type']?.toLowerCase().startsWith('application/json') && !bounded(raw)) {
            fail(res, 413)
            return
        }
        forward(req, res, raw, socket, abort.signal, allowed.rule.workspace, allowed.rule.graph)
    }
    const server = http.createServer((req, res) => {
        void serve(req, res).catch(() => fail(res, 503))
    })
    server.headersTimeout = 10000
    server.requestTimeout = 30000
    server.on('checkContinue', (_req, res) => fail(res, 417))
    const shutdown = () => {
        if (native.listening)
            native.close(() => {
                rmdirSync(folder)
            })
    }
    server.once('close', shutdown)
    server.once('error', shutdown)
    return server
}
