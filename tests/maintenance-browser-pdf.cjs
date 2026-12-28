'use strict'
// Only the disconnected, unprivileged test container, on a constant inline page.
const { test } = require('node:test')
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const c = createRequire(require.resolve('../packages/components/package.json'))

test('Alpine Chromium paints non-ASCII text and the built adapter reads the resulting single-page PDF', { timeout: 60000 }, async () => {
    assert.equal(process.env.TT_BROWSER_RENDER, '1')
    assert.equal(process.platform, 'linux')
    assert.equal(process.getuid(), 1000)
    const families = execFileSync('fc-list', [':', 'family'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean)
    assert.ok(families.length > 0)
    const browser = await c('puppeteer').launch({
        executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
        headless: true,
        timeout: 30000,
        args: [
            '--disable-background-networking',
            '--disable-component-update',
            '--no-first-run',
            '--no-default-browser-check',
            '--no-sandbox',
            '--disable-dev-shm-usage'
        ]
    })
    try {
        const page = await browser.newPage()
        await page.setOfflineMode(true)
        const expected = 'Résumé π 3.14 × 2'
        await page.setContent('<meta charset="utf-8"><main style="font: 22px sans-serif">' + expected + '</main>')
        const painted = await page.evaluate(async () => {
            await document.fonts.ready
            const ctx = document.createElement('canvas').getContext('2d')
            ctx.font = '22px sans-serif'
            ctx.fillText(document.querySelector('main').textContent, 2, 25)
            return ctx.getImageData(0, 0, 300, 45).data.filter((v, i) => i % 4 === 3 && v > 0).length
        })
        assert.ok(painted > 100)
        const pdf = await page.pdf({ format: 'A4', printBackground: true })
        const docs = await c('./dist/src/pdfLoader').loadPdf(Buffer.from(pdf), { sourceRef: 'fixture.pdf' })
        assert.equal(docs.length, 1)
        assert.equal(docs[0].metadata.loc.pageNumber, 1)
        assert.equal(docs[0].metadata.pdf.totalPages, 1)
        assert.equal(docs[0].metadata.pdf.version, '6.5.438')
        assert.equal(docs[0].pageContent.replace(/\s+/g, ' ').trim(), expected)
        console.log('BROWSER_PDF', JSON.stringify({ arch: process.arch, families: new Set(families).size, painted, bytes: pdf.length }))
    } finally {
        await browser.close()
    }
})
