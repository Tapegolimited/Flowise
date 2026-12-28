'use strict'
const fs = require('node:fs')
const path = require('node:path')
const folder = path.join('dist', 'enterprise', 'emails')
fs.mkdirSync(folder, { recursive: true })
for (const source of fs.globSync('src/enterprise/emails/*.hbs')) fs.copyFileSync(source, path.join(folder, path.basename(source)))
