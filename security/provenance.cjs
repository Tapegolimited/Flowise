'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { hashFile } = require('./check.cjs')
const root = path.resolve(process.argv[2])
const readCmd = (name, args) => execFileSync(name, args, { encoding: 'utf8' }).trim()
const commit = readCmd('git', ['rev-parse', 'HEAD'])
const lock = hashFile('pnpm-lock.yaml')
const pnpm = readCmd('pnpm', ['--version'])
const node = process.version
const imageId = fs.readFileSync(path.join(root, 'identity'), 'utf8').split(' ')[0]
const files = Object.fromEntries(
    [
        'prod.json',
        'all.json',
        'scan.json',
        'sbom.cdx.json',
        'advisory-db.json',
        'identity',
        'installed.json',
        'paths.json',
        'paths.cdx.json'
    ].map((f) => [f, hashFile(path.join(root, f))])
)
// The image is built with git archive. Do not bind local source, patch or review-code drift to HEAD.
assert.equal(readCmd('git', ['diff', '--name-only', 'HEAD', '--']), '', 'Tracked inputs differ from the archived source')
const editor = require('./editor.cjs').verifyDistribution()
const manifest = { commit, lock, pnpm, node, imageId, files, editor, generatedAt: new Date().toISOString() }
fs.writeFileSync(path.join(root, 'provenance.json'), JSON.stringify(manifest, null, 2) + '\n')
