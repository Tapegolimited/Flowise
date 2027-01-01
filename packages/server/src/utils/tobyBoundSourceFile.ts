import { createHash } from 'node:crypto'
import { IFileUpload, addArrayFilesToStorage, getFileFromStorage, loadPdf, validateMimeTypeAndExtensionMatch } from 'flowise-components'
import { InternalFlowiseError } from '../errors/internalFlowiseError'
import { StatusCodes } from 'http-status-codes'

const readingSourceName = 'reading-material-context.md'
const sourceNames = ['marked-test-result.txt', 'learning-material-and-mcq.txt', readingSourceName]
const textbookName = /^tt-hub-([1-9][0-9]{0,8})-([a-f0-9]{12})\.pdf$/
const pdfPrefix = 'data:application/pdf;base64,'
const pdfLimit = 5 * 1024 * 1024

interface BoundInput {
    overrideConfig?: { ttBoundSourceUploads?: unknown; ttReadingPdf?: unknown }
    uploads?: IFileUpload[]
}

interface BoundReadingPdf {
    upload: IFileUpload
    digest: string
    bytes: Buffer
}

/** Server opt-in only. Native/browser full-file uploads keep their existing protocol. */
export const getTobyBoundSourceUpload = (input: BoundInput): IFileUpload | undefined => {
    if (input.overrideConfig?.ttBoundSourceUploads !== true) return undefined
    const sources = (input.uploads ?? []).filter((upload) => sourceNames.includes(upload.name))
    if (sources.length !== 1) throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid bound source upload')
    return sources[0]
}

function invalidPdf(): never {
    throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid bound reading PDF')
}

/** A PDF may accompany the server-owned reader notes only. Validate before processing any upload. */
export function getTobyBoundReadingPdf(input: BoundInput, source: IFileUpload | undefined): BoundReadingPdf | undefined {
    const binding = input.overrideConfig?.ttReadingPdf
    const uploads = input.uploads ?? []
    if (binding === undefined) {
        if (source && uploads.some((file) => textbookName.test(file.name))) invalidPdf()
        return undefined
    }
    if (
        input.overrideConfig?.ttBoundSourceUploads !== true ||
        source?.name !== readingSourceName ||
        !binding ||
        typeof binding !== 'object' ||
        Array.isArray(binding) ||
        Object.keys(binding).sort().join(',') !== 'bytes,name,sha256' ||
        uploads.length > 5
    )
        invalidPdf()
    const { name, sha256, bytes } = binding as Record<string, unknown>
    if (
        typeof name !== 'string' ||
        typeof sha256 !== 'string' ||
        !/^[0-9a-f]{64}$/.test(sha256) ||
        textbookName.exec(name)?.[2] !== sha256.slice(0, 12) ||
        typeof bytes !== 'number' ||
        !Number.isSafeInteger(bytes) ||
        bytes < 5 ||
        bytes > pdfLimit
    )
        invalidPdf()
    const candidates = uploads.filter((file) => file.name === name)
    if (candidates.length !== 1 || new Set(uploads.map((file) => file.name)).size !== uploads.length) invalidPdf()
    const upload = candidates[0]
    for (const file of uploads) {
        if (file === source || file === upload) continue
        if (
            file.type !== 'file' ||
            file.mime !== 'image/jpeg' ||
            !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}\.jpe?g$/i.test(file.name) ||
            typeof file.data !== 'string' ||
            !file.data.startsWith('data:image/jpeg;base64,')
        )
            invalidPdf()
    }
    if (
        upload.type !== 'file' ||
        upload.mime !== 'application/pdf' ||
        typeof upload.data !== 'string' ||
        !upload.data.startsWith(pdfPrefix) ||
        upload.data.length !== pdfPrefix.length + 4 * Math.ceil(bytes / 3)
    )
        invalidPdf()
    const encoded = upload.data.slice(pdfPrefix.length)
    const raw = Buffer.from(encoded, 'base64')
    if (
        raw.length !== bytes ||
        raw.toString('base64') !== encoded ||
        !raw.subarray(0, 5).equals(Buffer.from('%PDF-')) ||
        createHash('sha256').update(raw).digest('hex') !== sha256
    )
        invalidPdf()
    validateMimeTypeAndExtensionMatch(name, upload.mime)
    decodeTobyBoundSourceUpload(source)
    return { upload, bytes: raw, digest: sha256 }
}

/** Parse before committing the PDF. Only selectable, page-labelled text enters the prompt. */
export async function prepareTobyBoundReadingPdf(
    pdf: BoundReadingPdf,
    runtime: { orgId: string; chatflowid: string; chatId: string; updateUsage: (size: number) => Promise<void> | void }
): Promise<{ upload: IFileUpload; content: string }> {
    const documents = await loadPdf(pdf.bytes, { usage: 'perPage', sourceRef: pdf.upload.name })
    if (!documents.length) invalidPdf()
    const pages = documents.map((doc, index) => {
        const page = doc.metadata?.loc?.pageNumber
        if (
            page !== index + 1 ||
            doc.metadata?.pdf?.totalPages !== documents.length ||
            !doc.pageContent?.trim() ||
            doc.pageContent.includes('\0')
        )
            invalidPdf()
        return `Page ${page}\n${doc.pageContent}`
    })
    const name = `tt-hub-${pdf.upload.name.split('-')[2]}-${pdf.digest}.pdf`
    const scope = [runtime.orgId, runtime.chatflowid, runtime.chatId]
    const names: string[] = []
    const stored = await addArrayFilesToStorage('application/pdf', pdf.bytes, name, names, ...scope)
    await runtime.updateUsage(stored.totalSize)
    if (names.length !== 1 || names[0] !== name || !(await getFileFromStorage(name, ...scope)).equals(pdf.bytes)) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Bound PDF readback changed')
    }
    return {
        upload: { type: 'stored-file:full', name, mime: 'application/pdf' },
        content: `<doc name='${pdf.upload.name}'>${pages.join('\n\n')}</doc>\n\n`
    }
}

export const decodeTobyBoundSourceUpload = (upload: IFileUpload): Buffer => {
    // The protected reader sends extracted Markdown, matching native file:full.
    // Its exact name is a protocol identifier; native text storage uses .txt.
    if (upload.name === readingSourceName) {
        if (upload.type !== 'file:full' || upload.mime !== 'text/plain' || typeof upload.data !== 'string') {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid bound source upload')
        }
        if (Buffer.byteLength(upload.data, 'utf8') > 196608) {
            throw new InternalFlowiseError(StatusCodes.REQUEST_TOO_LONG, 'Bound source upload exceeds budget')
        }
        const bytes = Buffer.from(upload.data, 'utf8')
        const header = /^# ([^\r\n]+)\n\n## Source and trust\n/.exec(upload.data)
        if (bytes.toString('utf8') !== upload.data || bytes.includes(0) || !header || Buffer.byteLength(header[1], 'utf8') > 400) {
            throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid bound source upload')
        }
        validateMimeTypeAndExtensionMatch('reading-material-context.txt', upload.mime)
        return bytes
    }
    const prefix = 'data:text/plain;base64,'
    if (
        !sourceNames.includes(upload.name) ||
        upload.type !== 'file:full' ||
        upload.mime !== 'text/plain' ||
        typeof upload.data !== 'string' ||
        !upload.data.startsWith(prefix)
    ) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid bound source upload')
    }
    const encoded = upload.data.slice(prefix.length)
    // Matches WordPress's existing maximum source-pack bound; never truncate.
    if (encoded.length > 4 * Math.ceil(196608 / 3)) {
        throw new InternalFlowiseError(StatusCodes.REQUEST_TOO_LONG, 'Bound source upload exceeds budget')
    }
    const bytes = Buffer.from(encoded, 'base64')
    if (
        bytes.length === 0 ||
        bytes.toString('base64') !== encoded ||
        !Buffer.from(bytes.toString('utf8'), 'utf8').equals(bytes) ||
        bytes.includes(0) ||
        !bytes.toString('utf8').startsWith('TOBY SOURCE PACK\n')
    ) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Invalid bound source upload')
    }
    validateMimeTypeAndExtensionMatch(upload.name, upload.mime)
    return bytes
}

/** Native storage and File loader own both first-turn extraction and later history. */
export const prepareTobyBoundSourceUpload = async (
    upload: IFileUpload,
    runtime: {
        orgId: string
        chatflowid: string
        chatId: string
        fileLoaderPath: string
        updateUsage: (size: number) => Promise<void> | void
    }
): Promise<{ upload: IFileUpload; content: string }> => {
    const bytes = decodeTobyBoundSourceUpload(upload)
    // Versioned names cannot overwrite an earlier attachment in the same session.
    const stem = upload.name === readingSourceName ? 'reading-material-context' : upload.name.slice(0, -4)
    const name = `${stem}-${createHash('sha256').update(bytes).digest('hex')}.txt`
    const names: string[] = []
    const stored = await addArrayFilesToStorage('text/plain', bytes, name, names, runtime.orgId, runtime.chatflowid, runtime.chatId)
    await runtime.updateUsage(stored.totalSize)
    const loaderModule = await import(runtime.fileLoaderPath)
    const loader = new loaderModule.nodeClass()
    const documents: { pageContent: string }[] = await loader.init(
        { inputs: { txtFile: stored.path }, outputs: { output: 'document' } },
        '',
        { retrieveAttachmentChatId: true, orgId: runtime.orgId, chatflowid: runtime.chatflowid, chatId: runtime.chatId }
    )
    const text = documents.map((document) => document.pageContent).join('\n')
    if (text !== bytes.toString('utf8') || names.length !== 1 || names[0] !== name) {
        throw new InternalFlowiseError(StatusCodes.BAD_REQUEST, 'Bound source readback changed')
    }
    return { upload: { type: 'stored-file:full', name, mime: 'text/plain' }, content: `<doc name='${upload.name}'>${text}</doc>\n\n` }
}
