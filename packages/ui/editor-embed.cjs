'use strict'
// The upstream React distribution inlines its own copies of several runtime packages.
// Use the reproducible wrapper in vendor/ and have the editor resolve each import exactly once.
const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const modulePath = path.resolve(__dirname, 'vendor/flowise-embed-react-3.1.6.mjs')
const sourceHash = 'a8f8b20f42141a4d909bda268d719b345e557cc79745fd2319dc2687094403f5'
const versions = {
    '@microsoft/fetch-event-source': '2.0.1',
    '@ts-stack/markdown': '1.5.0',
    'component-register': '0.8.3',
    'device-detector-js': '3.0.3',
    dompurify: '3.5.2',
    lodash: '4.18.1',
    'solid-element': '1.7.0',
    'solid-js': '1.9.11',
    tslib: '2.8.1',
    uuid: '11.1.1',
    zod: '4.6.7'
}
const sha = (buf) => createHash('sha256').update(buf).digest('hex')
function inspectInput() {
    assert.equal(sha(fs.readFileSync(modulePath)), sourceHash, 'Reproduce and review the editor wrapper before changing its digest')
    const { dependencies } = JSON.parse(fs.readFileSync(path.resolve(__dirname, 'package.json'), 'utf8'))
    for (const name of ['flowise-embed', 'flowise-embed-react']) assert.equal(dependencies[name], '3.1.6')
}
function inputs(bundle, resolveImports) {
    const found = new Map()
    const chunks = []
    const linked = resolveImports(modulePath).map((id) => id.replace(/^\0/, '').split('?')[0])
    const direct = new Set()
    const prefix = path.sep + 'node_modules' + path.sep
    for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue
        const assets = new Set()
        let wrapper = false
        for (const [id, m] of Object.entries(item.modules)) {
            if (!m.renderedLength || id[0] === '\0') continue
            const file = id.split('?')[0]
            if (file === modulePath) wrapper = true
            const offset = file.lastIndexOf(prefix)
            if (offset === -1) continue
            const pieces = file.slice(offset + prefix.length).split(path.sep)
            const name = pieces.slice(0, pieces[0].startsWith('@') ? 2 : 1).join('/')
            assert(!['flowise-embed', 'flowise-embed-react'].includes(name), 'Original precompiled editor code is present')
            if (!Object.hasOwn(versions, name)) continue
            const folder = path.join(file.slice(0, offset + prefix.length), name)
            if (!found.has(folder)) {
                const pkg = JSON.parse(fs.readFileSync(path.join(folder, 'package.json'), 'utf8'))
                assert.equal(pkg.name, name)
                found.set(folder, pkg)
            }
            const pkg = found.get(folder)
            // A package's re-export file can be tree-shaken while its implementation remains.
            if (linked.some((entry) => entry.startsWith(folder + path.sep))) {
                assert.equal(pkg.version, versions[name], 'Unreviewed widget import ' + name)
                direct.add(name)
            }
            // Existing editor packages also use 2.6.2. Direct widget imports above must resolve to 2.8.1.
            if (name === 'tslib' && pkg.version === '2.6.2') continue
            assert.equal(pkg.version, versions[name], 'Unreviewed editor dependency ' + name)
            assets.add(name)
        }
        if (wrapper || assets.size) {
            assert.match(item.fileName, /^assets\/[a-zA-Z0-9_.-]+\.js$/)
            chunks.push({ file: item.fileName, wrapper, packages: [...assets].sort() })
        }
    }
    assert.equal(chunks.filter((r) => r.wrapper).length, 1, 'Expected one resolved wrapper')
    assert.deepEqual(
        [...direct].sort(),
        Object.keys(versions)
            .filter((name) => name !== 'component-register')
            .sort(),
        'Widget imports changed'
    )
    assert(chunks.some((chunk) => chunk.packages.includes('component-register')))
    return chunks.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
}
function plugin() {
    inspectInput()
    return {
        name: 'verify-editor-embed',
        apply: 'build',
        enforce: 'post',
        writeBundle(output, bundle) {
            const chunks = inputs(bundle, (id) => this.getModuleInfo(id).importedIds).map((chunk) => ({
                ...chunk,
                sha256: sha(fs.readFileSync(path.resolve(output.dir, chunk.file)))
            }))
            // Keep build evidence outside the static UI root.
            const folder = path.resolve(__dirname, 'dist')
            fs.mkdirSync(folder, { recursive: true })
            fs.writeFileSync(path.join(folder, 'editor-embed.json'), JSON.stringify({ sourceHash, versions, chunks }) + '\n')
        }
    }
}
module.exports = { plugin, inputs, versions, sourceHash, modulePath, inspectInput }
