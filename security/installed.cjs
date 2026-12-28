'use strict'
// Run via stdin against the immutable image ID with no mounts, network or package imports.
const fs = require('node:fs')
const path = require('node:path')
const assert = require('node:assert/strict')
const id = process.argv[2]
assert.match(id, /^sha256:[a-f0-9]{64}$/)
assert.equal(process.cwd(), '/usr/src/flowise')
const node = []
const editor = []
const editorManifest = 'packages/ui/editor-embed.json'
const editorInputs = fs.existsSync(editorManifest) ? JSON.parse(fs.readFileSync(editorManifest, 'utf8')) : null
const reported = new Set((editorInputs?.chunks || []).map((item) => item.file))
const assetDirectory = path.join(process.cwd(), 'packages/ui/build/assets')
function walk(root) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        const file = path.join(root, entry.name)
        if (entry.isDirectory()) walk(file)
        else if (root === assetDirectory && entry.isFile() && entry.name.endsWith('.js')) {
            // Inspect only static output. Never execute the editor to inventory it.
            const data = fs.readFileSync(file)
            const validation = ['ZodError', 'ZodArray', 'ZodSet', 'ZodMap'].every((token) => data.includes(token))
            const embed = ['FlowiseChatEmbed', 'flowise-fullchatbot', 'chatflowid'].every((token) => data.includes(token))
            if (validation || embed || reported.has('assets/' + entry.name)) {
                editor.push({
                    path: path.relative(process.cwd(), file),
                    bytes: data.length,
                    sha256: require('node:crypto').createHash('sha256').update(data).digest('hex'),
                    embed,
                    validation
                })
            }
        } else if (entry.isFile() && entry.name === 'package.json') {
            const manifest = JSON.parse(fs.readFileSync(file, 'utf8'))
            if (typeof manifest.name === 'string' && typeof manifest.version === 'string' && manifest.name && manifest.version) {
                node.push({
                    path: file.slice(1),
                    name: manifest.name,
                    version: manifest.version,
                    sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(file)).digest('hex')
                })
            }
        }
    }
}
walk(process.cwd())
const os = fs
    .readFileSync('/lib/apk/db/installed', 'utf8')
    .trim()
    .split(/\n\n/)
    .map((pkg) => ({
        name: pkg.match(/^P:(.+)$/m)[1],
        version: pkg.match(/^V:(.+)$/m)[1]
    }))
process.stdout.write(JSON.stringify({ id, node, os, editor, editorInputs }) + '\n')
