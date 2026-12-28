'use strict'
// Synthetic contract trial. No live credentials, remote client or production registration.
const { createRequire } = require('node:module')
const { randomUUID, createHash } = require('node:crypto')
const { OpenAI } = createRequire(require.resolve('../../packages/components/package.json'))('openai')
const endpoint = 'https://fixture.invalid/v1'
const required = ['actor', 'role', 'course', 'session', 'route', 'revision', 'turn']
const safe = (id) => typeof id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(id)
const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const checked = (v, kind = 'invalid') => {
    if (!v) throw new TrialError(kind)
}
const text = (v, n) => typeof v === 'string' && v.trim().length > 0 && Buffer.byteLength(v) <= n
const shape = (obj, keys) =>
    obj &&
    typeof obj === 'object' &&
    !Array.isArray(obj) &&
    Object.keys(obj).length === keys.length &&
    keys.every((k) => Object.hasOwn(obj, k))
class TrialError extends Error {}
const resultSchema = {
    type: 'object',
    properties: {
        answer: { type: 'string' },
        sources: { type: 'array', items: { type: 'string' } }
    },
    required: ['answer', 'sources'],
    additionalProperties: false
}
const lookup = {
    type: 'function',
    name: 'read_unit',
    description: 'Read the current assigned unit.',
    strict: true,
    parameters: { type: 'object', properties: { unit: { type: 'string' } }, required: ['unit'], additionalProperties: false }
}
const suffix = 'openai-assistants-file/download'
function makeTrial(sink, owner, limitMs = 2500) {
    checked(typeof sink === 'function' && Number.isInteger(limitMs) && limitMs > 0 && limitMs <= 30000)
    const inflight = new Set(),
        receipts = new Map(),
        started = new Set()
    const client = new OpenAI({
        apiKey: 'fixture',
        organization: null,
        project: null,
        baseURL: endpoint,
        maxRetries: 0,
        timeout: limitMs,
        logLevel: 'off',
        fetch: async (url, init) => {
            checked(String(url) === endpoint + '/responses' && init.method === 'POST')
            return sink(JSON.parse(init.body), init.signal)
        }
    })
    const bound = (binding, operation) => {
        checked(shape(binding, required) && required.every((k) => safe(binding[k])), 'denied')
        checked(owner.permit(binding, operation) === true, 'denied')
        return hash(required.slice(0, -1).map((k) => binding[k]))
    }
    function file(binding, name, op) {
        bound(binding, op)
        checked(safe(name), 'denied')
        const hit = owner.file(binding, name, op)
        checked(hit && hit.id === name && hit.scope === bound(binding, op) && text(hit.extract, 2048), 'denied')
        return hit
    }
    const historical = (binding, pathname, name) => {
        checked(pathname === suffix, 'denied')
        return file(binding, name, 'download').extract
    }
    async function execute(scope, input, userSignal) {
        const local = AbortSignal.timeout(limitMs)
        const signal = userSignal ? AbortSignal.any([userSignal, local]) : local
        const b = Object.freeze({ ...scope })
        let key,
            claimed = false,
            requests = 0,
            lookups = 0
        try {
            const ownerKey = bound(b, 'predict')
            signal.throwIfAborted()
            checked(
                shape(input, ['text', 'files']) &&
                    text(input.text, 2048) &&
                    Array.isArray(input.files) &&
                    input.files.length <= 5 &&
                    input.files.every(safe) &&
                    new Set(input.files).size === input.files.length
            )
            const fingerprint = hash(input)
            key = hash([ownerKey, b.turn])
            if (receipts.has(key)) {
                const receipt = receipts.get(key)
                checked(receipt.request === fingerprint, 'conflict')
                checked(
                    receipt.sources.every((id) => owner.sourceExists(b, id)),
                    'denied'
                )
                return { status: 'duplicate', reference: receipt.reference, requests, lookups }
            }
            checked(!started.has(key), 'conflict')
            checked(!inflight.has(ownerKey), 'busy')
            inflight.add(ownerKey)
            claimed = true
            const history = owner.history(b)
            checked(
                history &&
                    history.scope === ownerKey &&
                    Array.isArray(history.messages) &&
                    history.messages.length <= 12 &&
                    history.messages.length % 2 === 0,
                'continuity'
            )
            const messages = history.messages.map((m, i) => {
                checked(shape(m, ['role', 'content']) && m.role === (i % 2 ? 'assistant' : 'user') && text(m.content, 2048), 'continuity')
                return { role: m.role, content: m.content }
            })
            const okSources = new Set()
            const content = [{ type: 'input_text', text: input.text }]
            const files = input.files.slice()
            for (const ref of files) {
                file(b, ref, 'attach')
                const { extract } = file(b, ref, 'read')
                okSources.add(ref)
                content.push({ type: 'input_text', text: JSON.stringify({ source: ref, extract }) })
            }
            messages.push({ role: 'user', content })
            const ids = new Set()
            while (requests < 3) {
                signal.throwIfAborted()
                bound(b, 'predict')
                for (const id of files) file(b, id, 'read')
                checked(Buffer.byteLength(JSON.stringify(messages)) <= 24576, 'too_large')
                started.add(key)
                requests++
                const events = await client.responses.create(
                    {
                        model: 'fixture-model',
                        store: false,
                        stream: true,
                        parallel_tool_calls: false,
                        max_output_tokens: 512,
                        instructions: 'Use only authorised synthetic sources. Give one structured result or decline.',
                        input: messages,
                        tools: owner.permit(b, 'lookup') ? [lookup] : [],
                        truncation: 'disabled',
                        text: { format: { type: 'json_schema', strict: true, name: 'lesson', schema: resultSchema } }
                    },
                    { signal, timeout: limitMs, maxRetries: 0 }
                )
                let completed,
                    joined = '',
                    frames = 0
                for await (const event of events) {
                    signal.throwIfAborted()
                    checked(++frames <= 256 && !completed)
                    if (event.type === 'response.output_text.delta') {
                        checked(typeof event.delta === 'string')
                        joined += event.delta
                        checked(Buffer.byteLength(joined) <= 8192, 'too_large')
                    } else if (event.type === 'response.completed') completed = event.response
                    else if (['response.failed', 'response.incomplete', 'error'].includes(event.type)) throw new TrialError('unavailable')
                    else
                        checked(
                            [
                                'response.created',
                                'response.in_progress',
                                'response.output_item.added',
                                'response.output_item.done',
                                'response.content_part.added',
                                'response.content_part.done',
                                'response.output_text.done',
                                'response.function_call_arguments.delta',
                                'response.function_call_arguments.done',
                                'response.refusal.delta',
                                'response.refusal.done'
                            ].includes(event.type)
                        )
                }
                checked(completed?.status === 'completed' && Array.isArray(completed.output) && completed.output.length === 1)
                const item = completed.output[0]
                if (item.type === 'function_call') {
                    checked(
                        !joined && item.name === lookup.name && safe(item.call_id) && !ids.has(item.call_id) && lookups < 2 && requests < 3
                    )
                    checked(text(item.arguments, 1024))
                    const args = JSON.parse(item.arguments)
                    checked(shape(args, ['unit']) && safe(args.unit))
                    bound(b, 'lookup')
                    signal.throwIfAborted()
                    ids.add(item.call_id)
                    lookups++
                    const value = owner.lookup(b, args.unit)
                    checked(
                        shape(value, ['source', 'excerpt']) &&
                            text(value.excerpt, 1024) &&
                            safe(value.source) &&
                            owner.sourceExists(b, value.source),
                        'denied'
                    )
                    okSources.add(value.source)
                    messages.push(
                        { type: 'function_call', name: item.name, arguments: item.arguments, call_id: item.call_id },
                        { type: 'function_call_output', call_id: item.call_id, output: JSON.stringify(value) }
                    )
                    continue
                }
                checked(item.type === 'message' && item.role === 'assistant' && item.status === 'completed' && item.content?.length === 1)
                const part = item.content[0]
                if (part.type === 'refusal') throw new TrialError('declined')
                checked(
                    part.type === 'output_text' &&
                        joined === part.text &&
                        text(joined, 8192) &&
                        (!part.annotations || !part.annotations.length)
                )
                const outcome = JSON.parse(joined)
                checked(
                    shape(outcome, ['answer', 'sources']) &&
                        text(outcome.answer, 2048) &&
                        Array.isArray(outcome.sources) &&
                        outcome.sources.length <= 7 &&
                        new Set(outcome.sources).size === outcome.sources.length
                )
                checked(
                    outcome.sources.every((s) => safe(s) && okSources.has(s) && owner.sourceExists(b, s)),
                    'denied'
                )
                checked(!okSources.size || outcome.sources.length > 0, 'invalid')
                signal.throwIfAborted()
                bound(b, 'commit')
                for (const id of files) file(b, id, 'read')
                const reference = randomUUID()
                const receipt = { reference, request: fingerprint, sources: [...outcome.sources] }
                checked(owner.commit(b, key, reference, outcome) === true, 'conflict')
                receipts.set(key, receipt)
                return { status: 'complete', reference, requests, lookups, answer: outcome.answer, sources: outcome.sources }
            }
            throw new TrialError('unavailable')
        } catch (error) {
            const status = signal.aborted
                ? local.aborted
                    ? 'timeout'
                    : 'cancelled'
                : error instanceof TrialError
                ? error.message
                : error?.status === 429
                ? 'busy'
                : error instanceof SyntaxError
                ? 'invalid'
                : 'unavailable'
            return { status, requests, lookups }
        } finally {
            if (claimed) inflight.delete(hash(required.slice(0, -1).map((k) => b[k])))
        }
    }
    return { execute, historical }
}
module.exports = { makeTrial, hash, suffix }
