'use strict'
// Launch only prebuilt local fixtures. Never pull, evaluate a command line or mount writable host paths.
const assert = require('node:assert/strict')
const { spawn, execFileSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const { join } = require('node:path')
const { readFileSync, lstatSync } = require('node:fs')
const digest = (value) => createHash('sha256').update(value).digest('hex')
const result = (value) => process.stdout.write(JSON.stringify(value) + '\n')
const trial = ['apiKey.js', 'validateKey.js']
const compiled = (name) => join(__dirname, '../packages/server/dist/utils', name)
const trialHashes = () => Object.fromEntries(trial.map((name) => [name, digest(readFileSync(compiled(name)))]))
const isDigest = (id) => /^sha256:[0-9a-f]{64}$/.test(id)

function image(name) {
    assert(/^tt-local\/flowise:[a-z0-9][a-z0-9._-]{0,127}$/.test(name), 'Expected a local Flowise fixture tag')
    const id = execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', name], { encoding: 'utf8', timeout: 15000 }).trim()
    assert(isDigest(id), 'Missing local fixture image')
    return id
}
function mount(source, target) {
    assert(!source.includes(',') && !lstatSync(source).isSymbolicLink())
    return ['--mount', 'type=bind,src=' + source + ',dst=' + target + ',readonly']
}
function launch(id, mode) {
    assert(isDigest(id))
    const recovery = ['seed', 'restore', 'advance', 'restart', 'revert'].includes(mode)
    assert(recovery || ['control', 'updated', 'signed', 'ordinary', 'trial'].includes(mode))
    const args = [
        'run',
        '--rm',
        '-i',
        '--pull=never',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--tmpfs',
        '/tmp:rw,nosuid,nodev,mode=1777,size=' + (recovery ? '800m' : '900m'),
        '--pids-limit=' + (recovery ? 260 : 300),
        '--memory=' + (recovery ? '3500m' : '3600m'),
        ...mount(__dirname, '/usr/src/flowise/tests')
    ]
    const home = recovery ? '/tmp/fixture' : '/tmp'
    const db = recovery ? home + '/.flowise' : '/tmp/service/db'
    const env = {
        HOME: home,
        HOST: '127.0.0.1',
        DATABASE_TYPE: 'sqlite',
        STORAGE_TYPE: 'local',
        DATABASE_PATH: db,
        SECRETKEY_PATH: db,
        DISABLE_FLOWISE_TELEMETRY: 'true',
        LOG_PATH: recovery ? '/tmp/log' : '/tmp/service/logs',
        BLOB_STORAGE_PATH: recovery ? db + '/storage' : '/tmp/service/files'
    }
    if (recovery) {
        Object.assign(env, { TT_LOCAL_RECOVERY: '1', PORT: '3000' })
    } else {
        args.push('--cpus=2')
        const probe = mode === 'ordinary' || mode === 'trial'
        Object.assign(env, {
            TT_SERVICE_FIXTURE: '1',
            TT_WAIT_MS: '150',
            TT_GUARDED: probe || mode === 'signed' ? '1' : '0',
            TT_EXPECT_RANK_FETCH: mode === 'control' ? '1' : '0'
        })
        if (probe) env.TT_LOOP_PROBE = '1'
        if (mode === 'trial') {
            for (const name of trial) {
                const local = compiled(name)
                assert(lstatSync(local).isFile())
                args.push(...mount(local, '/usr/src/flowise/packages/server/dist/utils/' + name))
            }
        }
    }
    for (const [key, value] of Object.entries(env)) args.push('-e', key + '=' + value)
    args.push(id)
    if (recovery) args.push('sh', 'tests/maintenance-snapshot.sh', mode)
    else args.push('node', 'tests/maintenance-latency.cjs')
    return spawn('docker', args, { shell: false, stdio: ['pipe', 'pipe', recovery ? 'pipe' : 'inherit'] })
}
module.exports = { image, launch, digest, trialHashes, result }
