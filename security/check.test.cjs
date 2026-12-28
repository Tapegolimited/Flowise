'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { source, image, inventory, compare, occurrence } = require('./check.cjs')
const time = Date.UTC(2026, 11, 1)
const iso = (delta) => new Date(time + delta).toISOString()
const example = {
    id: 'GHSA-test-grup-only',
    aliases: ['CVE-test'],
    name: 'fixture',
    version: '1.0.0',
    layer: 'production',
    workspace: 'packages/server',
    location: 'packages__server>fixture',
    severity: 'high'
}
const item = occurrence(example)
const original = inventory([item])
const approval = {
    owner: 'fixture reviewer',
    control: 'inert stub',
    approval: 'QA-1',
    retest: 'QA-2',
    issue: 'QA-3',
    scope: item.key,
    key: item.key,
    count: 1,
    severity: 'high',
    expires: '2026-12-02T00:00:00Z'
}
test('path, workspace, layer and version do not collapse into one advisory', () => {
    assert.equal(compare([item], original, [], time).failures.length, 0)
    for (const [field, value] of Object.entries({
        id: 'GHSA-other',
        name: 'other',
        version: '1.0.1',
        layer: 'full',
        workspace: 'packages/ui',
        location: 'packages__server>indirect>fixture'
    })) {
        const changed = occurrence({ ...example, [field]: value })
        assert.notEqual(changed.key, item.key)
        const result = compare([changed], original, [], time)
        assert.deepEqual(result.failures, [changed.key])
        assert.deepEqual(result.absent, [item.key])
    }
    assert.equal(compare([item, item], original, [], time).failures.length, 1)
    assert.equal(compare([item], inventory([{ ...item, severity: 'moderate' }]), [], time).failures.length, 1)
})
test('no critical or unrated issue can silently pass, even if present in a prior snapshot', () => {
    for (const severity of ['critical', 'unknown']) {
        const finding = { ...item, severity }
        assert.equal(compare([finding], inventory([finding]), [], time).failures.length, 1)
        assert.throws(() => compare([finding], {}, [{ ...approval, severity }], time))
    }
})
test('exceptions require evidence, exact scope, unchanged severity, valid dates and matching counts', () => {
    assert.deepEqual(compare([item], {}, [approval], time).failures, [])
    for (const change of [
        { issue: '' },
        { approval: 'pending' },
        { control: '' },
        { owner: 'unknown' },
        { expires: 'bad' },
        { expires: '2027-02-30T00:00:00Z' },
        { expires: iso(-1) },
        { scope: '*' },
        { count: 2 },
        { severity: 'moderate' }
    ])
        assert.throws(() => compare([item], {}, [{ ...approval, ...change }], time))
    assert.throws(() => compare([], {}, [approval], time))
    assert.throws(() => compare([item], {}, [approval, approval], time))
})
test('missing paths, muted rows and total drift fail registry comparison', () => {
    const a = {
        github_advisory_id: example.id,
        module_name: example.name,
        cves: example.aliases,
        severity: 'high',
        findings: [{ version: example.version, paths: [example.location] }]
    }
    const audit = {
        advisories: { 1: a },
        metadata: { totalDependencies: 2000, vulnerabilities: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } },
        muted: []
    }
    assert.deepEqual(source(audit, 'production'), [item])
    for (const change of [{ muted: ['x'] }, { error: 'unavailable' }, { metadata: {} }, { advisories: {} }])
        assert.throws(() => source({ ...audit, ...change }, 'production'))
    a.findings[0].paths = []
    assert.throws(() => source(audit, 'production'))
})
test('scanner rejects stale metadata, a mismatched SBOM and partial hardlink inventories', () => {
    const id = 'sha256:' + 'a'.repeat(64)
    const names = ['flowise', 'flowise-components', 'express', 'multer', 'vm2', 'sqlite3', 'faiss-node', '@langchain/core', 'pdfjs-dist']
    const installed = {
        id,
        node: names.map((name, i) => ({
            name,
            version: '1',
            path: 'usr/src/flowise/path-' + i + '/package.json',
            sha256: '0'.repeat(63) + i
        })),
        os: [{ name: 'alpine-base', version: '1' }]
    }
    const packages = (items, index = false) =>
        items.map(({ name, version, path }, i) => ({
            Name: name,
            Version: version,
            Identifier: { PURL: 'pkg:fixture/' + name + '@' + version },
            FilePath: index ? 'node_modules/entry-' + i + '/package.json' : path
        }))
    const pkgs = packages(installed.node)
    const system = packages(installed.os)
    const manifest = packages(installed.node, true)
    const bill = (list) => ({
        bomFormat: 'CycloneDX',
        metadata: { component: { properties: [{ name: 'aquasecurity:trivy:ImageID', value: id }] } },
        components: list.map((p) => ({
            name: p.Name,
            version: p.Version,
            purl: p.Identifier.PURL,
            properties: p.FilePath ? [{ name: 'aquasecurity:trivy:FilePath', value: p.FilePath }] : []
        }))
    })
    const sbom = bill([...pkgs, ...system])
    const paths = { Trivy: { Version: '0.77.0' }, CreatedAt: iso(0), Results: [{ Type: 'node-pkg', Packages: manifest }] }
    const scan = {
        Metadata: { ImageID: id, OS: { Family: 'alpine' }, ImageConfig: { architecture: 'arm64' } },
        Trivy: { Version: '0.77.0' },
        CreatedAt: iso(0),
        Results: [
            { Target: 'Node.js', Type: 'node-pkg', Packages: pkgs },
            { Target: 'Alpine', Type: 'alpine', Packages: system }
        ]
    }
    const db = { Version: 2, UpdatedAt: iso(-1000), NextUpdate: iso(3600000) }
    const run = (changes = {}, bom = sbom, data = db, inv = installed, idx = paths, supp = bill(manifest)) =>
        image({ ...scan, ...changes }, bom, data, id + ' arm64 123', time, inv, idx, supp)
    assert.equal(run().indexedManifests, names.length)
    assert.throws(() => run({}, sbom, db, { ...installed, id: 'bad' }))
    for (const replacement of [{ version: '2' }, { path: 'usr/src/flowise/other/package.json' }, { name: 'untracked' }]) {
        const altered = structuredClone(installed)
        Object.assign(altered.node[0], replacement)
        assert.throws(() => run({}, sbom, db, altered))
    }
    assert.throws(() => run({}, sbom, db, { ...installed, os: [{ name: 'other', version: '1' }] }))
    assert.throws(() => run({}, sbom, db, installed, { ...paths, CreatedAt: iso(-90000000) }))
    assert.throws(() => run({}, sbom, db, installed, paths, bill(manifest.slice(1))))
    const altered = structuredClone(sbom)
    altered.components[1].properties[0].value = 'other/package.json'
    assert.throws(() => run({}, altered))
    const missing = structuredClone(paths)
    missing.Results[0].Packages[2] = missing.Results[0].Packages[0]
    assert.throws(() => run({}, sbom, db, installed, missing, bill(missing.Results[0].Packages)))
    const extra = structuredClone(installed)
    extra.node.push({ ...extra.node[0], path: 'usr/src/flowise/duplicate/package.json' })
    const indexed = packages(extra.node, true)
    const indexedReport = { ...paths, Results: [{ Type: 'node-pkg', Packages: indexed }] }
    assert.deepEqual(run({}, sbom, db, extra, indexedReport, bill(indexed)).supplemental, [extra.node.at(-1).path])
    extra.node.at(-1).sha256 = 'a'.repeat(64)
    assert.throws(() => run({}, sbom, db, extra, indexedReport, bill(indexed)))
    assert.throws(() => run({}, { ...sbom, metadata: {} }))
    assert.throws(() => run({ CreatedAt: iso(-86400001) }))
    assert.throws(() => run({}, sbom, { ...db, NextUpdate: iso(-1000) }))
    assert.throws(() => run({}, sbom, { ...db, UpdatedAt: iso(-90000000) }))
    assert.throws(() => run({ Results: [scan.Results[1]] }))
    assert.throws(() => run({ Trivy: { Version: 'other' } }))
    scan.Results[0].Packages = pkgs.slice(0, 3)
    assert.throws(() => run())
})

test('platform-specific references preserve all source occurrences and separate the two original images', () => {
    const { reference } = require('./check.cjs')
    const a = reference('arm64')
    const b = reference('amd64')
    assert.equal(a.dbAt, b.dbAt)
    assert.equal(a.revision, b.revision)
    assert.notEqual(a.imageId, b.imageId)
    const common = Object.keys(a.original).filter((k) => Object.hasOwn(b.original, k))
    assert.equal(common.length, a.production + a.full)
    for (const k of common) assert.deepEqual(a.original[k], b.original[k])
    for (const arch of [undefined, null, '', 'arm', 'x64', 'linux', '../amd64']) assert.throws(() => reference(arch))
})

test('release review also holds existing high findings unless each exact occurrence has current approval', () => {
    const { releaseBlockers } = require('./check.cjs')
    const existing = compare([item], original, [], time)
    assert.deepEqual(existing.failures, [])
    assert.deepEqual(releaseBlockers(existing), [item.key])
    assert.deepEqual(releaseBlockers(compare([item], original, [approval], time)), [])
    const other = occurrence({ ...example, layer: 'full' })
    const checked = compare([item, other], inventory([item, other]), [approval], time)
    assert.deepEqual(releaseBlockers(checked), [other.key])
    for (const severity of ['critical', 'unknown']) {
        const urgent = occurrence({ ...example, severity })
        assert.deepEqual(releaseBlockers(compare([urgent], inventory([urgent]), [], time)), [urgent.key])
    }
    assert.deepEqual(releaseBlockers(compare([], original, [], time)), [])
})

test('a clean registry review cannot clear the unverified browser validation code', () => {
    const { files, reviewEditor } = require('./editor.cjs')
    const inputs = files.map(([name, asset, sha256]) => ({ name, version: '3.1.6', asset, sha256 }))
    const compiled = [{ path: 'packages/ui/build/assets/bundle-abc.js', bytes: 1, sha256: '0'.repeat(64), embed: true }]
    const hold = reviewEditor(inputs, compiled)
    assert.equal(hold.id, 'GHSA-mrhx-c7xc-m3w5')
    assert.match(hold.key, /^[0-9a-f]{64}$/)
    assert.match(hold.state, /unconfirmed/i)
    assert.throws(() => reviewEditor(inputs.slice(1), compiled))
    assert.throws(() =>
        reviewEditor(
            inputs.map((x) => ({ ...x, version: '0.0.0' })),
            compiled
        )
    )
    assert.throws(() => reviewEditor(inputs, []))
    assert.throws(() => reviewEditor(inputs, [...compiled, ...compiled]))
    for (const change of [{ embed: false }, { bytes: 0 }, { sha256: 'unverified' }, { path: 'packages/ui/build/assets/../scope.js' }]) {
        assert.throws(() => reviewEditor(inputs, [{ ...compiled[0], ...change }]))
    }
})

test('the shared widget requires version, package, file and distribution evidence together', () => {
    const { files, reviewEditor } = require('./editor.cjs')
    const { versions, sourceHash, inspectInput } = require('../packages/ui/editor-embed.cjs')
    inspectInput()
    const source = files.map(([name, asset, sha256]) => ({ name, version: '3.1.6', asset, sha256 }))
    const chunks = [
        {
            file: 'assets/widget-1.js',
            sha256: '2'.repeat(64),
            packages: Object.keys(versions).filter((name) => name !== 'zod'),
            wrapper: true
        },
        { file: 'assets/other-2.js', sha256: '1'.repeat(64), packages: ['zod'], wrapper: false }
    ]
    const compiled = chunks.map((c) => ({
        path: 'packages/ui/build/' + c.file,
        bytes: 120,
        sha256: c.sha256,
        embed: c.wrapper,
        validation: !c.wrapper
    }))
    const proof = { versions, sourceHash, chunks }
    assert.equal(reviewEditor(source, compiled, proof).resolved, true)
    assert.notEqual(reviewEditor(source, compiled).resolved, true)
    for (const change of [
        { versions: { ...versions, dompurify: '3.3.2' } },
        { versions: { ...versions, zod: '3.22.4' } },
        { sourceHash: 'a'.repeat(64) },
        { chunks: [] },
        { chunks: [chunks[0], chunks[0]] },
        { chunks: [{ ...chunks[0], packages: ['lodash'] }, chunks[1]] },
        { chunks: [{ ...chunks[0], file: '../widget.js' }, chunks[1]] }
    ]) {
        assert.throws(() => reviewEditor(source, compiled, { ...proof, ...change }))
    }
    for (const change of [{ validation: true }, { sha256: 'b'.repeat(64) }, { embed: false }]) {
        assert.throws(() => reviewEditor(source, [{ ...compiled[0], ...change }, compiled[1]], proof))
    }
})

test('editor build inspection rejects a reintroduced precompiled runtime', () => {
    const { inputs } = require('../packages/ui/editor-embed.cjs')
    const bundle = {
        one: { type: 'chunk', modules: { '/workspace/node_modules/flowise-embed-react/dist/index.js': { renderedLength: 1 } } }
    }
    assert.throws(() => inputs(bundle, () => []), /precompiled/)
})
