'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const s = createRequire(require.resolve('../packages/server/package.json'))
const c = createRequire(require.resolve('../packages/components/package.json'))
test('SMTP verifies certificates unless explicitly opted out and renders mail only in memory', async () => {
    const mail = s('nodemailer')
    const original = mail.createTransport
    const key = s.resolve('./dist/enterprise/utils/sendEmail')
    const saved = process.env.ALLOW_UNAUTHORIZED_CERTS
    const sink = original({ streamTransport: true, newline: 'unix', buffer: true })
    try {
        for (const value of [undefined, 'false', '1', 'true']) {
            if (value !== undefined) process.env.ALLOW_UNAUTHORIZED_CERTS = value
            else delete process.env.ALLOW_UNAUTHORIZED_CERTS
            let options
            let message
            mail.createTransport = (config) => {
                options = config
                return {
                    sendMail: async (item) => {
                        message = await sink.sendMail(item)
                    }
                }
            }
            delete require.cache[key]
            await s(key).sendWorkspaceAdd('user@example.invalid', 'Other <Team>', 'https://app.invalid/invite?a=1&b=2')
            assert.equal(options.tls?.rejectUnauthorized === false, value === 'true')
            assert.deepEqual(message.envelope.to, ['user@example.invalid'])
            assert.match(message.message.toString(), /Content-Type: multipart\/alternative/i)
            assert.match(message.message.toString(), /Other &lt;Team&gt;/)
        }
    } finally {
        mail.createTransport = original
        sink.close()
        if (saved === undefined) delete process.env.ALLOW_UNAUTHORIZED_CERTS
        else process.env.ALLOW_UNAUTHORIZED_CERTS = saved
        delete require.cache[key]
    }
})
test('Flowise CSV loader preserves headings, quoting, line breaks and Unicode', async () => {
    const { CSVLoader } = c('./dist/nodes/documentloaders/Csv/CsvLoader')
    const data = new Blob(['title,value\n"Water, ice","first\nsecond"\nπ,3.14\n'], { type: 'text/csv' })
    const result = await new CSVLoader(data).load()
    assert.deepEqual(
        result.map((d) => d.pageContent),
        ['title: Water, ice\nvalue: first\nsecond', 'title: π\nvalue: 3.14']
    )
    assert.deepEqual(
        (await new CSVLoader(data, 'title').load()).map((d) => d.pageContent),
        ['Water, ice', 'π']
    )
    await assert.rejects(new CSVLoader(data, 'other').load(), /not found/)
})
test('HTML sanitizing and DOCX extraction preserve teaching content', async () => {
    const sanitize = s('sanitize-html')
    assert.equal(sanitize('<p>Learn <strong>units</strong></p>'), '<p>Learn <strong>units</strong></p>')
    const xml =
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Lesson π</w:t></w:r></w:p></w:body></w:document>'
    const zip = new (createRequire(c.resolve('mammoth'))('jszip'))()
    zip.file(
        '[Content_Types].xml',
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
    )
    zip.file('word/document.xml', xml)
    const buffer = await zip.generateAsync({ type: 'nodebuffer' })
    const { value } = await c('mammoth').extractRawText({ buffer })
    assert.equal(value.trim(), 'Lesson π')
})
test('mysql session clients use the same placeholders and preserve Unicode', () => {
    const sql = c('mysql2')
    const sessionSql = createRequire(s.resolve('express-mysql-session'))('mysql2')
    const query = 'SELECT ?? FROM ?? WHERE id=? AND topic=?'
    const values = ['student', 'lesson', 16, 'π']
    const expected = "SELECT \x60student\x60 FROM \x60lesson\x60 WHERE id=16 AND topic='π'"
    assert.equal(sql.format(query, values), expected)
    assert.equal(sessionSql.format(query, values), expected)
    assert.equal(typeof sessionSql.createPool, 'function')
})

test('pinned SheetJS reads legacy and current workbooks with separate worksheet names, field types and row numbers', async () => {
    const sheet = c('xlsx')
    assert.equal(sheet.version, '0.20.3')
    const { LoadOfSheet } = c('./dist/nodes/documentloaders/MicrosoftExcel/ExcelLoader')
    const book = sheet.utils.book_new()
    for (const [name, label, score] of [
        ['Unit 1', 'Résumé', 8],
        ['Unit 2', 'Tangent', 0]
    ]) {
        sheet.utils.book_append_sheet(
            book,
            sheet.utils.aoa_to_sheet([
                ['Label', 'Score'],
                [label, score]
            ]),
            name
        )
    }
    for (const bookType of ['xlsx', 'xls', 'xlsm', 'xlsb']) {
        const bytes = sheet.write(book, { type: 'buffer', bookType })
        const loader = new LoadOfSheet(new Blob([bytes]))
        const rows = await loader.load()
        assert.deepEqual(
            rows.map(({ metadata: m }) => [m.worksheet, m.rowNum, m.Label, m.Score]),
            [
                ['Unit 1', 1, 'Résumé', 8],
                ['Unit 2', 1, 'Tangent', 0]
            ]
        )
        assert.equal(rows[0].pageContent, '- Label: Résumé\n- Score: 8\n')
        assert.equal(loader.attributes.find((a) => a.name === 'Score').type, 'number')
    }
})

test('Cheerio preserves scoped teaching selectors, HTML entities and Unicode from streams and strings', async () => {
    const { load, stringStream } = c('cheerio')
    const html = '<article><h1>Unit π</h1><p class="lesson">Water &amp; ice</p><p>Other</p></article>'
    const stream = await new Promise((resolve, reject) => {
        const importStream = stringStream({}, (err, $) => (err ? reject(err) : resolve($)))
        importStream.write(html.slice(0, 22))
        importStream.end(html.slice(22))
    })
    for (const $ of [load(html), stream]) {
        assert.equal($('article > h1').text(), 'Unit π')
        assert.equal($('p.lesson:first-child').length, 0)
        assert.equal($('article p.lesson').text(), 'Water & ice')
        assert.equal($('p').last().prev().attr('class'), 'lesson')
    }
    const { JSDOM } = c('jsdom')
    const doc = new JSDOM(html)
    try {
        assert.equal(doc.window.document.querySelector('article > h1').textContent, 'Unit π')
        assert.equal(doc.window.document.querySelector('.lesson').textContent, 'Water & ice')
    } finally {
        doc.window.close()
    }
})
