'use strict'
// Run with Node 24. This checker has no installer, network or deployment capability.
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const read = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const hashFile = (file) => digest(fs.readFileSync(file))
const order = ['unknown', 'info', 'low', 'moderate', 'high', 'critical']
const priority = (s) => order.indexOf(s)
const acceptedTime = (value, relativeTo, maxAge) => {
    const age = relativeTo - Date.parse(value)
    return Number.isFinite(age) && age >= -300000 && age <= maxAge
}
function occurrence({ id, aliases = [], name, version, layer, workspace, location, severity }) {
    for (const value of [id, name, version, layer, workspace, location, severity])
        assert(typeof value === 'string' && value.trim().length, 'Missing occurrence dimension')
    assert(priority(severity) >= 0, 'Unknown rating')
    const identity = JSON.stringify([id, name, version, layer, workspace, location])
    return {
        key: digest(identity),
        id,
        aliases: [...new Set(aliases.filter((x) => x && x !== id))].sort(),
        name,
        version,
        layer,
        workspace,
        location,
        severity
    }
}
function source(audit, layer) {
    assert(['production', 'full'].includes(layer))
    assert(
        !audit.error && !audit.message && audit.advisories && audit.metadata?.totalDependencies >= 1000,
        'Missing or partial registry audit'
    )
    assert(Array.isArray(audit.muted) && !audit.muted.length, 'Muted advisories cannot be compared')
    const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 }
    const rows = []
    for (const a of Object.values(audit.advisories)) {
        assert(/^GHSA-[\w-]+$/.test(a.github_advisory_id) && !a.deleted && a.findings?.length, 'Incomplete advisory')
        for (const finding of a.findings) {
            assert(finding.paths?.length, 'Missing dependency paths')
            for (const p of finding.paths) {
                const parts = p.split('>')
                assert(parts.length >= 2 && parts.at(-1) === a.module_name, 'Invalid dependency path')
                const workspace = parts[0].replace(/^packages__/, 'packages/')
                counts[a.severity]++
                rows.push(
                    occurrence({
                        id: a.github_advisory_id,
                        aliases: a.cves || [],
                        name: a.module_name,
                        version: finding.version,
                        layer,
                        workspace,
                        location: p,
                        severity: a.severity
                    })
                )
            }
        }
    }
    assert.deepEqual(counts, audit.metadata.vulnerabilities, 'Registry total does not reconcile with paths')
    assert.equal(rows.length, new Set(rows.map((x) => x.key)).size, 'Duplicate registry occurrence')
    return rows
}
// Every OS record and indexed runtime manifest must have a matching scan and bill of materials.
// Compare multiplicities, even when identical package versions have multiple installation paths.
function sameInventory(actual, expected, message) {
    assert(actual.length && actual.length === expected.length, message)
    expected.sort()
    actual.sort().forEach((key, i) => assert.equal(key, expected[i], message))
}
function verifyBom(scan, bom) {
    assert.equal(bom.bomFormat, 'CycloneDX')
    const refs = scan.Results.flatMap((t) =>
        t.Packages.map((p) => {
            assert(p.Identifier?.PURL && p.Version && p.Name, 'Missing package identity')
            return JSON.stringify([p.Identifier.PURL, p.Version, p.FilePath || ''])
        })
    )
    const components = bom.components
        .filter((p) => p.purl)
        .map((p) => JSON.stringify([p.purl, p.version, p.properties?.find((x) => x.name === 'aquasecurity:trivy:FilePath')?.value || '']))
    sameInventory(components, refs, 'SBOM package or path mismatch')
}
function verifyPaths(scan, bom, installed, paths, pathBill, imageId, now, db) {
    assert.equal(installed.id, imageId, 'Installed package inventory belongs to a different image')
    assert.equal(paths.Trivy.Version, scan.Trivy.Version)
    assert(
        acceptedTime(paths.CreatedAt, now, 86400000) && acceptedTime(db.UpdatedAt, Date.parse(paths.CreatedAt), 86400000),
        'Stale manifest scan'
    )
    assert.equal(paths.Results.length, 1)
    const index = paths.Results[0]
    assert(index.Type === 'node-pkg' && !index.Error && index.Packages.length, 'Missing path scan')
    verifyBom(paths, pathBill)
    verifyBom(scan, bom)
    const original = scan.Results.filter((r) => r.Type === 'node-pkg').flatMap((r) => r.Packages)
    const os = scan.Results.filter((r) => r.Type === 'alpine').flatMap((r) => r.Packages)
    sameInventory(
        os.map((p) => JSON.stringify([p.Name, p.Version])),
        installed.os.map((p) => JSON.stringify([p.name, p.version])),
        'Alpine inventory mismatch'
    )
    const locations = new Map()
    const expected = []
    const reviewedExamples = []
    const files = new Map()
    installed.node.forEach((m, i) => {
        assert.match(m.sha256, /^[a-f0-9]{64}$/)
        assert(
            m.path.startsWith('usr/src/flowise/') && m.path.endsWith('/package.json') && !files.has(m.path),
            'Invalid or repeated manifest path'
        )
        files.set(m.path, m)
        // This SDK includes a sample project with spaces in its name. It has no valid
        // npm identity. Retain its digest and check its parent, never skip an installed package.
        if (
            m.path ===
                'usr/src/flowise/node_modules/.pnpm/@mistralai+mistralai@0.2.0_encoding@0.1.13/node_modules/@mistralai/mistralai/examples/package.json' &&
            m.name === 'mistralai client examples' &&
            m.version === '1.0.0' &&
            m.sha256 === '3ced4f8f4d7c7b91949b74cae87fbeba0cec087f6bd8587577c6ca9fcf8e38b5'
        ) {
            assert(
                original.some(
                    (p) => p.Name === '@mistralai/mistralai' && p.Version === '0.2.0' && p.FilePath === m.path.replace('/examples/', '/')
                )
            )
            reviewedExamples.push(m)
            return
        }
        const indexed = 'node_modules/entry-' + i + '/package.json'
        locations.set(indexed, m)
        expected.push(JSON.stringify([m.name, m.version, indexed]))
    })
    sameInventory(
        index.Packages.map((p) => JSON.stringify([p.Name, p.Version, p.FilePath])),
        expected,
        'Incomplete independent manifest scan'
    )
    const found = new Set()
    const digests = new Set()
    for (const p of original) {
        if (!p.FilePath) {
            assert(p.AnalyzedBy === 'sbom' && p.Identifier?.BOMRef, 'Unattributed embedded entry')
            continue
        }
        const m = files.get(p.FilePath)
        assert(m && p.Name === m.name && p.Version === m.version && !found.has(p.FilePath), 'Docker layer package mismatch')
        found.add(p.FilePath)
        digests.add(m.sha256)
    }
    const supplemental = []
    for (const m of locations.values()) {
        if (found.has(m.path)) continue
        const known =
            m.path === 'usr/src/flowise/node_modules/.pnpm/node-domexception@1.0.0/node_modules/node-domexception/package.json' &&
            m.name === 'node-domexception' &&
            m.version === '1.0.0' &&
            m.sha256 === '1ff59c11ab7aef2b2f7fa393e8b871362e21b8a2defbd4922a8f8a5082fbfa06'
        assert(known || digests.has(m.sha256), 'Unexplained missing layer package ' + m.name)
        supplemental.push(m.path)
    }
    const extras = []
    const matched = new Set()
    const key = (v) => JSON.stringify([v.PkgPath, v.PkgName, v.InstalledVersion, v.VulnerabilityID, v.Severity])
    for (const v of index.Vulnerabilities || []) {
        const m = locations.get(v.PkgPath)
        assert(m && v.PkgName === m.name && v.InstalledVersion === m.version, 'Unmatched manifest finding')
        const mapped = { ...v, PkgPath: m.path }
        matched.add(key(mapped))
        if (!found.has(m.path)) extras.push(mapped)
    }
    const primary = scan.Results.filter((r) => r.Type === 'node-pkg').flatMap((r) => r.Vulnerabilities || [])
    const direct = new Set(primary.map(key))
    for (const v of primary) assert(matched.has(key(v)), 'Node finding missing from manifest scan')
    for (const v of extras) direct.add(key(v))
    for (const id of matched) assert(direct.has(id), 'Node finding missing from layer scan')
    return { extras, supplemental, reviewedExamples, installedManifests: installed.node.length, indexedManifests: index.Packages.length }
}
function image(scan, bom, db, identity, now, installed, paths, pathBill) {
    const [imageId, arch, size] = identity.trim().split(/\s+/)
    const built = Date.parse(scan.CreatedAt)
    assert(/^sha256:[a-f0-9]{64}$/.test(imageId) && imageId === scan.Metadata.ImageID, 'Image identity mismatch')
    assert.equal(arch, scan.Metadata.ImageConfig.architecture)
    assert(Number.isInteger(Number(size)) && Number(size) > 0, 'Missing image size')
    assert.equal(scan.Metadata.OS.Family, 'alpine')
    assert.equal(scan.Trivy?.Version, '0.77.0', 'Scanner version drift')
    assert.equal(db.Version, 2)
    assert(
        acceptedTime(scan.CreatedAt, now, 86400000) && acceptedTime(db.UpdatedAt, built, 86400000) && Date.parse(db.NextUpdate) > now,
        'Missing or stale scan database'
    )
    assert.equal(bom.bomFormat, 'CycloneDX')
    assert(
        bom.metadata?.component?.properties?.some((p) => p.name === 'aquasecurity:trivy:ImageID' && p.value === imageId),
        'SBOM identity mismatch'
    )
    const pkgs = scan.Results.filter((x) => x.Type === 'node-pkg').flatMap((x) => x.Packages || [])
    const os = scan.Results.filter((x) => x.Type === 'alpine').flatMap((x) => x.Packages || [])
    const { extras, ...coverage } = verifyPaths(scan, bom, installed, paths, pathBill, imageId, now, db)
    for (const name of [
        'flowise',
        'flowise-components',
        'express',
        'multer',
        'vm2',
        'sqlite3',
        'faiss-node',
        '@langchain/core',
        'pdfjs-dist'
    ]) {
        assert(
            pkgs.some((x) => x.Name === name && x.Version),
            'Scanner missed ' + name
        )
        assert(
            bom.components.some((x) => x.name === name || x.group + '/' + x.name === name),
            'SBOM missed ' + name
        )
    }
    const rows = []
    for (const r of [
        ...scan.Results,
        ...(extras.length
            ? [{ Type: 'node-pkg', Target: 'indexed manifests', Packages: paths.Results[0].Packages, Vulnerabilities: extras }]
            : [])
    ]) {
        assert(r.Type && r.Target && r.Packages?.length && !r.Error, 'Missing scanner target')
        for (const v of r.Vulnerabilities || []) {
            const layer = 'image/' + r.Type
            const location = v.PkgPath || (r.Type === 'alpine' ? 'os/' + v.PkgName : r.Target)
            assert(r.Type !== 'node-pkg' || v.PkgPath, 'Missing Node package path')
            const rating = v.Severity.toLowerCase()
            rows.push(
                occurrence({
                    id: v.VulnerabilityID,
                    aliases: v.VendorIDs || [],
                    name: v.PkgName,
                    version: v.InstalledVersion,
                    layer,
                    workspace: arch,
                    location,
                    severity: rating === 'medium' ? 'moderate' : rating
                })
            )
        }
    }
    return {
        rows,
        imageId,
        arch,
        size: Number(size),
        scanner: scan.Trivy.Version,
        dbAt: db.UpdatedAt,
        scanAt: scan.CreatedAt,
        ...coverage,
        additionalFindings: extras.length,
        nodePackages: pkgs.length,
        osPackages: os.length
    }
}
function inventory(rows) {
    const keys = {}
    for (const row of rows) {
        if (keys[row.key]) {
            assert.equal(keys[row.key].severity, row.severity)
            keys[row.key].count++
        } else keys[row.key] = { severity: row.severity, count: 1 }
    }
    return keys
}
function compare(rows, baseline, exceptions, now) {
    assert(Array.isArray(exceptions))
    const active = inventory(rows)
    const approved = new Set()
    for (const e of exceptions) {
        assert(/^[a-f0-9]{64}$/.test(e.key) && active[e.key] && !approved.has(e.key), 'Unmatched or repeated exception')
        for (const field of ['owner', 'control', 'approval', 'retest', 'issue', 'scope', 'expires']) {
            assert(
                typeof e[field] === 'string' && e[field].trim().length && !/^(?:pending|unknown|none|tbd|\*)$/i.test(e[field]),
                'Exception missing ' + field
            )
        }
        assert(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(e.expires) && Date.parse(e.expires) > now, 'Invalid or expired exception')
        assert(new Date(e.expires).toISOString().replace('.000Z', 'Z') === e.expires, 'Invalid expiry date')
        assert.equal(e.count, active[e.key].count, 'Exception scope changed')
        assert.equal(e.severity, active[e.key].severity, 'Exception severity changed')
        assert.equal(e.scope, e.key, 'Exception must name its exact occurrence')
        assert(!['unknown', 'critical'].includes(e.severity), 'Unrated and critical issues cannot be waived')
        approved.add(e.key)
    }
    const failures = []
    const findings = rows.map((r) => {
        const old = baseline[r.key],
            state = !old
                ? 'new'
                : active[r.key].count > old.count
                ? 'expanded'
                : priority(r.severity) > priority(old.severity)
                ? 'raised'
                : 'existing'
        const exception = approved.has(r.key)
        if (r.severity === 'critical' || (state !== 'existing' && r.severity === 'high' && !exception) || r.severity === 'unknown')
            failures.push(r.key)
        return { ...r, state, exception }
    })
    const absent = Object.keys(baseline).filter((k) => !active[k])
    return { findings, absent, failures: [...new Set(failures)] }
}
function reference(arch) {
    assert(['arm64', 'amd64'].includes(arch), 'Missing architecture-matched control')
    const name = arch === 'amd64' ? 'audit-baseline.amd64.json' : 'audit-baseline.json'
    const baseline = read(path.join(__dirname, name))
    assert.equal(baseline.arch, arch, 'Wrong control architecture')
    assert.equal(baseline.revision, 'b2214cc604a18730413534dbd690a74e1a2ca7b2')
    assert.match(baseline.imageId, /^sha256:[a-f0-9]{64}$/)
    assert.equal(baseline.schema, 1)
    assert.equal(baseline.production, 681)
    assert.equal(baseline.full, 851)
    assert(baseline.image > 0)
    const count = Object.values(baseline.original).reduce((n, x) => n + x.count, 0)
    assert.equal(count, baseline.production + baseline.full + baseline.image, 'Incomplete original reference')
    return baseline
}
function releaseBlockers(review) {
    // An unchanged high finding can pass the regression comparison. It still needs explicit release review.
    return [...new Set([...review.failures, ...review.findings.filter((r) => r.severity === 'high' && !r.exception).map((r) => r.key)])]
}
function run(input, release = false) {
    const now = Date.now()
    const dir = path.resolve(input)
    const file = (name) => path.join(dir, name)
    const exceptions = read(path.join(__dirname, 'exceptions.json'))
    const provenance = read(file('provenance.json'))
    assert.equal(provenance.commit, require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim())
    assert.equal(provenance.pnpm, '10.34.10')
    assert.equal(provenance.node, 'v24.24.0')
    assert.equal(provenance.lock, hashFile('pnpm-lock.yaml'))
    assert(acceptedTime(provenance.generatedAt, now, 86400000), 'Stale audit')
    for (const name of [
        'prod.json',
        'all.json',
        'scan.json',
        'sbom.cdx.json',
        'advisory-db.json',
        'identity',
        'installed.json',
        'paths.json',
        'paths.cdx.json'
    ])
        assert.equal(provenance.files[name], hashFile(file(name)), 'Evidence changed after collection')
    const prod = source(read(file('prod.json')), 'production'),
        all = source(read(file('all.json')), 'full')
    const scan = read(file('scan.json'))
    const managers = scan.Results.flatMap((result) => result.Packages || []).filter((p) => ['npm', 'pnpm'].includes(p.Name))
    assert(!managers.length, 'Package managers belong in the builder only')
    const { rows: runtime, ...details } = image(
        scan,
        read(file('sbom.cdx.json')),
        read(file('advisory-db.json')),
        fs.readFileSync(file('identity'), 'utf8'),
        now,
        read(file('installed.json')),
        read(file('paths.json')),
        read(file('paths.cdx.json'))
    )
    const { editor, editorInputs } = read(file('installed.json'))
    const clientReview = require('./editor.cjs').reviewEditor(provenance.editor, editor, editorInputs)
    const baseline = reference(details.arch)
    assert.notEqual(details.imageId, baseline.imageId, 'Control image supplied as candidate')
    assert.equal(provenance.imageId, details.imageId)
    const original = baseline.original,
        accepted = baseline.accepted ?? original
    assert(accepted && typeof accepted === 'object' && !Array.isArray(accepted), 'Invalid accepted reference')
    const rows = [...prod, ...all, ...runtime]
    const originalDelta = compare(rows, original, exceptions, now)
    const current = compare(rows, accepted, exceptions, now)
    const failures = new Set([...originalDelta.failures, ...current.failures])
    // A package lock and an image scanner alone cannot clear a bundled dependency.
    const holds = new Set([...releaseBlockers(originalDelta), ...releaseBlockers(current)])
    if (clientReview.resolved !== true) holds.add(clientReview.key)
    const summary = {
        passed: failures.size === 0,
        releaseReviewPassed: holds.size === 0,
        releaseReviewHolds: holds.size,
        controlImage: baseline.imageId,
        source: prod.length,
        full: all.length,
        image: runtime.length,
        embeddedReview: clientReview.id,
        failedOccurrences: failures.size,
        ...details
    }
    fs.writeFileSync(
        file('delta.json'),
        JSON.stringify({ summary, provenance, originalDelta, current, clientReview, releaseReviewKeys: [...holds] }, null, 2) + '\n'
    )
    process.stdout.write(
        JSON.stringify({ ...summary, supplemental: summary.supplemental.length, reviewedExamples: summary.reviewedExamples.length }) + '\n'
    )
    if (!summary.passed || (release && !summary.releaseReviewPassed)) process.exitCode = 1
}
module.exports = { source, image, inventory, compare, occurrence, hashFile, reference, releaseBlockers }
if (require.main === module) {
    const args = process.argv.slice(2)
    assert(args.length === 1 || (args.length === 2 && args[1] === '--release'), 'Expected a report directory and optional --release')
    run(args[0], args[1] === '--release')
}
