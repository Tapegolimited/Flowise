'use strict'
// Lockfile and image package managers cannot identify modules already compiled into a browser bundle.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const hash = (value) => crypto.createHash('sha256').update(value).digest('hex')
const generated = require('../packages/ui/editor-embed.cjs')
const files = [
    ['flowise-embed', 'web.js', 'f1c25c52072777957770da50281523dca08157380063def8f160612f3c68f3dd'],
    ['flowise-embed', 'web.umd.js', 'fe777a98157ea79fa3add13e725171dcda65e429eba314e11fb09260fc7b620f'],
    ['flowise-embed-react', 'index.js', '1338b81a3fef3690863b4916dd79fa8f1193b4d8419a07301724964de9874526']
]
const packageRoot = path.join(__dirname, '../packages/ui/node_modules')
const version = '3.1.6'
function verifyDistribution() {
    generated.inspectInput()
    const result = []
    for (const name of new Set(files.map(([name]) => name))) {
        const directory = path.join(packageRoot, name)
        const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'package.json'), 'utf8'))
        assert.equal(manifest.name, name)
        assert.equal(manifest.version, version)
        const entries = fs.readdirSync(path.join(directory, 'dist'), { recursive: true })
        const expected = files.filter(([n]) => n === name).map(([, asset]) => asset)
        assert.deepEqual(entries.filter((key) => /\.(?:[mc]?js|jsx)$/.test(key)).sort(), expected.sort(), 'Unreviewed JS distribution')
        const sources = entries.filter((key) => /\.[mc]?[jt]sx?$/.test(key)).map((key) => path.join('dist', key))
        if (fs.existsSync(path.join(directory, 'server.js'))) sources.push('server.js')
        for (const key of sources) {
            const code = fs.readFileSync(path.join(directory, key), 'utf8')
            assert.doesNotMatch(code, /['"\x60]zod(?:\/[^'"\x60]*)?['"\x60]/, 'Recheck the external validation dependency of ' + name)
        }
    }
    for (const [name, asset, expected] of files) {
        const buffer = fs.readFileSync(path.join(packageRoot, name, 'dist', asset))
        assert.equal(hash(buffer), expected, 'Re-review distribution ' + asset)
        assert(buffer.includes('ZodError') && buffer.includes('ZodArray'), 'Embedded validation changed')
        result.push({ name, version, asset, sha256: expected })
    }
    return result
}
function reviewEditor(source, compiled, proof) {
    const expected = files.map(([name, asset, sha256]) => ({ name, version, asset, sha256 }))
    assert.deepEqual(source, expected, 'Unreviewed editor source')
    assert(Array.isArray(compiled) && compiled.length > 0, 'Missing compiled client evidence')
    assert(
        compiled.some((item) => item.embed === true),
        'Missing compiled editor embed'
    )
    const paths = new Set()
    for (const item of compiled) {
        assert.match(item.path, /^packages\/ui\/build\/assets\/[A-Za-z0-9_.-]+\.js$/)
        assert(!paths.has(item.path), 'Duplicate browser artifact')
        assert.match(item.sha256, /^[a-f0-9]{64}$/)
        assert.equal(typeof item.embed, 'boolean')
        assert(Number.isSafeInteger(item.bytes) && item.bytes > 0)
        paths.add(item.path)
    }
    const id = 'GHSA-mrhx-c7xc-m3w5'
    if (proof != null) {
        assert.equal(proof.sourceHash, generated.sourceHash)
        assert.deepEqual(proof.versions, generated.versions)
        assert(Array.isArray(proof.chunks))
        assert.equal(proof.chunks.length, compiled.length)
        const entries = new Set()
        const packages = new Set()
        for (const chunk of proof.chunks) {
            assert.match(chunk.file, /^assets\/[A-Za-z0-9_.-]+\.js$/)
            assert(!entries.has(chunk.file), 'Duplicate browser module evidence')
            entries.add(chunk.file)
            const observed = compiled.find((item) => item.path === 'packages/ui/build/' + chunk.file)
            assert(observed, 'Unconfirmed editor file')
            assert.equal(observed.sha256, chunk.sha256, 'Served JS differs from the build graph')
            assert.equal(observed.embed, chunk.wrapper)
            assert(Array.isArray(chunk.packages))
            assert.equal(observed.validation, chunk.packages.includes('zod'))
            assert(!(observed.embed && observed.validation), 'Validation code was inlined in the wrapper')
            for (const name of chunk.packages) packages.add(name)
        }
        assert.deepEqual([...packages].sort(), Object.keys(generated.versions).sort())
        assert.equal(compiled.filter((item) => item.embed).length, 1)
        assert.equal(compiled.filter((item) => item.validation).length, 1)
        return {
            id,
            key: hash(JSON.stringify([id, 'shared-editor', expected, proof])),
            resolved: true,
            state: 'Original archives checked. Verified shared editor imports and compiled file hashes.',
            owner: 'Editor maintainer and security reviewer',
            source,
            compiled,
            proof
        }
    }
    return {
        id,
        key: hash(JSON.stringify([id, 'bundled-validation', expected])),
        severity: 'high',
        state: 'Shared imports unconfirmed. Require independent review before promotion.',
        owner: 'Editor maintainer and security reviewer',
        source,
        compiled
    }
}
module.exports = { verifyDistribution, reviewEditor, files }
