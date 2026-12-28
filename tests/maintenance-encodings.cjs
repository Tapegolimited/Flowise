'use strict'
const assert = require('node:assert/strict')
const { test } = require('node:test')
const { createRequire } = require('node:module')
const { pathToFileURL } = require('node:url')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { get_encoding } = c('@dqbd/tiktoken')
const encodings = ['gpt2', 'r50k_base', 'p50k_base', 'p50k_edit', 'cl100k_base', 'o200k_base']
const examples = [
    '',
    'Synthetic lesson π',
    '3 × 7 = 21, x² ≈ 0.15',
    'Sequence\n\nA B\t  mixed spaces',
    'Le ciel est bleu. 今日のテスト 🗺️',
    'Area \\(\\frac12 bh\\) in cm²',
    JSON.stringify({ name: 'lookup', arguments: { unit: 'geometry', source: 'fixture' } })
]
test('the six offline encodings agree with the independent native encoder in CJS and ESM', async () => {
    const original = global.fetch
    let calls = 0
    global.fetch = async () => {
        calls++
        throw Error('Unexpected request for a token table')
    }
    try {
        const api = '@langchain/core/utils/tiktoken'
        const modes = [c(api), await import(pathToFileURL(c.resolve(api).replace(/\.cjs$/, '.js')).href)]
        for (const name of encodings) {
            const reference = get_encoding(name)
            try {
                for (const mode of modes) {
                    const [a, b] = await Promise.all([mode.getEncoding(name), mode.getEncoding(name)])
                    assert.equal(a, b)
                    for (const text of examples) {
                        const ids = Array.from(reference.encode(text))
                        assert.deepEqual(a.encode(text), ids)
                        assert.equal(a.decode(ids), text)
                    }
                }
            } finally {
                reference.free()
            }
        }
        for (const mode of modes) {
            await assert.rejects(mode.getEncoding('unknown'), /Unsupported token encoding/)
            await assert.rejects(mode.getEncoding('constructor'), /Unsupported token encoding/)
            assert.equal(await mode.encodingForModel('gpt-4'), await mode.getEncoding('cl100k_base'))
        }
        assert.equal(calls, 0)
    } finally {
        global.fetch = original
    }
})
