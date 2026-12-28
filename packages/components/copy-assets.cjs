'use strict'
const fs = require('node:fs')
const path = require('node:path')
for (const source of [...fs.globSync('nodes/**/*.{jpg,png,svg}'), 'src/pdfWorker.mjs', 'notices/langchain-community.txt']) {
    const target = path.join('dist', source)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(source, target)
}
