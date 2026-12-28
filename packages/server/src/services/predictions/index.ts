import { Request } from 'express'
import { StatusCodes } from 'http-status-codes'
import { utilBuildChatflow } from '../../utils/buildChatflow'
import { ChatType } from '../../Interface'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'
import { getErrorMessage } from '../../errors/utils'

const buildChatflow = async (req: Request, chatType?: ChatType, startStream?: () => void) => {
    try {
        const dbResponse = await utilBuildChatflow(req, false, chatType, startStream)
        return dbResponse
    } catch (error) {
        if (process.env.FLOWISE_ORIGIN_POLICY_FILE !== undefined && error instanceof InternalFlowiseError) throw error
        throw new InternalFlowiseError(
            StatusCodes.INTERNAL_SERVER_ERROR,
            `Error: predictionsServices.buildChatflow - ${getErrorMessage(error)}`
        )
    }
}

export default {
    buildChatflow
}
