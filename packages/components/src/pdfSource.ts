import { createReadStream } from 'node:fs'
import { Readable } from 'node:stream'
import type { ReadableStream } from 'node:stream/web'
import { BaseDocumentLoader } from '@langchain/core/document_loaders/base'
import { checkPdfSize, loadPdf, PdfError, PDF_LIMITS, PdfOptions } from './pdfLoader'

// Content-Length is only an early rejection hint. Count the bytes actually delivered, including decompressed responses.
export async function readPdfStream(body: Readable, length?: number, signal?: AbortSignal): Promise<Buffer> {
    let expired = false
    const abort = () => body.destroy()
    const timer = setTimeout(() => {
        expired = true
        abort()
    }, PDF_LIMITS.timeoutMs)
    const check = () => {
        if (signal?.aborted) throw new PdfError('ABORTED')
        if (expired) throw new PdfError('TIMEOUT')
    }
    try {
        signal?.addEventListener('abort', abort, { once: true })
        check()
        if (length !== undefined) checkPdfSize(length)
        const chunks: Uint8Array[] = []
        let size = 0
        for await (const chunk of body) {
            check()
            if (!(chunk instanceof Uint8Array)) throw new PdfError('INVALID_TYPE')
            size += chunk.byteLength
            checkPdfSize(size)
            chunks.push(chunk)
        }
        check()
        return Buffer.concat(chunks, size)
    } catch (error) {
        check()
        if (error instanceof PdfError) throw error
        throw new PdfError('UNAVAILABLE')
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        body.destroy()
    }
}

export async function readPdfResponse(response: Response, signal?: AbortSignal) {
    if (!response.body) throw new PdfError('UNAVAILABLE')
    const length = response.headers.get('content-length')
    return readPdfStream(
        Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
        length === null ? undefined : Number(length),
        signal
    )
}

export class PdfPathLoader extends BaseDocumentLoader {
    constructor(private readonly file: string, private readonly options: PdfOptions) {
        super()
    }

    async load() {
        const bytes = await readPdfStream(createReadStream(this.file), undefined, this.options.signal)
        return loadPdf(bytes, { ...this.options, sourceRef: this.options.sourceRef || this.file })
    }
}
