'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const root = path.resolve(__dirname, '..')
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
const version = (pkg) => JSON.parse(read(pkg + '/package.json')).version
const runtime = (p) => 'packages/server/node_modules/' + p
const ui = (p) => 'packages/ui/node_modules/' + p

test('editor pins the distribution pair and verifies the shared wrapper without a separate demo server or story runner', () => {
    const lock = read('pnpm-lock.yaml')
    assert.doesNotMatch(lock, /^ {2}['"]?(?:@ladle\/react@|vite@4\.|multer@1\.|zod@3\.)/m)
    for (const { name, asset: file } of require('../security/editor.cjs').verifyDistribution()) {
        assert.equal(version(ui(name)), '3.1.6')
        const dist = read(ui(name) + '/dist/' + file)
        assert.doesNotMatch(dist, /(?:@ladle\/react|vite\/client|multer|\.\/server\.js)/)
        assert.ok(dist.length > 500000)
    }
    assert.equal(JSON.parse(read('packages/ui/package.json')).dependencies['flowise-embed-react'], '3.1.6')
})
test('cloud storage adapters consume the Multer engine interface only at type checking time', () => {
    for (const [name, v] of [['multer-cloud-storage', '4.0.0']]) {
        const dir = runtime(name)
        assert.equal(version(dir), v)
        const js = fs.readdirSync(path.join(root, dir, 'lib'), { recursive: true }).filter((k) => k.endsWith('.js'))
        assert.ok(js.length > 0)
        for (const file of js) {
            assert.doesNotMatch(read(dir + '/lib/' + file), /['"]multer['"]/)
        }
    }
    assert.equal(version(runtime('multer')), '2.5.0')
    assert.doesNotMatch(read('pnpm-lock.yaml'), /^ {2}['"]?(?:multer-azure-blob-storage|azure-storage|request)@/m)
})

test('the Vite editor does not install the unused second development server', () => {
    assert.doesNotMatch(read('pnpm-lock.yaml'), /^ {2}['"]?(?:react-scripts|webpack-dev-server|sockjs|websocket-driver)@/m)
})
test('all published editor build entries survive the new client compiler', () => {
    for (const pkg of ['agentflow', 'observe']) {
        for (const entry of ['index.d.ts', 'index.js', 'index.umd.js']) {
            assert.ok(read('packages/' + pkg + '/dist/' + entry).length > 0)
        }
    }
    assert.ok(read('packages/agentflow/dist/flowise.css').length > 0)
    assert.match(read('packages/ui/build/index.html'), /assets\/.+\.js/)
})

test('build copies each published node asset, PDF worker and mail template byte-for-byte', () => {
    for (const [base, pattern, destination] of [
        ['components', 'nodes/**/*.{jpg,png,svg}', (x) => x],
        ['components', 'src/pdfWorker.mjs', (x) => x],
        ['components', 'notices/langchain-community.txt', (x) => x],
        ['server', 'src/enterprise/emails/*.hbs', (x) => x.slice(4)]
    ]) {
        const folder = path.join(root, 'packages', base)
        const names = fs.globSync(pattern, { cwd: folder })
        assert(names.length > 0)
        for (const source of names) {
            const result = fs.readFileSync(path.join(folder, 'dist', destination(source)))
            assert.ok(result.equals(fs.readFileSync(path.join(folder, source))), source)
        }
    }
})
