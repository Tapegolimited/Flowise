'use strict'
// node tests/maintenance-recovery-runner.cjs tt-local/flowise:before tt-local/flowise:after
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { image, launch, digest, result } = require('./maintenance-docker.cjs')

async function step(target, stage, snapshot) {
    const start = performance.now()
    const child = launch(target, stage)
    const archive = []
    const diagnostics = []
    let bytes = 0
    const timer = setTimeout(() => child.kill(), 195000)
    try {
        child.stdout.on('data', (chunk) => {
            bytes += chunk.length
            if (bytes > 64 * 1024 * 1024) child.kill()
            else archive.push(chunk)
        })
        child.stderr.on('data', (chunk) => diagnostics.push(chunk))
        const done = once(child, 'close')
        child.stdin.on('error', () => child.kill())
        child.stdin.end(snapshot)
        const [code] = await done
        const message = Buffer.concat(diagnostics).toString()
        assert.equal(code, 0, message.slice(-1300) || 'Recovery fixture did not finish')
        assert(bytes > 10240 && bytes <= 64 * 1024 * 1024)
        const output = Buffer.concat(archive)
        const report = JSON.parse(message)
        assert.equal(report.stage, stage)
        report.durationMs = Math.round(performance.now() - start)
        report.snapshotDigest = digest(output)
        result(report)
        return [report, output]
    } finally {
        clearTimeout(timer)
    }
}
async function main() {
    assert.equal(process.argv.length, 4)
    const [control, candidate] = process.argv.slice(2).map(image)
    result({ control, candidate, externalNetwork: false, synthetic: true })
    const [initial, original] = await step(control, 'seed')
    const [restored] = await step(control, 'restore', original)
    const [advanced, latest] = await step(candidate, 'advance', original)
    const [restarted, final] = await step(candidate, 'restart', latest)
    const [reverted] = await step(control, 'revert', final)
    for (const check of [restored, advanced, restarted, reverted]) {
        for (const key of ['nodes', 'credentials', 'migrationDigest', 'nodeDigest', 'credentialDigest']) {
            assert.notEqual(initial[key], undefined)
            assert.equal(check[key], initial[key], key + ' changed during ' + check.stage)
        }
        assert.equal(check.acknowledgedRows, check === restored ? 2 : 22)
    }
    result({
        lostAcknowledged: 0,
        duplicates: 0,
        rollbackAndValidationMs: reverted.durationMs,
        restoreAndValidationMs: restored.durationMs,
        engine: 'sqlite',
        jobCount: 0
    })
}
main().catch((err) => {
    console.error(err)
    process.exitCode = 1
})
