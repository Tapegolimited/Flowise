// Keep this file as ESM when the rest of components compiles to CommonJS.
import { pathToFileURL } from 'node:url'
import { dirname, resolve, sep } from 'node:path'

async function read({ bytes, limits }) {
    // The entry is resolved by the parent from its pinned dependency, never from document data.
    const entry = process.argv[2]
    const { getDocument, version } = await import(pathToFileURL(entry).href)
    const assets = resolve(dirname(entry), '../..')
    const task = getDocument({
        data: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        disableFontFace: true,
        useWorkerFetch: false,
        useSystemFonts: false,
        useWasm: false,
        isEvalSupported: false,
        enableXfa: false,
        cMapUrl: resolve(assets, 'cmaps') + sep,
        cMapPacked: true,
        standardFontDataUrl: resolve(assets, 'standard_fonts') + sep,
        verbosity: 0
    })
    try {
        const pdf = await task.promise
        if (pdf.numPages > limits.pages) return { error: 'TOO_LARGE' }
        const pages = []
        let size = 0
        for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber++) {
            const page = await pdf.getPage(pageNumber)
            try {
                const stream = page.streamTextContent().getReader()
                let lastY
                const parts = []
                try {
                    for (;;) {
                        const { done, value } = await stream.read()
                        if (done) break
                        for (const item of value.items) {
                            if (typeof item.str !== 'string') continue
                            const y = item.transform[5]
                            const part = (lastY !== undefined && lastY !== y ? '\n' : '') + item.str
                            lastY = y
                            size += Buffer.byteLength(part)
                            if (size > limits.textBytes) return { error: 'TOO_LARGE' }
                            parts.push(part)
                        }
                    }
                } finally {
                    await stream.cancel().catch(() => {})
                }
                const text = parts.join('')
                if (text.trim()) {
                    if (pages.length) size += 2
                    if (size > limits.textBytes) return { error: 'TOO_LARGE' }
                    pages.push({ pageNumber, text })
                }
            } finally {
                page.cleanup()
            }
        }
        if (pages.length === 0) return { error: 'NO_TEXT' }
        const meta = await pdf.getMetadata().catch(() => null)
        const details = { totalPages: pdf.numPages, version, info: meta?.info, metadata: meta?.metadata?.getAll?.() }
        if (Buffer.byteLength(JSON.stringify(details)) > 65536) return { error: 'TOO_LARGE' }
        return { pages, pdf: details }
    } catch (e) {
        if (e.name === 'PasswordException') return { error: 'ENCRYPTED' }
        if (e.code === 'ERR_ACCESS_DENIED' || e.code === 'ERR_MODULE_NOT_FOUND') return { error: 'UNAVAILABLE' }
        return { error: 'CORRUPT' }
    } finally {
        await task.destroy()
    }
}

process.once('message', async (input) => {
    const result = await read(input).catch(() => ({ error: 'UNAVAILABLE' }))
    process.send(result, () => process.disconnect())
})
