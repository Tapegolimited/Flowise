'use strict'
// Only the built-in review fixtures may run. No live tool loader or credentials.
const { createHash } = require('node:crypto')
const { createRequire } = require('node:module')
const fs = require('node:fs')
const { performance } = require('node:perf_hooks')
const { spawn } = require('node:child_process')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { setTimeout: pause } = require('node:timers/promises')
const component = createRequire(require.resolve('../../packages/components/package.json'))
const bytes = 256 * 1024
const cap = { local: 5000, network: 15000 }
const address = 'https://permitted.invalid/unit'
const code = Object.freeze({
    local: 'return {answer:$input.value+1}',
    fetch: "const get=require('node-fetch');return await (await get('https://permitted.invalid/unit')).json()",
    slowFetch: "const get=require('node-fetch');return await (await get('https://permitted.invalid/unit')).json()",
    axios: "const api=require('axios');return (await api.get('https://permitted.invalid/unit')).data",
    unknown: "return require('unlisted-fixture-library')",
    rejected: "return await require('node-fetch')('https://unapproved.invalid/unit')",
    wrongResult: "return {answer:5,extra:'unexpected'}",
    oversized: "return {answer:'a'.repeat(262145)}",
    cancelled: 'await new Promise(resolve=>setTimeout(resolve,950));return {answer:42}',
    waiting: 'await new Promise(resolve=>setTimeout(resolve,6000));return {answer:42}',
    ambient: 'return {answer:Object.keys(process.env).length}'
})
function manifest(name) {
    if (!Object.hasOwn(code, name)) return
    const modules = { slowFetch: ['node-fetch'], fetch: ['node-fetch'], rejected: ['node-fetch'], axios: ['axios'] }[name] || []
    const type = modules.length ? 'network' : 'local'
    const data = {
        name,
        type,
        modules,
        address: modules.length ? address : '',
        operation: 'read',
        input: 'small-integer-v1',
        output: 'integer-v1',
        owner: 'synthetic-owner',
        actor: 'fixture-reader',
        scope: 'isolated-unit'
    }
    return {
        ...data,
        revision: createHash('sha256')
            .update(JSON.stringify([data, code[name]]))
            .digest('hex')
    }
}
const exact = (value, fields) =>
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === fields.length &&
    fields.every((k) => Object.hasOwn(value, k))
function authorize(task) {
    if (!exact(task, ['name', 'revision', 'actor', 'scope', 'operation', 'args'])) return false
    const policy = manifest(task.name)
    if (!policy || !['name', 'revision', 'actor', 'scope', 'operation'].every((k) => typeof task[k] === 'string' && task[k] === policy[k]))
        return false
    if (!exact(task.args, ['value']) || !Number.isSafeInteger(task.args.value) || Math.abs(task.args.value) > 1000) return false
    return policy
}
const signal = (value) => process.stdout.write(JSON.stringify(value) + '\n')
function checkWorkerEnvironment(env, platform, arch) {
    // Some emulated Linux x64 runners add this disabled libuv flag even to a clean child.
    // Remove only that exact setting before loading the VM. Fail on every other extra key.
    if (platform === 'linux' && arch === 'x64' && env.UV_USE_IO_URING === '0') delete env.UV_USE_IO_URING
    assert.deepEqual(Object.keys(env).sort(), ['HOME', 'TT_ISOLATED_WORKER'])
    assert.equal(env.HOME, '/tmp')
    assert.equal(env.TT_ISOLATED_WORKER, '1')
}
async function worker() {
    checkWorkerEnvironment(process.env, process.platform, process.arch)
    const { NodeVM } = component('vm2')
    const task = JSON.parse(fs.readFileSync(0, 'utf8'))
    const policy = authorize(task)
    if (!policy) return signal({ status: 'denied' })
    const mock = {}
    let hits = 0
    const read = async (url, method) => {
        // No real egress destination is authorised. Exercise the approved interface through a fixed sink.
        if (method !== 'GET' || policy.address !== address || url !== address || hits) throw Error('Destination not granted')
        hits++
        if (policy.name === 'slowFetch') await pause(16000)
        return { answer: 42 }
    }
    if (policy.modules.includes('node-fetch'))
        mock['node-fetch'] = async (url, options = {}) => {
            const value = await read(url, options.method || 'GET')
            return { ok: true, status: 200, json: async () => value }
        }
    if (policy.modules.includes('axios')) mock.axios = { get: async (url) => ({ status: 200, data: await read(url, 'GET') }) }
    const vm = new NodeVM({
        console: 'off',
        sandbox: { $input: { value: task.args.value } },
        require: { external: false, builtin: [], mock },
        eval: false,
        wasm: false,
        fixAsync: true,
        timeout: cap[policy.type]
    })
    try {
        const result = await vm.run('module.exports = (async function(){' + code[policy.name] + '})()', __filename)
        const out = JSON.stringify(result)
        if (!out || Buffer.byteLength(out) > bytes) return signal({ status: 'too_large' })
        const safe = JSON.parse(out)
        if (!exact(safe, ['answer']) || !Number.isSafeInteger(safe.answer)) return signal({ status: 'invalid_schema' })
        signal({ status: 'ok', answer: safe.answer, hits })
    } catch {
        signal({ status: 'denied', hits })
    }
}
async function supervise(task, cancelMs) {
    const policy = authorize(task)
    if (!policy) return { status: 'denied', launched: false }
    const start = performance.now()
    const child = spawn(process.execPath, ['--max-old-space-size=96', __filename, 'fixture'], {
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { HOME: '/tmp', TT_ISOLATED_WORKER: '1' }
    })
    const closed = once(child, 'close')
    let buffer = Buffer.alloc(0),
        status
    function stop(reason) {
        if (!status) {
            status = reason
            child.kill('SIGKILL')
        }
    }
    const deadline = setTimeout(() => stop('timeout'), cap[policy.type])
    const cancel = cancelMs === undefined ? null : setTimeout(() => stop('cancelled'), cancelMs)
    child.stdout.on('data', (chunk) => {
        if (status) return
        if (chunk.length + buffer.length > bytes) return stop('too_large')
        buffer = Buffer.concat([buffer, chunk])
    })
    child.stdin.end(JSON.stringify(task))
    const [code] = await closed
    clearTimeout(deadline)
    if (cancel) clearTimeout(cancel)
    if (status) return { status, launched: true, duration: performance.now() - start }
    if (code !== 0) return { status: 'unavailable', launched: true }
    const parsed = JSON.parse(buffer.toString())
    if (parsed.status === 'ok')
        assert(exact(parsed, ['status', 'answer', 'hits']) && Number.isSafeInteger(parsed.answer) && [0, 1].includes(parsed.hits))
    return parsed
}
async function review() {
    assert.equal(process.env.TT_ISOLATED_REVIEW, '1')
    const expected = { HOME: '/tmp', TT_ISOLATED_WORKER: '1' }
    const runner = { ...expected, UV_USE_IO_URING: '0' }
    const clean = { ...runner }
    checkWorkerEnvironment(clean, 'linux', 'x64')
    assert.deepEqual(clean, expected)
    assert.throws(() => checkWorkerEnvironment({ ...runner }, 'linux', 'arm64'), assert.AssertionError)
    assert.throws(() => checkWorkerEnvironment({ ...runner }, 'darwin', 'x64'), assert.AssertionError)
    for (const change of [{ UV_USE_IO_URING: '1' }, { OTHER: '0' }, { HOME: '/other' }, { TT_ISOLATED_WORKER: '0' }]) {
        assert.throws(() => checkWorkerEnvironment({ ...runner, ...change }, 'linux', 'x64'), assert.AssertionError)
    }
    assert.notEqual(process.getuid(), 0)
    const interfaces = require('node:os').networkInterfaces()
    assert.deepEqual(Object.keys(interfaces), ['lo'])
    assert(interfaces.lo.every((address) => address.internal))
    assert.equal(fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').length, 1)
    const current = (name) => fs.readFileSync('/sys/fs/cgroup/' + name, 'utf8').trim()
    assert.equal(Number(current('memory.max')), 256 * 1024 ** 2)
    assert.equal(Number(current('memory.swap.max')), 0)
    assert(Number(current('pids.max')) <= 48)
    assert.equal(current('cpu.max'), '50000 100000')
    assert(!fs.existsSync('/var/run/docker.sock'))
    const request = (name) => ({
        name,
        revision: manifest(name).revision,
        actor: 'fixture-reader',
        scope: 'isolated-unit',
        operation: 'read',
        args: { value: 41 }
    })
    const cases = []
    const run = async (name, want, changes = {}, cancel) => {
        const res = await supervise({ ...request(name), ...changes }, cancel)
        assert.equal(res.status, want, name + ' expected ' + want + ', received ' + res.status)
        cases.push([name, res.status, Math.round(res.duration || 0)])
        return res
    }
    for (const field of ['operation', 'actor', 'scope', 'revision', 'source', 'name'])
        assert.equal((await run('local', 'denied', { [field]: 'other' })).launched, false)
    for (const args of [{ value: 2, extra: 1 }, { value: 1001 }, { value: 'unreviewed' }])
        assert.equal((await run('local', 'denied', { args })).launched, false)
    assert.equal((await run('local', 'ok')).answer, 42)
    for (const name of ['fetch', 'axios']) {
        const res = await run(name, 'ok')
        assert.equal(res.answer, 42)
        assert.equal(res.hits, 1)
    }
    assert.equal((await run('ambient', 'ok')).answer, 0)
    assert.equal((await run('rejected', 'denied')).hits, 0)
    await run('unknown', 'denied')
    await run('wrongResult', 'invalid_schema')
    await run('oversized', 'too_large')
    const stopped = await run('cancelled', 'cancelled', {}, 250)
    assert(stopped.duration < 850 && !Object.hasOwn(stopped, 'answer'))
    await pause(1050)
    const expired = await run('waiting', 'timeout')
    assert(expired.duration >= 4900 && expired.duration < 5700 && !Object.hasOwn(expired, 'answer'))
    const limited = await run('slowFetch', 'timeout')
    assert(limited.duration >= 14900 && limited.duration < 15700 && !Object.hasOwn(limited, 'answer'))
    assert.equal((await run('local', 'ok')).answer, 42)
    signal({
        cases,
        checks: cases.length,
        cap,
        bytes,
        processes: current('pids.max'),
        memoryMax: Number(current('memory.max')),
        highWater: Number(current('memory.peak')),
        realDestinations: 0,
        productionGrants: 0,
        hostMount: 'test files only',
        outbound: false
    })
}
if (process.argv[2] === 'fixture')
    worker().catch(() => {
        process.exitCode = 1
    })
else
    review().catch((e) => {
        process.stderr.write((e.code || e.name) + ' ' + e.message.slice(0, 120) + '\n')
        process.exitCode = 1
    })
