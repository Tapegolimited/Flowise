import { fork, ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs'
import path from 'node:path'
import { Document } from '@langchain/core/documents'

// These ceilings apply to raw PDFs. The authenticated client and route may impose lower limits.
export const PDF_LIMITS = Object.freeze({ bytes: 5 * 1024 * 1024, pages: 100, textBytes: 1024 * 1024, timeoutMs: 20000 })
const MAX_WORKERS = 2
let activeWorkers = 0

const errors = {
    INVALID_TYPE: 'Choose a valid PDF file.',
    BAD_OPTIONS: 'The PDF import settings are invalid.',
    TOO_LARGE: 'This PDF exceeds the supported size, page or text limit. Please split the file.',
    ENCRYPTED: 'Password-protected PDFs are not supported. Upload an unlocked copy.',
    NO_TEXT: 'No selectable text was found. Upload a text PDF or paste the text.',
    CORRUPT: 'This PDF could not be read. Check the file and try again.',
    TIMEOUT: 'PDF extraction timed out. Try a smaller file.',
    ABORTED: 'PDF extraction cancelled.',
    BUSY: 'PDF extraction is busy. Please try again shortly.',
    UNAVAILABLE: 'PDF extraction is temporarily unavailable. Please paste the text or try again.'
}
export class PdfError extends Error {
    constructor(public readonly code: keyof typeof errors) {
        super(errors[code])
        this.name = 'PdfError'
    }
}
export interface PdfOptions {
    usage?: string
    legacyBuild?: boolean | string
    sourceRef?: string
    signal?: AbortSignal
    limits?: Partial<Record<keyof typeof PDF_LIMITS, number>>
}
interface Result {
    error?: keyof typeof errors
    pages: { pageNumber: number; text: string }[]
    pdf: { totalPages: number; version: string; info?: object; metadata?: object }
}

export function checkPdfSize(size: number) {
    if (!Number.isSafeInteger(size) || size < 0) throw new PdfError('INVALID_TYPE')
    if (size > PDF_LIMITS.bytes) throw new PdfError('TOO_LARGE')
}

export function decodePdfData(payload: string) {
    // Reject before allocating a decoded buffer. An extra quantum can exceed the cap by one byte.
    if (payload.length > Math.ceil(PDF_LIMITS.bytes / 3) * 4) throw new PdfError('TOO_LARGE')
    const bytes = Buffer.from(payload, 'base64')
    checkPdfSize(bytes.length)
    return bytes
}

function normalise(options: PdfOptions) {
    const { usage = 'perPage', legacyBuild = false, signal, limits = {} } = options
    if (!['perFile', 'perPage'].includes(usage) || ![true, false, 'false', 'true'].includes(legacyBuild)) throw new PdfError('BAD_OPTIONS')
    if (signal && (typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
        throw new PdfError('BAD_OPTIONS')
    }
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) throw new PdfError('BAD_OPTIONS')
    for (const [key, value] of Object.entries(limits)) {
        if (
            !Object.prototype.hasOwnProperty.call(PDF_LIMITS, key) ||
            !Number.isSafeInteger(value) ||
            value < 1 ||
            value > PDF_LIMITS[key as keyof typeof PDF_LIMITS]
        ) {
            throw new PdfError('BAD_OPTIONS')
        }
    }
    return { usage, signal, limits: { ...PDF_LIMITS, ...limits } }
}

// A fresh process allows the parent to stop a CPU-bound parse. A Promise timeout alone cannot do that.
async function parse(bytes: Uint8Array, options: ReturnType<typeof normalise>): Promise<Result> {
    const { limits, signal } = options
    if (signal?.aborted) throw new PdfError('ABORTED')
    if (activeWorkers >= MAX_WORKERS) throw new PdfError('BUSY')
    activeWorkers++
    try {
        const entry = require.resolve('pdfjs-dist/legacy/build/pdf.mjs')
        const deps = entry.slice(0, entry.indexOf(path.sep + 'node_modules' + path.sep) + 1) + 'node_modules'
        const worker = path.resolve(__dirname, 'pdfWorker.mjs')
        const child = fork(worker, [entry], {
            env: { LANG: 'C.UTF-8', RAYON_NUM_THREADS: '1' },
            execArgv: [
                '--permission',
                '--allow-addons',
                '--allow-fs-read=' + worker,
                '--allow-fs-read=' + deps,
                '--disallow-code-generation-from-strings',
                '--max-old-space-size=160',
                '--max-semi-space-size=4'
            ],
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc']
        })
        return await collect(child, bytes, limits, signal)
    } catch (error) {
        if (error instanceof PdfError) throw error
        throw new PdfError('UNAVAILABLE')
    } finally {
        activeWorkers--
    }
}

function collect(child: ChildProcess, bytes: Uint8Array, limits: ReturnType<typeof normalise>['limits'], signal?: AbortSignal) {
    return new Promise<Result>((resolve, reject) => {
        let settled = false
        let output: Result | undefined
        let error: PdfError | undefined
        const abort = () => finish(new PdfError('ABORTED'))
        const timeout = setTimeout(() => finish(new PdfError('TIMEOUT')), limits.timeoutMs)
        // V8 heap limits exclude external/native memory. Monitor total Linux RSS as well.
        const memory =
            process.platform === 'linux'
                ? setInterval(() => {
                      if (settled || !child.pid) return
                      readFile('/proc/' + child.pid + '/status', 'utf8', (err, body) => {
                          if (!err && Number(body.match(/VmRSS:\s+(\d+)/)?.[1]) > 256 * 1024) finish(new PdfError('TOO_LARGE'))
                      })
                  }, 50)
                : undefined
        function finish(failure?: PdfError, result?: Result) {
            if (settled) return
            settled = true
            error = failure
            output = result
            clearTimeout(timeout)
            clearInterval(memory)
            signal?.removeEventListener('abort', abort)
            if (child.pid && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        }
        child.once('close', () => {
            if (!settled) finish(new PdfError('UNAVAILABLE'))
            if (output && !error) resolve(output)
            else reject(error || new PdfError('UNAVAILABLE'))
        })
        child.on('error', () => finish(new PdfError('UNAVAILABLE')))
        child.once('message', (result: Result) => {
            if (result?.error && Object.prototype.hasOwnProperty.call(errors, result.error)) return finish(new PdfError(result.error))
            if (!result?.pages?.length || !result.pdf) return finish(new PdfError('UNAVAILABLE'))
            finish(undefined, result)
        })
        signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) return abort()
        try {
            child.send({ bytes, limits }, (err) => {
                if (err) finish(new PdfError('UNAVAILABLE'))
            })
        } catch {
            finish(new PdfError('UNAVAILABLE'))
        }
    })
}

export async function loadPdf(bytes: Uint8Array, options: PdfOptions = {}): Promise<Document[]> {
    const config = normalise(options)
    if (!ArrayBuffer.isView(bytes) || Object.prototype.toString.call(bytes) !== '[object Uint8Array]') throw new PdfError('INVALID_TYPE')
    if (bytes.byteLength > config.limits.bytes) throw new PdfError('TOO_LARGE')
    if (!Buffer.from(bytes.subarray(0, 1024)).includes('%PDF-')) throw new PdfError('INVALID_TYPE')
    const { pdf, pages } = await parse(bytes, config)
    const metadata = { source: options.sourceRef || 'blob', blobType: '', pdf }
    if (config.usage === 'perFile') {
        return [new Document({ pageContent: pages.map((p) => p.text).join('\n\n'), metadata })]
    }
    return pages.map(({ text, pageNumber }) => new Document({ pageContent: text, metadata: { ...metadata, loc: { pageNumber } } }))
}
