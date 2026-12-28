import { Request } from 'express'
import { PdfError } from 'flowise-components'
import { StatusCodes } from 'http-status-codes'
import { createFileAttachment } from '../../utils/createAttachment'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { getErrorMessage } from '../../errors/utils'

const createAttachment = async (req: Request) => {
    try {
        return await createFileAttachment(req)
    } catch (error) {
        if (error instanceof InternalFlowiseError) throw error
        if (error instanceof PdfError) {
            const code = {
                TOO_LARGE: StatusCodes.REQUEST_TOO_LONG,
                ABORTED: StatusCodes.REQUEST_TIMEOUT,
                BUSY: StatusCodes.SERVICE_UNAVAILABLE,
                UNAVAILABLE: StatusCodes.SERVICE_UNAVAILABLE,
                TIMEOUT: StatusCodes.REQUEST_TIMEOUT
            }
            throw new InternalFlowiseError(code[error.code as keyof typeof code] || StatusCodes.BAD_REQUEST, error.message, error.code)
        }
        throw new InternalFlowiseError(
            StatusCodes.INTERNAL_SERVER_ERROR,
            `Error: attachmentService.createAttachment - ${getErrorMessage(error)}`
        )
    }
}

export default {
    createAttachment
}
