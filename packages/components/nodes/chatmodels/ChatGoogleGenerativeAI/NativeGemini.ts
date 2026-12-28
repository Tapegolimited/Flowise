import { GoogleGenAI, type Content, type HttpOptions } from '@google/genai'
import type { GenerateContentRequest as Request, GenerationConfig, GenerateContentResponse, SafetySetting } from '@google/generative-ai'
import type { ChatGoogleParams } from '@langchain/google'

// The saved Flowise fields predate the new LangChain constructor. Keep the node contract explicit.
export type GoogleThinkingConfig = {
    includeThoughts?: boolean
    thinkingBudget?: number
    thinkingLevel?: 'THINKING_LEVEL_UNSPECIFIED' | 'LOW' | 'MEDIUM' | 'HIGH'
}
export type GoogleGenerativeAIChatInput = Pick<
    ChatGoogleParams,
    | 'apiKey'
    | 'apiVersion'
    | 'streaming'
    | 'streamUsage'
    | 'maxRetries'
    | 'cache'
    | 'metadata'
    | 'temperature'
    | 'maxOutputTokens'
    | 'topP'
    | 'topK'
    | 'stopSequences'
> & {
    model: string
    baseUrl?: string
    json?: boolean
    safetySettings?: SafetySetting[]
    thinkingConfig?: GoogleThinkingConfig
}

type Options = { signal?: AbortSignal; timeout?: number }
export function googleParams(fields: GoogleGenerativeAIChatInput): ChatGoogleParams {
    const model = fields.model.replace(/^models\//, '')
    const apiKey = fields.apiKey ?? process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY
    if (!apiKey) throw new Error('A Google API key is required')
    if (fields.maxOutputTokens && fields.maxOutputTokens < 0) throw new Error('Invalid maxOutputTokens')
    if (fields.temperature !== undefined && (fields.temperature < 0 || fields.temperature > 2)) throw new Error('Invalid temperature')
    if (fields.topP !== undefined && (fields.topP < 0 || fields.topP > 1)) throw new Error('Invalid topP')
    if (fields.topK !== undefined && fields.topK < 0) throw new Error('Invalid topK')
    const categories = (fields.safetySettings || []).map((setting) => setting.category)
    if (new Set(categories).size !== categories.length) throw new Error('Safety categories must be unique')
    return {
        apiKey,
        model,
        apiHandler: 'generateContent',
        vertexai: false,
        apiVersion: fields.apiVersion || 'v1beta',
        streaming: fields.streaming ?? false,
        streamUsage: fields.streamUsage,
        maxRetries: fields.maxRetries,
        cache: fields.cache,
        metadata: fields.metadata,
        temperature: fields.temperature,
        maxOutputTokens: fields.maxOutputTokens,
        topP: fields.topP,
        topK: fields.topK
    }
}

// Gemini Developer API accepts either plain contents or the complete generateContentRequest.
// Use the latter for a budget check. Sending both is invalid and plain contents omit tool and system tokens.
export class NativeGemini {
    readonly #sdk: GoogleGenAI
    readonly model: string
    readonly generationConfig: GenerationConfig
    readonly safetySettings: GoogleGenerativeAIChatInput['safetySettings']
    constructor(fields: GoogleGenerativeAIChatInput, params: ChatGoogleParams) {
        this.model = 'models/' + params.model
        this.safetySettings = fields.safetySettings
        // Match the previous adapter for stored 2.5 Flash requests with a zero budget.
        const thinking = { ...fields.thinkingConfig }
        if (params.model === 'gemini-2.5-flash' && thinking.thinkingBudget === 0) delete thinking.thinkingBudget
        this.generationConfig = {
            stopSequences: fields.stopSequences ?? [],
            maxOutputTokens: fields.maxOutputTokens,
            temperature: fields.temperature,
            topP: fields.topP,
            topK: fields.topK,
            ...(fields.json ? { responseMimeType: 'application/json' } : {}),
            ...(Object.keys(thinking).length ? { thinkingConfig: thinking } : {})
        }
        this.#sdk = new GoogleGenAI({
            apiKey: params.apiKey,
            vertexai: false,
            httpOptions: {
                apiVersion: params.apiVersion,
                ...(fields.baseUrl ? { baseUrl: fields.baseUrl } : {}),
                retryOptions: { attempts: 1 }
            }
        })
    }
    async countTokens({ generateContentRequest }: { generateContentRequest: Request }, options: Options) {
        const httpOptions: HttpOptions = {
            timeout: options.timeout,
            extraBody: { contents: undefined, generateContentRequest: { model: this.model, ...generateContentRequest } }
        }
        const { totalTokens } = await this.#sdk.models.countTokens({
            model: this.model,
            contents: generateContentRequest.contents as Content[],
            config: { httpOptions, abortSignal: options.signal }
        })
        return { totalTokens: totalTokens ?? Number.NaN }
    }

    private args(request: Request, options: Options) {
        // Serialize only the approved fields. The SDK must not autonomously call tools
        // or recalculate defaults after the token count.
        const { contents, generationConfig, systemInstruction, tools, toolConfig, cachedContent } = request
        const extraBody = {
            contents,
            generationConfig,
            systemInstruction,
            tools,
            toolConfig,
            cachedContent,
            safetySettings: 'safetySettings' in request ? request.safetySettings : this.safetySettings
        }
        return {
            model: this.model,
            contents: contents as Content[],
            config: { httpOptions: { extraBody }, abortSignal: options.signal, automaticFunctionCalling: { disable: true } }
        }
    }
    async generateContent(request: Request, options: Options) {
        return { response: (await this.#sdk.models.generateContent(this.args(request, options))) as GenerateContentResponse }
    }
    async generateContentStream(request: Request, options: Options) {
        return {
            stream: (await this.#sdk.models.generateContentStream(this.args(request, options))) as AsyncIterable<GenerateContentResponse>
        }
    }
}
