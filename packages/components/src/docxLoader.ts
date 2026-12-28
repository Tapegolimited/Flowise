import { BufferLoader } from '@langchain/classic/document_loaders/fs/buffer'
import { Document } from '@langchain/core/documents'

// This is the single-document DOCX contract. OfficeParser's section-aware Word node is separate.
export class DocxLoader extends BufferLoader {
    async parse(raw: Buffer, metadata: Document['metadata']): Promise<Document[]> {
        const { extractRawText } = await import('mammoth')
        const { value } = await extractRawText({ buffer: raw })
        return value ? [new Document({ pageContent: value, metadata })] : []
    }
}
