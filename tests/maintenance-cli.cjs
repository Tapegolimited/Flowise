'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const { tmpdir } = require('node:os')
const { createRequire } = require('node:module')
const path = require('node:path')
const s = createRequire(require.resolve('../packages/server/package.json'))
const isolated = (t) => {
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'cli-contract-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return dir
}
test('TypeORM discovers only migrations selected by the template', async (t) => {
    const root = isolated(t)
    const stage = path.join(root, 'fixture folder')
    fs.mkdirSync(stage)
    fs.writeFileSync(path.join(stage, 'first.cjs'), 'module.exports = {Alpha:class Alpha{}}')
    fs.writeFileSync(path.join(stage, 'next.mjs'), 'export class Beta {}')
    fs.writeFileSync(path.join(stage, 'types.d.ts'), 'export declare class NoOp {}')
    fs.writeFileSync(path.join(root, 'unrelated.cjs'), 'module.exports=class Ignored{}')
    const loader = s('typeorm/util/DirectoryExportedClassesLoader')
    const logger = { log() {} }
    const loaded = await loader.importClassesFromDirectories(logger, [stage + '/*.{mjs,cjs,ts}'])
    assert.deepEqual(loaded.map((k) => k.name).sort(), ['Alpha', 'Beta'])
    assert.deepEqual(await loader.importClassesFromDirectories(logger, [stage + '/absent-*.js']), [])
})
test('Production command reports its version, enumerates required flags and exits cleanly on usage errors', (t) => {
    const home = isolated(t)
    const cli = (...args) =>
        spawnSync(process.execPath, [path.resolve(__dirname, '../packages/server/bin/run'), ...args], {
            cwd: home,
            encoding: 'utf8',
            timeout: 40000,
            env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, LOG_PATH: home, DISABLE_FLOWISE_TELEMETRY: 'true', NO_COLOR: '1' }
        })
    const version = cli('--version')
    assert.equal(version.status, 0, version.stderr)
    assert.match(version.stdout, /flowise\/3\.1\.4/)
    for (const command of ['start', 'worker']) {
        const r = cli(command, '--help')
        assert.equal(r.status, 0, r.stderr)
        const help = r.stdout + r.stderr
        assert.match(help, /--DATABASE_TYPE/)
        assert.match(help, /--WORKER_CONCURRENCY/)
        assert.match(help, /--QUEUE_NAME/)
    }
    const unknown = cli('unknown-fixture-command')
    assert.equal(unknown.signal, null)
    assert.notEqual(unknown.status, 0)
    assert.match(unknown.stderr, /unknown-fixture-command/)
})
