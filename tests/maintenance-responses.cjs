'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: pause } = require('node:timers/promises')
const { makeTrial, hash, suffix } = require('./fixtures/assistant-response.cjs')
const scope = Object.freeze({
    actor: 'learner-a',
    role: 'student',
    course: 'course-a',
    session: 'memory-a',
    route: 'route-a',
    revision: 'rev-a',
    turn: 'turn-a'
})
const key = hash(Object.values(scope).slice(0, -1))
const input = { text: 'Synthetic question π', files: [] }
const structured = (answer = 'Lesson 1', sources = []) => JSON.stringify({ answer, sources })
const delta = (text) => ({ type: 'response.output_text.delta', delta: text })
const completed = (...output) => ({ type: 'response.completed', response: { status: 'completed', output } })
const message = (text, annotations = []) => ({
    type: 'message',
    status: 'completed',
    role: 'assistant',
    content: [{ type: 'output_text', text, annotations }]
})
const ok = (text = structured(), annotations = []) => [delta(text.slice(0, 5)), delta(text.slice(5)), completed(message(text, annotations))]
const tool = (args = { unit: 'geometry' }, call_id = 'fixture-1', name = 'read_unit') => [
    completed({ type: 'function_call', name, arguments: JSON.stringify(args), call_id })
]
const decline = [
    completed({ type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'refusal', refusal: 'I cannot help.' }] })
]
function sink(events) {
    return new Response(events.map((e) => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' }
    })
}
function setup(scenario = [ok()], override = {}, ms = 2000) {
    const writes = [],
        reads = [],
        calls = [],
        grants = []
    const known = new Set(['unit-source', 'file-a'])
    const owner = {
        permit(b, op) {
            grants.push(op)
            return Object.keys(scope).every((k) => k === 'turn' || b[k] === scope[k])
        },
        history() {
            return {
                scope: key,
                messages: [
                    { role: 'user', content: 'Previous turn' },
                    { role: 'assistant', content: 'Earlier answer' }
                ]
            }
        },
        file(b, id, op) {
            reads.push(op)
            if (id === 'file-a' && known.has(id)) return { id, scope: key, extract: 'Authorised local extract.' }
        },
        sourceExists(b, id) {
            return known.has(id)
        },
        lookup(b, unit) {
            if (unit === 'geometry') return { source: 'unit-source', excerpt: 'Triangle area.' }
        },
        commit(b, id, ref, output) {
            writes.push({ id, ref, output })
            return true
        },
        ...override
    }
    const mock = async (body, signal) => {
        const round = calls.length
        calls.push(body)
        const next = scenario[round]
        if (typeof next === 'function') return next(body, signal)
        if (typeof next === 'number')
            return new Response(JSON.stringify({ error: { message: 'sensitive fixture detail' } }), {
                status: next,
                headers: { 'content-type': 'application/json' }
            })
        if (!next) throw Error('Unexpected replay')
        return sink(next)
    }
    return { ...makeTrial(mock, owner, ms), writes, reads, calls, grants, known, owner }
}
function secure(calls) {
    for (const data of calls) {
        assert.equal(data.store, false)
        assert.equal(data.parallel_tool_calls, false)
        assert.equal(data.max_output_tokens, 512)
        assert.equal(data.text.format.strict, true)
        assert.equal(data.stream, true)
        assert.equal(data.truncation, 'disabled')
        assert.equal(data.model, 'fixture-model')
        assert(!('previous_response_id' in data) && !('conversation' in data) && !('metadata' in data))
        assert(!/learner-a|course-a|memory-a|thread_|turn-a|route-a|rev-a/.test(JSON.stringify(data)))
        assert.deepEqual(
            data.input.slice(0, 2).map((m) => m.role),
            ['user', 'assistant']
        )
    }
}
test('one Unicode result, manual state and no automatic replay of an acknowledged turn', async () => {
    const f = setup([ok(structured('π × 3 and カ'))])
    const done = await f.execute(scope, input)
    assert.equal(done.status, 'complete')
    assert.equal(done.answer, 'π × 3 and カ')
    assert.match(done.reference, /^[a-f0-9-]{36}$/)
    assert.equal((await f.execute(scope, input)).reference, done.reference)
    assert.equal((await f.execute(scope, { ...input, text: 'changed' })).status, 'conflict')
    assert.equal(f.writes.length, 1)
    assert.equal(f.calls.length, 1)
    secure(f.calls)
})
test('strict tool input, ordered output and an owned source binding', async () => {
    const f = setup([tool(), ok(structured('Triangle area', ['unit-source']))])
    const result = await f.execute(scope, input)
    assert.equal(result.status, 'complete')
    assert.equal(result.lookups, 1)
    assert.equal(f.calls.length, 2)
    const body = f.calls[1]
    assert.equal(body.tools[0].strict, true)
    assert.equal(body.input.at(-2).type, 'function_call')
    assert.equal(body.input.at(-1).type, 'function_call_output')
    assert.equal(body.input.at(-2).call_id, body.input.at(-1).call_id)
    assert.equal(JSON.parse(body.input.at(-1).output).source, 'unit-source')
    assert.equal(f.writes.length, 1)
    secure(f.calls)
})
test('attachment always rechecks ownership and historical gateway suffix', async () => {
    const f = setup([ok(structured('From the text', ['file-a']))])
    const res = await f.execute(scope, { ...input, files: ['file-a'] })
    assert.equal(res.status, 'complete')
    assert.deepEqual(f.reads, ['attach', 'read', 'read', 'read'])
    assert.equal(f.historical(scope, suffix, 'file-a'), 'Authorised local extract.')
    assert.throws(() => f.historical({ ...scope, actor: 'other' }, suffix, 'file-a'), /denied/)
    assert.throws(() => f.historical(scope, 'other', 'file-a'), /denied/)
    f.known.delete('file-a')
    assert.throws(() => f.historical(scope, suffix, 'file-a'), /denied/)
    assert.equal((await f.execute(scope, { ...input, files: ['file-a'] })).status, 'denied')
    secure(f.calls)
})
for (const field of Object.keys(scope).filter((k) => k !== 'turn')) {
    test('changed ' + field + ' cannot access state', async () => {
        const f = setup()
        assert.equal((await f.execute({ ...scope, [field]: 'other' }, input)).status, 'denied')
        assert.equal(f.calls.length + f.writes.length, 0)
    })
}
const negative = [
    ['legacy thread', { scope: { thread_id: 'thread_previous' }, want: 'denied' }],
    ['caller-supplied ID', { input: { widgetId: 'external' } }],
    ['overlong text', { input: { text: 'x'.repeat(2049) } }],
    ['excess files', { input: { files: Array.from({ length: 6 }, (_, i) => 'file-' + i) } }],
    ['duplicate files', { input: { files: ['file-a', 'file-a'] } }],
    ['foreign file', { input: { files: ['file-b'] }, want: 'denied' }],
    [
        'binding drift',
        { input: { files: ['file-a'] }, owner: { file: () => ({ id: 'file-a', scope: 'other', extract: 'x' }) }, want: 'denied' }
    ],
    ['missing ordered history', { owner: { history: () => null }, want: 'continuity' }],
    ['stale history', { owner: { history: () => ({ scope: 'other', messages: [] }) }, want: 'continuity' }],
    [
        'incomplete turn',
        { owner: { history: () => ({ scope: key, messages: [{ role: 'user', content: 'unfinished' }] }) }, want: 'continuity' }
    ],
    [
        'unexpected history role',
        {
            owner: {
                history: () => ({
                    scope: key,
                    messages: [
                        { role: 'system', content: 'x' },
                        { role: 'assistant', content: 'y' }
                    ]
                })
            },
            want: 'continuity'
        }
    ],
    ['unapproved tool', { sequence: [tool({}, 'one', 'send')] }],
    ['tool attempts to set a session', { sequence: [tool({ unit: 'geometry', sessionId: 'external' })] }],
    ['tool references unowned unit', { sequence: [tool({ unit: 'other' })], want: 'denied' }],
    [
        'tool returned extra fields',
        { sequence: [tool()], owner: { lookup: () => ({ source: 'unit-source', excerpt: 'test', unexpected: 1 }) }, want: 'denied' }
    ],
    ['tools off', { sequence: [tool()], owner: { permit: (b, op) => op !== 'lookup' }, want: 'denied' }],
    ['duplicate tool call', { sequence: [tool(), tool()] }],
    ['bounded turns', { sequence: [tool(), tool(undefined, 'two'), tool(undefined, 'three')] }],
    ['unapproved citation', { sequence: [ok(structured('Unbound', ['file-a']))], want: 'denied' }],
    ['omitted citation', { sequence: [tool(), ok()] }],
    ['incomplete terminal', { sequence: [[delta('private'), { type: 'response.incomplete' }]], want: 'unavailable' }],
    ['refusal', { sequence: [decline], want: 'declined' }],
    ['provider error', { sequence: [[{ type: 'response.failed' }]], want: 'unavailable' }],
    ['truncated stream', { sequence: [[delta('private')]] }],
    ['wrong final text', { sequence: [[delta('wrong'), completed(message(structured()))]] }],
    ['malformed JSON', { sequence: [ok('{')] }],
    ['additional fields', { sequence: [ok(JSON.stringify({ answer: 'test', sources: [], blockId: 'untrusted' }))] }],
    ['unapproved file annotation', { sequence: [ok(structured(), [{ type: 'file_path' }])] }],
    ['duplicate terminals', { sequence: [[...ok(), completed(message(structured()))]] }],
    ['multiple outputs', { sequence: [[completed(message(structured()), message(structured()))]] }],
    ['oversized output', { sequence: [[delta('a'.repeat(8193))]], want: 'too_large' }],
    ['rate limited', { sequence: [429], want: 'busy' }],
    ['provider unavailable', { sequence: [503], want: 'unavailable' }],
    ['commit rejected', { sequence: [ok()], owner: { commit: () => false }, want: 'conflict' }]
]
for (const [name, cfg] of negative) {
    test(name + ' fails without a persisted answer', async () => {
        const f = setup(cfg.sequence || [], cfg.owner)
        const incoming = { ...scope, ...cfg.scope },
            body = { ...input, ...cfg.input }
        const reply = await f.execute(incoming, body)
        assert.equal(reply.status, cfg.want || 'invalid')
        assert.equal(f.calls.length, cfg.sequence?.length || 0)
        if (f.calls.length) assert.equal((await f.execute(incoming, body)).status, 'conflict')
        assert.equal(f.calls.length, cfg.sequence?.length || 0)
        assert.equal(f.writes.length, 0)
        assert.deepEqual(Object.keys(reply).sort(), ['lookups', 'requests', 'status'])
        secure(f.calls)
    })
}

test('session lease and interruption prevent concurrent and delayed writes', async () => {
    let ready
    const begin = new Promise((resolve) => {
        ready = resolve
    })
    const controller = new AbortController()
    const f = setup([
        async (_, signal) => {
            ready()
            await pause(500, null, { signal })
            return sink(ok())
        }
    ])
    const first = f.execute(scope, input, controller.signal)
    await begin
    assert.equal((await f.execute({ ...scope, turn: 'turn-b' }, input)).status, 'busy')
    controller.abort()
    assert.equal((await first).status, 'cancelled')
    assert.equal((await f.execute(scope, input)).status, 'conflict')
    assert.equal(f.writes.length, 0)
    assert.equal(f.calls.length, 1)
})
test('service deadline stops incomplete responses', async () => {
    const f = setup(
        [
            async (_, signal) => {
                await pause(500, null, { signal })
                return sink(ok())
            }
        ],
        {},
        60
    )
    assert.equal((await f.execute(scope, input)).status, 'timeout')
    assert.equal(f.writes.length, 0)
    assert.equal(f.calls.length, 1)
})
test('entitlement withdrawn after the final frame prevents publication', async () => {
    const f = setup([
        async () => {
            f.owner.permit = () => false
            return sink(ok())
        }
    ])
    assert.equal((await f.execute(scope, input)).status, 'denied')
    assert.equal(f.calls.length, 1)
    assert.equal(f.writes.length, 0)
})
test('withdrawn source is not carried over to the next model call', async () => {
    const f = setup([
        async () => {
            f.known.delete('file-a')
            return sink(tool())
        }
    ])
    assert.equal((await f.execute(scope, { ...input, files: ['file-a'] })).status, 'denied')
    assert.equal(f.calls.length, 1)
    assert.equal(f.writes.length, 0)
})
