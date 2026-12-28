'use strict'
// node tests/maintenance-latency-runner.cjs <control tag | verify> <candidate tag> <order>
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const { createInterface } = require('node:readline')
const { image, launch, digest, trialHashes, result } = require('./maintenance-docker.cjs')

function rotate(items, start) {
    const i = start % items.length
    return items.slice(i).concat(items.slice(0, i))
}
async function deadline(promise, ms) {
    let timer
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Fixture timeout')), ms)
            })
        ])
    } finally {
        clearTimeout(timer)
    }
}
async function metric(lines) {
    for (;;) {
        const { value, done } = await lines.next()
        assert(!done, 'No synthetic measurement received')
        if (value.startsWith('METRIC ')) return JSON.parse(value.slice(7))
    }
}

async function boot(target, id, round) {
    const start = performance.now()
    const child = launch(id, target)
    const closed = once(child, 'close')
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    child.stdin.on('error', () => child.kill())
    const receive = () => deadline(metric(lines), 100000)
    async function close() {
        if (child.stdin.writable) child.stdin.end('end\n')
        try {
            const [code] = await deadline(closed, 30000)
            assert.equal(code, 0, 'Fixture terminated with error')
        } catch (error) {
            child.kill()
            throw error
        }
    }
    try {
        const info = await receive()
        assert.equal(info.guarded, ['signed', 'ordinary', 'trial'].includes(target))
        assert.equal(info.idle.cpuMax, '200000 100000')
        assert.equal(Number(info.idle.memoryMax), 3600 * 1024 ** 2)
        result({ target, phase: 'boot', round, wallMs: Math.round(performance.now() - start), ...info })
        return {
            close,
            async run(phase, route, width, batch) {
                const request = { route, width, batch }
                child.stdin.write(JSON.stringify(request) + '\n')
                const data = await receive()
                for (const [key, value] of Object.entries(request)) assert.equal(data[key], value)
                result({ target, phase, ...data })
            }
        }
    } catch (err) {
        await close()
        throw err
    }
}
async function main() {
    assert.equal(process.argv.length, 5)
    const [before, after, position] = process.argv.slice(2)
    const verify = before === 'verify'
    assert((verify ? ['0', '1'] : ['0', '1', '2']).includes(position))
    const order = Number(position)
    const base = image(after)
    const images = verify ? { ordinary: base, trial: base } : { control: image(before), updated: base, signed: base }
    const targets = Object.keys(images)
    const utc = () => new Date().toISOString()
    const files = ['docker', 'latency-runner', 'service', 'provider', 'latency', 'loopback'].map((name) => 'maintenance-' + name + '.cjs')
    const hashes = Object.fromEntries(files.map((file) => [file, digest(readFileSync(join(__dirname, file)))]))
    const plan = verify
        ? { image: base, trial: trialHashes(), targets, warm: 480, prime: 4 }
        : { images, expectedCold: 30, expectedWarm: 360, warmups: 6 }
    result({ phase: 'plan', utc: utc(), order, hashes, external: false, ...plan })
    const services = new Map()
    try {
        const rounds = verify ? 1 : 10
        for (let i = 0; i < rounds; i++) {
            for (const name of rotate(targets, order + i)) {
                const service = await boot(name, images[name], i)
                if (i === rounds - 1) services.set(name, service)
                try {
                    if (!verify) await service.run('cold', i % 2, 1, i)
                } finally {
                    if (!services.has(name)) await service.close()
                }
            }
        }
        for (const route of [0, 1]) {
            for (const name of rotate(targets, order + route)) await services.get(name).run('prime', route, 1, 0)
        }
        for (const width of order % 2 ? [3, 1] : [1, 3]) {
            for (let batch = 0; batch < (verify ? 60 : 30) / width; batch++) {
                for (const route of rotate([0, 1], order + batch)) {
                    for (const name of rotate(targets, order + batch + route)) await services.get(name).run('warm', route, width, batch)
                }
            }
        }
    } finally {
        await Promise.all(Array.from(services.values(), (service) => service.close()))
    }
    result({ phase: 'end', utc: utc() })
}
main().catch((err) => {
    console.error(err)
    process.exitCode = 1
})
