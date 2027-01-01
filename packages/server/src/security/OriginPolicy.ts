import { createHash, createPublicKey, KeyObject } from 'node:crypto'
import { IncomingMessage } from 'node:http'
import { readFileSync, statSync } from 'node:fs'
import jwt from 'jsonwebtoken'

const opaque = /^[A-Za-z0-9_-]{1,96}$/
const identity = /^[A-Za-z0-9_-]{16,96}$/
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const digest = /^[a-f0-9]{64}$/
const actorOps = [
    'predict',
    'abort',
    'read',
    'upload',
    'download',
    'speak',
    'silence',
    'feedback',
    'change-feedback',
    'config',
    'streaming'
]
const roles = {
    student: actorOps,
    parent: ['predict', 'abort', 'config', 'streaming'],
    tutor: ['predict', 'abort', 'config', 'streaming'],
    worker: ['predict', 'mcp'],
    operator: ['inventory', 'editor', 'tools', 'settings']
}
type Role = keyof typeof roles
interface Rule {
    id: string
    issuer: string
    alias: string
    course: string
    workspace: string
    role: Role
    operation: string
    graph: string
    origin: string
    maxBytes: number
    perMinute: number
    overrides?: string[]
}
export interface Policy {
    version: 1
    revision: string
    concurrency: number
    queueMs: number
    publicKeys: Record<string, string>
    grants: Rule[]
}
export interface Permit {
    rule: Rule
    proof: string
    resource: string
    expires: number
}
export const hash = (value: Buffer | string) => createHash('sha256').update(value).digest('hex')
const valid = (value: unknown, pattern: RegExp): value is string => typeof value === 'string' && pattern.test(value)
export function loadPolicy(file: string): Policy {
    try {
        if (!file || !statSync(file).isFile() || statSync(file).size > 262144) throw Error()
        const policy = JSON.parse(readFileSync(file, 'utf8'))
        if (!policy || typeof policy !== 'object') throw Error()
        return policy
    } catch {
        throw new Error('Origin policy unavailable or malformed')
    }
}
export function requestDigest(req: Pick<IncomingMessage, 'method' | 'url' | 'headers'>, data: Buffer) {
    const h = req.headers
    return hash(
        JSON.stringify([
            req.method,
            req.url,
            h.origin || '',
            h.accept || '',
            h['content-type'] || '',
            hash(data),
            hash(h.authorization || ''),
            hash(h.cookie || ''),
            h['x-request-from'] || '',
            hash(String(h['x-tt-ai-trace'] || ''))
        ])
    )
}
export function resourceDigest(graph: string, session = '', object = '') {
    return hash(JSON.stringify([graph, session, object]))
}

// The issuer validates actor, course and resource ownership at source, then signs
// one exact native request. This is an extra check. Native auth and RBAC still run.
export class OriginPolicy {
    private readonly rules = new Map<string, Rule>()
    private readonly issuers = new Map<string, KeyObject>()
    private readonly used = new Map<string, number>()
    private readonly windows = new Map<string, number[]>()
    constructor(private readonly config: Policy) {
        if (
            config?.version !== 1 ||
            !valid(config.revision, opaque) ||
            !Array.isArray(config.grants) ||
            !config.grants.length ||
            config.grants.length > 500
        )
            throw Error('Invalid origin policy')
        for (const [issuer, pem] of Object.entries(config.publicKeys)) {
            if (!valid(issuer, opaque) || !pem.startsWith('-----BEGIN PUBLIC KEY-----')) throw Error('Invalid ingress verifier')
            const key = createPublicKey(pem)
            if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1')
                throw Error('Unexpected ingress key type')
            this.issuers.set(issuer, key)
        }
        for (const rule of config.grants) {
            if (
                !valid(rule.id, opaque) ||
                this.rules.has(rule.id) ||
                !valid(rule.alias, opaque) ||
                !valid(rule.course, identity) ||
                !valid(rule.workspace, uuid) ||
                !this.issuers.has(rule.issuer) ||
                !Object.prototype.hasOwnProperty.call(roles, rule.role) ||
                !roles[rule.role].includes(rule.operation) ||
                (rule.role === 'operator' ? rule.graph !== 'operator' : !valid(rule.graph, uuid)) ||
                typeof rule.origin !== 'string' ||
                (rule.origin !== '' && (!rule.origin.startsWith('https://') || new URL(rule.origin).origin !== rule.origin)) ||
                (rule.overrides !== undefined &&
                    (!Array.isArray(rule.overrides) ||
                        rule.overrides.some(
                            (key) => !['sessionId', 'vars', 'ttIndependentChatId', 'ttBoundSourceUploads', 'ttReadingPdf'].includes(key)
                        ))) ||
                !Number.isInteger(rule.maxBytes) ||
                rule.maxBytes < 0 ||
                rule.maxBytes > 40 * 1024 * 1024 ||
                !Number.isInteger(rule.perMinute) ||
                rule.perMinute < 1 ||
                rule.perMinute > 300
            )
                throw Error('Invalid origin grant')
            this.rules.set(rule.id, { ...rule })
        }
    }
    verify(req: IncomingMessage, now: number): Permit | 401 | 403 | 413 | 429 {
        const id = req.headers['x-flowise-grant']
        const token = req.headers['x-flowise-approval']
        const rule = typeof id === 'string' ? this.rules.get(id) : undefined
        if (!rule || typeof token !== 'string' || token.length > 3072) return 401
        const length = Number(req.headers['content-length'] || '0')
        if (!Number.isSafeInteger(length) || length < 0 || length > rule.maxBytes) return 413
        if (req.headers['transfer-encoding'] || req.headers['content-encoding'] || req.headers.upgrade || req.headers.expect) return 403
        if ((req.headers.origin || '') !== rule.origin) return 403
        if (
            rule.role !== 'operator' &&
            (req.headers['x-request-from'] || req.headers.cookie || !/^Bearer [^\s,]+$/.test(req.headers.authorization || ''))
        )
            return 403
        if (rule.role === 'operator' && !req.headers.cookie && !req.headers.authorization) return 403
        let p: jwt.JwtPayload
        try {
            const val = jwt.verify(token, this.issuers.get(rule.issuer)!, {
                algorithms: ['ES256'],
                issuer: rule.issuer,
                audience: 'flowise-origin',
                clockTimestamp: now,
                maxAge: 30
            })
            if (typeof val === 'string') return 401
            p = val
        } catch {
            return 401
        }
        if (
            !p.iat ||
            !p.exp ||
            !Number.isInteger(p.exp) ||
            !Number.isInteger(p.iat) ||
            p.iat > now + 2 ||
            p.exp - p.iat > 30 ||
            p.exp <= p.iat ||
            p.exp <= now ||
            !valid(p.jti, identity) ||
            !valid(p.sub, identity) ||
            p.owner !== p.sub ||
            p.course !== rule.course ||
            p.workspace !== rule.workspace ||
            !valid(p.resource, digest) ||
            !valid(p.proof, digest) ||
            p.role !== rule.role ||
            p.alias !== rule.alias ||
            p.graph !== rule.graph ||
            p.grant !== rule.id ||
            p.operation !== rule.operation ||
            p.revision !== this.config.revision
        )
            return 403
        for (const [id, expiry] of this.used) if (expiry <= now) this.used.delete(id)
        const stamp = hash(rule.issuer + '|' + p.jti)
        if (this.used.has(stamp)) return 403
        for (const [key, times] of this.windows) if (times[times.length - 1] <= now - 60) this.windows.delete(key)
        const lane = ['abort', 'silence'].includes(rule.operation) ? 'cancel' : 'work'
        const actor = hash(rule.issuer + '|' + lane + '|' + p.sub)
        const times = (this.windows.get(actor) || []).filter((t) => t > now - 60)
        if (this.used.size >= 8192 || this.windows.size >= 8192 || times.length >= rule.perMinute) return 429
        this.used.set(stamp, p.exp)
        times.push(now)
        this.windows.set(actor, times)
        return { rule, proof: p.proof, resource: p.resource, expires: p.exp }
    }
}

export function matches(permit: Permit, req: IncomingMessage, raw: Buffer): boolean {
    const { rule, resource } = permit
    const { graph, operation } = rule
    if (!req.url || raw.length !== Number(req.headers['content-length'] || 0) || requestDigest(req, raw) !== permit.proof) return false
    const [route, query = ''] = req.url.split('?')
    if (!/^\/[a-zA-Z0-9/_.-]*$/.test(route) || route.includes('..') || route.includes('//') || req.url.split('?').length > 2) return false
    const verb = req.method
    const type = req.headers['content-type'] || ''
    if (verb === 'GET' && raw.length) return false
    if (verb !== 'GET' && (!raw.length || !type)) return false
    const params = new URLSearchParams(query)
    const keys = Array.from(params.keys())
    if (keys.length !== new Set(keys).size) return false
    if (keys.length && !['read', 'download'].includes(operation)) return false
    const base = '/api/v1/'
    const at = (method: string, path: string) => verb === method && route === base + path
    if (rule.role === 'operator') {
        if (verb !== 'GET' || resource !== resourceDigest('operator', '', route)) return false
        if (operation === 'editor') return route === '/' || route === '/canvas' || /^\/assets\/[A-Za-z0-9_.-]+$/.test(route)
        const entries: Record<string, string> = { inventory: 'chatflows', tools: 'tools', settings: 'settings' }
        return at('GET', entries[operation])
    }
    const session = (chat: unknown, extra = '') => valid(chat, opaque) && resource === resourceDigest(graph, chat, extra)
    if (operation === 'config') return at('GET', 'public-chatbotConfig/' + graph) && resource === resourceDigest(graph)
    if (operation === 'streaming') return at('GET', 'chatflows-streaming/' + graph) && resource === resourceDigest(graph)
    if (operation === 'read') {
        const chat = params.get('chatId')
        return (
            at('GET', 'chatmessage/' + graph) &&
            keys.every((k) => ['chatId', 'sessionId'].includes(k)) &&
            (!params.has('sessionId') || valid(params.get('sessionId'), opaque)) &&
            session(chat, params.get('sessionId') || '')
        )
    }
    if (operation === 'download') {
        const file = params.get('fileName')
        return (
            !!file &&
            file.length <= 255 &&
            !/[\\/\x00-\x1f]/.test(file) &&
            file !== '.' &&
            file !== '..' &&
            at('GET', 'get-upload-file') &&
            keys.every((k) => ['chatId', 'fileName', 'chatflowId', 'download'].includes(k)) &&
            params.get('chatflowId') === graph &&
            session(params.get('chatId'), file)
        )
    }
    if (operation === 'upload' || operation === 'abort') {
        const chat = route.slice(route.lastIndexOf('/') + 1)
        if (!session(chat)) return false
        return operation === 'upload'
            ? at('POST', 'attachments/' + graph + '/' + chat) && /^multipart\/form-data;\s*boundary=[A-Za-z0-9_-]{1,70}$/i.test(type)
            : at('PUT', 'chatmessage/abort/' + graph + '/' + chat) &&
                  /^application\/json(?:;\s*charset=utf-8)?$/i.test(type) &&
                  ['{}', '[]'].includes(raw.toString().trim())
    }
    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(type)) return false
    let body
    try {
        body = JSON.parse(raw.toString('utf8'))
    } catch {
        return false
    }
    if (!body || Array.isArray(body) || typeof body !== 'object') return false
    if (body.chatflowId !== undefined && body.chatflowId !== graph) return false
    if (body.chatflowid !== undefined && body.chatflowid !== graph) return false
    if (operation === 'mcp')
        return (
            at('POST', 'mcp/' + graph) &&
            body.jsonrpc === '2.0' &&
            ['initialize', 'tools/list'].includes(body.method) &&
            resource === resourceDigest(graph, '', body.method)
        )
    if (operation === 'predict') {
        const options = body.overrideConfig === undefined ? {} : body.overrideConfig
        if (
            !at('POST', 'prediction/' + graph) ||
            body.evaluation !== undefined ||
            body.evaluationRunId !== undefined ||
            (body.streaming !== undefined && ![true, false, 'true', 'false'].includes(body.streaming)) ||
            !options ||
            typeof options !== 'object' ||
            Array.isArray(options) ||
            Object.keys(options).some((k) => !rule.overrides?.includes(k))
        )
            return false
        const memory = options.sessionId ?? body.sessionId ?? ''
        if (memory !== '' && !valid(memory, opaque)) return false
        if (body.sessionId !== undefined && body.sessionId !== memory) return false
        if (options.vars?.sessionId !== undefined && options.vars.sessionId !== memory) return false
        if (body.chatId === undefined && options.ttIndependentChatId === true && memory)
            return resource === resourceDigest(graph, '', memory)
        return session(body.chatId, memory)
    }
    if (operation === 'speak' || operation === 'silence')
        return (
            body.chatflowId === graph &&
            valid(body.chatMessageId, opaque) &&
            session(body.chatId, body.chatMessageId) &&
            at('POST', 'text-to-speech/' + (operation === 'speak' ? 'generate' : 'abort'))
        )
    if (operation === 'feedback')
        return (
            at('POST', 'feedback/' + graph) &&
            body.chatflowid === graph &&
            valid(body.messageId, opaque) &&
            session(body.chatId, body.messageId)
        )
    if (operation === 'change-feedback') {
        const ref = route.slice(route.lastIndexOf('/') + 1)
        return valid(ref, opaque) && at('PUT', 'feedback/' + ref) && session(body.chatId, ref)
    }
    return false
}
