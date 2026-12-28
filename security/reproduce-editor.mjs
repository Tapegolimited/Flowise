// Read the upstream Rollup configuration and check actual build identities. No publication or package scripts.
import { createRequire } from 'node:module'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { join, resolve, dirname, relative } from 'node:path'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
const work = resolve(process.argv[3])
const validator = createRequire(import.meta.url)('../packages/ui/editor-embed.cjs')
assert(process.env.NODE_ENV === 'production')
assert.notEqual(work, process.cwd())
mkdirSync(work, { recursive: true, mode: 0o700 })
const pkg = process.cwd()
const variant = process.argv[2]
const read = (path) => readFileSync(resolve(pkg, path))
const load = createRequire(resolve(pkg, 'package.json'))
const meta = load('./package.json')
const react = meta.name === 'flowise-embed-react'
const git = (...args) => execFileSync('git', ['--no-lazy-fetch', ...args], { cwd: pkg, encoding: 'utf8' }).trim()
const digest = (b) => createHash('sha256').update(b).digest('hex')
const hashes = {
    'index.js': '1338b81a3fef3690863b4916dd79fa8f1193b4d8419a07301724964de9874526',
    'web.js': 'f1c25c52072777957770da50281523dca08157380063def8f160612f3c68f3dd',
    'web.umd.js': 'fe777a98157ea79fa3add13e725171dcda65e429eba314e11fb09260fc7b620f'
}
const sharedInputs = [
    'tslib',
    'solid-js',
    'solid-js/web',
    'solid-js/store',
    'solid-js/jsx-runtime',
    'solid-element',
    'device-detector-js',
    '@ts-stack/markdown',
    '@microsoft/fetch-event-source',
    'lodash',
    'dompurify',
    'uuid',
    'zod/v3'
]
assert(['control', 'shared'].includes(variant))
const original = variant === 'control'
const head = git('rev-parse', 'HEAD')
assert.equal(head, react ? '349c39bce2c1608ed12847084864b59875c8bbc1' : '38f0e0bec679be74ddb026cf6b2e8152ccef5e48')
assert.equal(meta.version, '3.1.6')
assert.equal(git('diff', '--name-only', 'HEAD', '--', 'src', 'rollup.config.js', 'yarn.lock'), '')
if (react) {
    assert.equal(meta.devDependencies['flowise-embed'], '3.1.6')
    assert.equal(digest(read('node_modules/flowise-embed/dist/web.js')), hashes['web.js'])
}
const rollup = load('rollup')
if (react && !original) {
    assert.equal(
        digest(readFileSync(join(work, 'editor-build-shared/web.js'))),
        'a80ac4cf6d9117e2d7a8f0c6025621ae998be5e59718fa5cdc09a2d0e9fc4f4e'
    )
}
const { default: configs } = await import(pathToFileURL(join(pkg, 'rollup.config.js')))
const report = {
    head,
    version: meta.version,
    label: meta.name,
    node: process.version,
    rollup: rollup.VERSION,
    variant,
    lock: digest(read('yarn.lock')),
    config: digest(read('rollup.config.js')),
    outputs: []
}
const out = join(work, 'editor-build-' + variant)
mkdirSync(out, { mode: 0o700, recursive: true })
for (const config of configs) {
    const { output, ...options } = config
    const asset = output.file.split('/').pop()
    assert(Object.hasOwn(hashes, asset))
    if (!original) {
        if (asset === 'web.umd.js') continue
        const shared = 'zod/v3'
        options.plugins = [
            {
                name: 'flowise-editor-validation',
                resolveId(id, importer) {
                    if (!react && id === 'zod' && importer?.endsWith('/components/bubbles/LeadCaptureBubble.tsx'))
                        return { id: shared, external: true }
                    if (react && id === 'flowise-embed/dist/web.js') return join(out, 'web.js')
                    if (variant === 'shared' && sharedInputs.includes(id)) return { id, external: true }
                    if (react && id === shared) return { id, external: true }
                    return null
                }
            },
            ...options.plugins
        ]
    }
    const warnings = {}
    const bundle = await rollup.rollup({
        ...options,
        onwarn: (w) => {
            warnings[w.code] = (warnings[w.code] || 0) + 1
        }
    })
    try {
        const built = await bundle.generate(output)
        const chunks = built.output.filter((v) => v.type === 'chunk')
        assert.equal(chunks.length, 1)
        const item = chunks[0]
        const data = Buffer.from(item.code)
        const modules = Object.entries(item.modules)
            .filter(([k, v]) => !!v.renderedLength)
            .filter(([k]) => /\/zod\/|LeadCaptureBubble[.]tsx|\/web[.]js|\/(FullPageChat|BubbleChat)[.]tsx$/.test(k))
            .map(([k, v]) => ({
                source: k.startsWith(out) ? 'built/web.js' : relative(pkg, k),
                rendered: v.renderedLength,
                sha256: digest(readFileSync(k))
            }))
        const packages = new Map()
        for (const [file, edge] of Object.entries(item.modules)) {
            if (!edge.renderedLength || !file.includes('/node_modules/') || file.startsWith('\x00')) continue
            let folder = dirname(file)
            while (folder.includes('/node_modules/')) {
                let manifest
                try {
                    manifest = JSON.parse(readFileSync(join(folder, 'package.json')))
                } catch {}
                if (manifest?.name && manifest.version) {
                    const label = manifest.name + '@' + manifest.version
                    packages.set(label, (packages.get(label) ?? 0) + edge.renderedLength)
                    break
                }
                folder = dirname(folder)
            }
        }
        const result = {
            asset,
            hash: digest(data),
            bytes: data.length,
            matched: digest(data) === hashes[asset],
            modules,
            packages: Object.fromEntries([...packages].sort()),
            imports: item.imports,
            warnings
        }
        if (original) assert(result.matched, 'Unexpected output digest for ' + asset)
        else {
            assert(item.imports.includes('zod/v3'), 'Missing shared import')
            assert(!data.includes('ZodArray') && !data.includes('ZodError'), 'Embedded code remained')
            assert(!modules.some((m) => m.source.includes('/zod/')))
            if (variant === 'shared') assert.equal(packages.size, 0, JSON.stringify([...packages]))
        }
        if (!original && react)
            assert.equal(
                digest(data),
                validator.sourceHash,
                'The new artifact differs. Review both upstream inputs before changing the pin.'
            )
        writeFileSync(join(out, asset), data, { mode: 0o600 })
        report.outputs.push(result)
    } finally {
        await bundle.close()
    }
}
assert.equal(report.outputs.length, react || !original ? 1 : 2)
if (!react) report.validationPackage = load('zod/package.json').version
const name = 'editor-' + (react ? 'react' : 'web') + '-' + variant + '-node' + process.versions.node.split('.')[0]
writeFileSync(join(work, name + '.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
console.log(JSON.stringify({ name, outputs: report.outputs.map((x) => [x.hash, x.bytes, x.matched, x.imports]) }))
// The legacy TS plugin can keep filesystem watchers open after bundle.close().
// Report and close only idle watcher handles belonging to this short-lived verifier.
if (react) {
    await new Promise((done) => setImmediate(done))
    const active = process._getActiveHandles().filter((h) => h !== process.stdout && h !== process.stderr && h !== process.stdin)
    console.log(
        'After close',
        JSON.stringify(
            active.reduce((a, h) => {
                let k = h.constructor.name
                a[k] = (a[k] ?? 0) + 1
                return a
            }, {})
        ),
        [...new Set(process.getActiveResourcesInfo())]
    )
    for (const h of active) if (h.constructor.name === 'FSWatcher' || h.constructor.name === 'StatWatcher') h.unref()
}
