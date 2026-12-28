'use strict'
// The URL and every response are synthetic. No Zep service or account is used.
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { nodeClass } = c('./dist/nodes/memory/ZepMemory/ZepMemory')
const { setTimeout: pause } = require('node:timers/promises')
const sessions = new Map()
const calls = []
const fake = (body, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'X-Zep-Version': '0.27.2' } })
const domain = 'https://synthetic.invalid'
const noService = 'unavailable-marker'
let down = false,
    initFails = false
global.fetch = async (input, init = {}) => {
    const url = new URL(input)
    assert.equal(url.origin, domain)
    assert.equal(init.headers.Authorization, 'Bearer offline-fixture')
    if (url.pathname === '/healthz') return fake({}, initFails ? 503 : 200)
    const match = /^\/api\/v1\/sessions\/([a-zA-Z0-9-]+)\/memory$/.exec(url.pathname)
    assert(match)
    const id = match[1],
        kind = init.method || 'GET'
    calls.push({ kind, id })
    await pause(id.endsWith('0') ? 6 : 1)
    if (down) return fake({ message: noService }, 503)
    if (kind === 'DELETE') {
        if (!sessions.has(id)) return fake({}, 404)
        sessions.delete(id)
        return fake({})
    }
    if (kind === 'POST') {
        const { messages } = JSON.parse(init.body)
        assert.deepEqual(
            messages.map((m) => m.role),
            ['student', 'tutor']
        )
        const data = sessions.get(id) || { messages: [] }
        data.messages.push(...messages)
        sessions.set(id, data)
        return fake({})
    }
    assert.equal(kind, 'GET')
    assert.equal(url.searchParams.get('lastn'), '6')
    if (!sessions.has(id)) return fake({}, 404)
    const data = sessions.get(id)
    return fake({ ...data, messages: data.messages })
}
const create = (options = {}) =>
    new nodeClass().init(
        {
            credential: '',
            inputs: {
                apiKey: 'offline-fixture',
                baseURL: domain,
                k: '6',
                sessionId: 'base',
                aiPrefix: 'tutor',
                humanPrefix: 'student',
                memoryKey: 'chat_history',
                inputKey: 'question',
                ...options
            }
        },
        '',
        { orgId: 'offline' }
    )
const turn = (tag) => [
    { type: 'userMessage', text: 'query-' + tag },
    { type: 'apiMessage', text: 'reply-' + tag }
]
async function main() {
    assert.equal(process.env.TT_MEMORY_FIXTURE, '1')
    assert(!process.env.ZEP_API_KEY && !process.env.OPENAI_API_KEY)
    const memory = await create()
    const read = (id) => memory.getChatMessages(id, true)
    const save = (id, tag = id) => memory.addChatMessages(turn(tag), id)
    const clear = (id) => memory.clearChatMessages(id)
    const ids = Array.from({ length: 12 }, (_, i) => 'scope-' + i)
    const coverage = (kind) => new Set(calls.filter((c) => c.kind === kind).map((c) => c.id)).size
    await Promise.all(ids.map((id) => read(id)))
    await Promise.all(ids.map((id) => save(id)))
    const histories = await Promise.all(ids.map((id) => read(id)))
    const correctlyScoped = histories.filter(
        (rows, i) => rows.length === 2 && rows[0].content === 'query-' + ids[i] && rows[1].content === 'reply-' + ids[i]
    ).length
    await Promise.all(ids.map((id) => clear(id)))
    const observed = {
        scopes: ids.length,
        readDestinations: coverage('GET'),
        writeDestinations: coverage('POST'),
        clearDestinations: coverage('DELETE'),
        correctlyScoped
    }
    process.stdout.write(JSON.stringify(observed) + '\n')
    assert.equal(correctlyScoped, ids.length)
    for (const verb of ['GET', 'POST', 'DELETE']) assert.equal(coverage(verb), ids.length)
    assert.equal(memory.sessionId, 'base')
    assert.equal(sessions.size, 0)
    const definition = new nodeClass()
    assert.equal(definition.name, 'ZepMemory')
    assert.equal(definition.version, 2)
    assert(definition.baseClasses.includes('BaseChatMemory') && definition.baseClasses.includes('BaseMemory'))
    assert.deepEqual(memory.memoryKeys, ['chat_history'])
    assert(!JSON.stringify(memory).includes('offline-fixture'))
    assert.deepEqual(await memory.chatHistory.getMessages(), [])
    for (const k of ['0', '-1', '101', '2.2', '10extra']) await assert.rejects(create({ k }), { code: 'ZEP_WINDOW' })
    const noKey = await create({ sessionId: '' })
    await assert.rejects(noKey.getChatMessages('', true), { code: 'ZEP_SCOPE' })
    await assert.rejects(noKey.clearChatMessages(''), { code: 'ZEP_SCOPE' })
    await Promise.all([save(ids[3]), clear(ids[4]), read(ids[5])])
    assert.equal((await read(ids[3]))[0].content, 'query-' + ids[3])
    assert.equal((await read(ids[4])).length, 0)
    await clear(ids[3])
    assert.equal(sessions.size, 0)
    await save('', 'base')
    assert.equal((await read(''))[0].content, 'query-base')
    assert.deepEqual(await read(ids[0]), [])
    for (let i = 0; i < 7; i++) await save(ids[1], 'order' + i)
    const clipped = await read(ids[1])
    assert.equal(clipped.length, 6)
    assert.deepEqual(
        clipped.map((m) => m.content),
        [4, 5, 6].flatMap((i) => turn('order' + i).map((m) => m.text))
    )
    sessions.set(ids[2], {
        summary: { content: 'Historical summary' },
        messages: [
            { role: 'system', content: 'Stored system item' },
            { role: 'student', content: 'Hello π' },
            { role: 'tutor', content: 'Welcome' }
        ]
    })
    const normalized = await read(ids[2])
    assert.deepEqual(
        normalized.map((m) => m.type),
        ['human', 'human', 'human', 'ai']
    )
    for (const msg of normalized.slice(0, 2)) assert(msg.content.includes('BEGIN HISTORICAL CONTEXT'))
    assert(normalized[0].content.includes('Historical summary'))
    assert.equal(normalized[2].content, 'Hello π')
    down = true
    for (const action of [() => read(ids[1]), () => save(ids[1]), () => clear(ids[1])]) {
        const before = calls.length
        await assert.rejects(action(), (e) => e.code === 'ZEP_UNAVAILABLE' && !e.message.includes(noService) && !e.message.includes(ids[1]))
        assert.equal(calls.length, before + 1)
    }
    down = false
    assert.deepEqual(
        (await read(ids[1])).map((m) => m.content),
        clipped.map((m) => m.content)
    )
    await clear(ids[1])
    await clear(ids[1])
    assert.deepEqual(await read(ids[1]), [])
    assert.equal((await read(ids[2])).length, 4)
    const before = calls.length
    for (const invalid of [' ', '/', '..', 'invalid?arg', '#', 'item%20']) await assert.rejects(read(invalid), { code: 'ZEP_SCOPE' })
    assert.equal(calls.length, before)
    initFails = true
    const fresh = await create()
    await assert.rejects(fresh.getChatMessages('base', true), { code: 'ZEP_UNAVAILABLE' })
    initFails = false
    assert.equal((await fresh.getChatMessages('base', true))[0].content, 'query-base')
    assert.equal(memory.sessionId, 'base')
    assert.equal(consoleMarker, 0)
    process.stdout.write(
        JSON.stringify({
            passed: true,
            concurrentScopes: ids.length,
            boundedMessages: 6,
            serviceFailures: 3,
            initRecovery: true,
            summaryAsHistory: true,
            missingClear: true,
            liveRequests: 0
        }) + '\n'
    )
}
const report = console.error
let consoleMarker = 0
console.error = () => {
    consoleMarker++
}
main().catch((e) => {
    report(
        e.name,
        e.code,
        e.stack?.split('\n').find((line) => line.includes('maintenance-zep.cjs'))
    )
    process.exitCode = 1
})
