import { NextFunction, Request, Response } from 'express'
import { PdfError } from 'flowise-components'
import { StatusCodes } from 'http-status-codes'
import { InternalFlowiseError } from '../../errors/internalFlowiseError'

// we need eslint because we have to pass next arg for the error middleware
// eslint-disable-next-line
async function errorHandlerMiddleware(err: InternalFlowiseError, req: Request, res: Response, next: NextFunction) {
    const statusCode = err.statusCode || StatusCodes.INTERNAL_SERVER_ERROR
    // Only expose typed extraction guidance with a fixed message, never parser internals.
    if (err instanceof InternalFlowiseError && err.pdfCode) {
        if (res.headersSent || res.writableEnded || res.destroyed) return
        if (err.pdfCode === 'BUSY') res.setHeader('Retry-After', '5')
        res.status(statusCode).json({ statusCode, success: false, code: err.pdfCode, message: new PdfError(err.pdfCode).message })
        return
    }
    if (process.env.FLOWISE_ORIGIN_POLICY_FILE !== undefined) {
        if (res.headersSent || res.writableEnded || res.destroyed) return
        const safe = Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599 ? statusCode : 500
        res.status(safe).json({ statusCode: safe, success: false, message: safe >= 500 ? 'Service unavailable' : 'Request denied' })
        return
    }
    if (err.message.includes('401 Incorrect API key provided'))
        err.message = '401 Unauthorized – check your API key and ensure it has access to the requested model.'
    let displayedError = {
        statusCode,
        success: false,
        message: err.message,
        // Provide error stack trace only in development
        stack: process.env.NODE_ENV === 'development' ? err.stack : {}
    }

    if (!req.body || !req.body.streaming || req.body.streaming === 'false') {
        res.setHeader('Content-Type', 'application/json')
        res.status(displayedError.statusCode).json(displayedError)
    }
}

export default errorHandlerMiddleware
