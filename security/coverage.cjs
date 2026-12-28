'use strict'
// Independently scan a one-to-one index of package manifests. Trivy deduplicates some
// pnpm hardlinks and ignores selected paths when reading Docker layers directly.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
function index(root) {
    const installed = JSON.parse(fs.readFileSync(path.join(root, 'installed.json'), 'utf8'))
    const dir = path.join(root, 'manifests')
    fs.mkdirSync(dir, { mode: 0o700 })
    installed.node.forEach(({ name, version }, i) => {
        assert(typeof name === 'string' && typeof version === 'string' && name && version)
        const parent = path.join(dir, 'node_modules', 'entry-' + i)
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
        fs.writeFileSync(path.join(parent, 'package.json'), JSON.stringify({ name, version }), { mode: 0o600, flag: 'wx' })
    })
}
if (require.main === module) index(path.resolve(process.argv[2]))
