'use strict'
const assert = require('node:assert/strict')
const { test, after } = require('node:test')
const { createRequire } = require('node:module')
const ui = createRequire(require.resolve('../packages/ui/package.json'))
const { JSDOM } = require('jsdom')
const { window } = new JSDOM('')
global.window = window
global.document = window.document
const before = process.env.COMPARE_ORIGINAL_MARKDOWN === '1'
const html = before
    ? (source) =>
          new (ui('showdown').Converter)({ simplifiedAutoLink: true, strikethrough: true, tables: true, tasklists: true }).makeHtml(source)
    : ui('./src/utils/generatedInstruction.mjs').generatedInstructionHtml
after(() => {
    window.close()
    delete global.window
    delete global.document
})
function render(source) {
    const root = document.createElement('div')
    root.innerHTML = html(source)
    return root
}
test('generated instruction retains headings, text, template tokens, links, formatting and code', () => {
    const doc = render(
        '# Review {{question}}\n\n**bold** ~~removed~~ https://example.org/lesson\n\n\x60\x60\x60json\n{"item":"{{answer}}"}\n\x60\x60\x60'
    )
    assert.equal(doc.querySelector('h1').textContent, 'Review {{question}}')
    assert.equal(doc.querySelector('strong').textContent, 'bold')
    assert.equal(doc.querySelector('del').textContent, 'removed')
    assert.equal(doc.querySelector('a').getAttribute('href'), 'https://example.org/lesson')
    assert.equal(doc.querySelector('pre code').textContent.trim(), '{"item":"{{answer}}"}')
})
test('generated instruction keeps table cells and immutable checkboxes', () => {
    const doc = render('| A | B |\n| --- | --- |\n| α | π |\n\n- [x] Ready\n- [ ] Check')
    assert.deepEqual(
        [...doc.querySelectorAll('td')].map((x) => x.textContent.trim()),
        ['α', 'π']
    )
    const fields = [...doc.querySelectorAll('input')]
    assert.deepEqual(
        fields.map((x) => [x.type, x.checked, x.disabled]),
        [
            ['checkbox', true, true],
            ['checkbox', false, true]
        ]
    )
})
if (!before)
    test('instructions reject active form controls, styles and resource references before persistence', () => {
        const doc = render(
            '<form><input type="text"><button>button</button></form><p style="color:red">Visible</p><img alt="local placeholder" src="https://example.invalid/pixel">'
        )
        assert.equal(doc.querySelectorAll('form,input,button,[style],img').length, 0)
        assert.match(doc.textContent, /Visible/)
        assert.equal(html(''), '')
        assert.throws(() => html(null))
    })
