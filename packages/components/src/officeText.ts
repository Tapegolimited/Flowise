import { OfficeParser } from 'officeparser'

/** Only the two Office Open XML entry points. PDFs belong to the dedicated PDF worker. */
export async function officeText(raw: Buffer, fileType: 'docx' | 'pptx'): Promise<string> {
    try {
        if (raw.length < 4 || raw.readUInt32LE(0) !== 0x04034b50) throw new Error()
        const ast = await OfficeParser.parseOffice(raw, {
            fileType,
            ocr: false,
            extractAttachments: false,
            decompressionLimits: {
                maxUncompressedBytes: 64 * 1024 * 1024,
                maxZipEntries: 4096,
                maxTableCells: 100000,
                maxXmlElements: 300000,
                maxRepeatedContent: 1024 * 1024
            }
        })
        if (ast.type !== fileType || ast.warnings.length) throw new Error()
        const text = (await ast.to('text')).value
        if (!text.trim() || Buffer.byteLength(text) > 1024 * 1024) throw new Error()
        return text
    } catch {
        throw new Error(
            'Unable to extract text from this ' + fileType.toUpperCase() + ' file. Check the format and try a smaller, unlocked copy.'
        )
    }
}
