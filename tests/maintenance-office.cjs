'use strict'
const { test } = require('node:test')
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const c = createRequire(require.resolve('../packages/components/package.json'))
const Zip = createRequire(c.resolve('mammoth'))('jszip')
const fs = require('node:fs')
const path = require('node:path')
const docPath = './dist/nodes/documentloaders/'
const { WordLoader } = c(docPath + 'MicrosoftWord/WordLoader')
const { PowerpointLoader } = c(docPath + 'MicrosoftPowerpoint/PowerpointLoader')
const question = 'Résumé of coastal erosion π'
const answer = 'Second page about hydraulic action.'
const content = 'http://schemas.openxmlformats.org/package/2006/content-types'
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const xml = 'http://schemas.openxmlformats.org/'
const types = 'application/vnd.openxmlformats-officedocument.'
const rels = (targets) =>
    '<Relationships xmlns="' +
    xml +
    'package/2006/relationships">' +
    targets
        .map(([role, target], i) => '<Relationship Id="rId' + (i + 1) + '" Type="' + office + '/' + role + '" Target="' + target + '"/>')
        .join('') +
    '</Relationships>'

async function documentBytes(format) {
    const z = new Zip()
    const main = format === 'docx' ? 'word/document.xml' : 'ppt/presentation.xml'
    const type = format === 'docx' ? 'wordprocessingml.document.main' : 'presentationml.presentation.main'
    const override = (name, t) => '<Override PartName="/' + name + '" ContentType="' + types + t + '+xml"/>'
    z.file(
        '[Content_Types].xml',
        '<Types xmlns="' +
            content +
            '"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
            override(main, type) +
            (format === 'docx'
                ? ''
                : override('ppt/slides/slide1.xml', 'presentationml.slide') + override('ppt/slides/slide2.xml', 'presentationml.slide')) +
            '</Types>'
    )
    z.file('_rels/.rels', rels([['officeDocument', main]]))
    if (format === 'docx') {
        const paragraph = (t) => '<w:p><w:r><w:t>' + t + '</w:t></w:r></w:p>'
        z.file(
            main,
            '<w:document xmlns:w="' +
                xml +
                'wordprocessingml/2006/main"><w:body>' +
                [question, 'Page 2', answer].map(paragraph).join('') +
                '</w:body></w:document>'
        )
    } else {
        const p = xml + 'presentationml/2006/main'
        z.file(
            main,
            '<p:presentation xmlns:p="' +
                p +
                '" xmlns:r="' +
                office +
                '"><p:sldIdLst><p:sldId id="256" r:id="rId1"/><p:sldId id="257" r:id="rId2"/></p:sldIdLst></p:presentation>'
        )
        z.file(
            'ppt/_rels/presentation.xml.rels',
            rels([
                ['slide', 'slides/slide1.xml'],
                ['slide', 'slides/slide2.xml']
            ])
        )
        for (const [i, label] of [question, 'Slide 2\n' + answer].entries()) {
            const body = label
                .split('\n')
                .map((t) => '<a:p><a:r><a:t>' + t + '</a:t></a:r></a:p>')
                .join('')
            z.file(
                'ppt/slides/slide' + (i + 1) + '.xml',
                '<p:sld xmlns:p="' +
                    p +
                    '" xmlns:a="' +
                    xml +
                    'drawingml/2006/main"><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="2" name="Content"/></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>' +
                    body +
                    '</p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
            )
        }
    }
    return z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

for (const [format, Loader, kind, key, node, field] of [
    ['docx', WordLoader, 'word', 'pageNumber', 'MicrosoftWord', 'docxFile'],
    ['pptx', PowerpointLoader, 'powerpoint', 'slideNumber', 'MicrosoftPowerpoint', 'powerpointFile']
]) {
    test(format + ' preserves actual source, content, order and one-based section metadata', async () => {
        const bytes = await documentBytes(format)
        const docs = await new Loader(new Blob([bytes])).parse(bytes, { source: 'fixture.' + format })
        assert.deepEqual(
            docs.map((d) => d.pageContent),
            [question, answer]
        )
        assert.deepEqual(
            docs.map((d) => d.metadata[key]),
            [1, 2]
        )
        assert(docs.every((d) => d.metadata.source === 'fixture.' + format && d.metadata.documentType === kind))
        const Native = c(docPath + node + '/' + node).nodeClass
        const data = 'data:application/octet-stream;base64,' + bytes.toString('base64') + ',filename:fixture.' + format
        const split = []
        const output = await new Native().init(
            {
                inputs: {
                    [field]: data,
                    metadata: { tag: 'approved' },
                    textSplitter: {
                        splitDocuments: async (docs) => {
                            split.push(...docs)
                            return docs
                        }
                    }
                },
                outputs: { output: 'document' }
            },
            '',
            {}
        )
        assert.equal(split.length, 2)
        assert.deepEqual(
            output.map((d) => d.pageContent),
            [question, answer]
        )
        assert(output.every((d) => d.metadata.tag === 'approved'))
    })
    test(format + ' refuses wrong input, damaged archives and PDFs without logging the payload', async () => {
        const loader = new Loader(new Blob())
        const log = console.error
        let logs = 0
        console.error = () => {
            logs++
        }
        try {
            for (const data of [
                Buffer.from('bad archive marker'),
                Buffer.from('PK\x03\x04incomplete'),
                fs.readFileSync(path.join(__dirname, 'fixtures/pdf/basic.pdf')),
                await documentBytes(format === 'pptx' ? 'docx' : 'pptx')
            ]) {
                await assert.rejects(
                    loader.parse(data, { source: 'private-marker' }),
                    (e) => !e.message.includes('private-marker') && !e.message.includes('archive marker')
                )
            }
            assert.equal(logs, 0)
        } finally {
            console.error = log
        }
    })
}
test('only the bounded PDF adapter can parse PDFs by default', () => {
    const { availableDependencies } = c('./dist/src/utils')
    for (const name of ['pdfjs-dist', 'pdf-parse', 'officeparser']) assert(!availableDependencies.includes(name))
})

test('DOCX graph loader preserves the complete Mammoth paragraph text, blob details and custom metadata', async () => {
    const bytes = await documentBytes('docx')
    const Loader = c(docPath + 'Docx/Docx').nodeClass
    const data = 'data:application/octet-stream;base64,' + bytes.toString('base64') + ',filename:fixture.docx'
    const seen = []
    const output = await new Loader().init(
        {
            outputs: { output: 'document' },
            inputs: {
                docxFile: data,
                metadata: { tag: 'sample' },
                textSplitter: {
                    splitDocuments: async (docs) => {
                        seen.push(...docs)
                        return docs
                    }
                }
            }
        },
        '',
        {}
    )
    assert.equal(output.length, 1)
    assert.equal(seen.length, 1)
    assert.equal(output[0].pageContent, [question, 'Page 2', answer, ''].join('\n\n'))
    assert.deepEqual(output[0].metadata, { source: 'blob', blobType: '', tag: 'sample' })
})

test('DOCX adapter preserves path metadata and treats an empty document as zero chunks', async () => {
    const { DocxLoader } = c('./dist/src/docxLoader')
    const bytes = await documentBytes('docx')
    const folder = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'local-docx-'))
    const file = path.join(folder, 'fixture.docx')
    try {
        fs.writeFileSync(file, bytes)
        const docs = await new DocxLoader(file).load()
        assert.equal(docs.length, 1)
        assert.deepEqual(docs[0].metadata, { source: file })
        const zip = await Zip.loadAsync(bytes)
        const main = 'word/document.xml'
        zip.file(main, (await zip.file(main).async('string')).replace(/<w:body>.*<\/w:body>/s, '<w:body/>'))
        const empty = await zip.generateAsync({ type: 'nodebuffer' })
        assert.deepEqual(await new DocxLoader(new Blob([empty])).load(), [])
        await assert.rejects(new DocxLoader(new Blob(['invalid'])).load())
    } finally {
        fs.unlinkSync(file)
        fs.rmdirSync(folder)
    }
})
