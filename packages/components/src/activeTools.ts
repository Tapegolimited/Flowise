// Tool identities and descriptions from LangChain, Inc. (MIT). See notices/langchain-community.txt.
import { Tool, type ToolRunnableConfig } from '@langchain/core/tools'
import type { CallbackManagerForToolRun } from '@langchain/core/callbacks/manager'
import Mexp from 'math-expression-evaluator'
import axios from 'axios'

const maxBytes = 256 * 1024
const maxWaitMs = 15_000

// Destinations are constants below. Inputs never select a host, request header or redirect.
async function requestText(provider: string, send: (signal: AbortSignal) => Promise<Response>, parent?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(maxWaitMs)
    const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
    try {
        signal.throwIfAborted()
        const response = await send(signal)
        const reader = response.body?.getReader()
        try {
            if (!response.ok) throw new Error()
            if (Number(response.headers.get('content-length')) > maxBytes) throw new Error()
            if (!reader) return ''
            const parts: Uint8Array[] = []
            let total = 0
            for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                total += value.byteLength
                if (total > maxBytes) throw new Error()
                if (value.byteLength) parts.push(value)
            }
            return Buffer.concat(parts, total).toString('utf8')
        } catch (err) {
            void reader?.cancel().catch(() => {})
            throw err
        } finally {
            reader?.releaseLock()
        }
    } catch {
        // Neither the URL (which can include an app ID) nor provider text belongs in an error.
        if (parent?.aborted) throw new DOMException('Tool request cancelled', 'AbortError')
        throw new Error(provider + (timeout.aborted ? ' request timed out' : ' request failed'))
    }
}

export class Calculator extends Tool {
    static lc_name() {
        return 'Calculator'
    }
    get lc_namespace() {
        return super.lc_namespace.concat('calculator')
    }
    name = 'calculator'
    description =
        'Useful for getting the result of a math expression. The input to this tool should be a valid mathematical expression that could be executed by a simple calculator.'

    async _call(input: string) {
        try {
            const parser = new Mexp()
            return String(parser.postfixEval(parser.toPostfix(parser.lex(input))))
        } catch {
            return "I don't know how to do that."
        }
    }
}

export class Serper extends Tool {
    static lc_name() {
        return 'Serper'
    }
    name = 'search'
    description = 'a search engine. useful for when you need to answer questions about current events. input should be a search query.'
    readonly #apiKey: string

    constructor(apiKey = process.env.SERPER_API_KEY) {
        super()
        if (!apiKey) throw new Error('Serper API key not set')
        this.#apiKey = apiKey
    }

    async _call(input: string, _manager?: CallbackManagerForToolRun, config?: ToolRunnableConfig) {
        const text = await requestText(
            'Serper',
            (signal) =>
                fetch('https://google.serper.dev/search', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', 'X-API-KEY': this.#apiKey },
                    body: JSON.stringify({ q: input }),
                    signal,
                    redirect: 'error'
                }),
            config?.signal
        )
        try {
            const { answerBox, sportsResults, knowledgeGraph, organic } = JSON.parse(text)
            return (
                answerBox?.answer ||
                answerBox?.snippet ||
                answerBox?.snippet_highlighted_words?.[0] ||
                sportsResults?.game_spotlight ||
                knowledgeGraph?.description ||
                organic?.[0]?.snippet ||
                'No good search result found'
            )
        } catch {
            throw new Error('Invalid Serper response')
        }
    }
}

export class WolframAlphaTool extends Tool {
    static lc_name() {
        return 'WolframAlphaTool'
    }
    name = 'wolfram_alpha'
    description =
        'A wrapper around Wolfram Alpha. Useful for when you need to answer questions about Math, Science, Technology, Culture, Society and Everyday Life. Input should be a search query.'
    readonly #appId: string

    constructor({ appid }: { appid: string }) {
        super()
        if (!appid) throw new Error('Wolfram Alpha app ID not set')
        this.#appId = appid
    }

    async _call(input: string, _manager?: CallbackManagerForToolRun, config?: ToolRunnableConfig) {
        return requestText(
            'Wolfram Alpha',
            async (signal) => {
                const response = await axios.get<ReadableStream<Uint8Array>>('https://www.wolframalpha.com/api/v1/llm-api', {
                    params: new URLSearchParams({ appid: this.#appId, input }),
                    adapter: 'fetch',
                    fetchOptions: { redirect: 'error' },
                    signal,
                    responseType: 'stream',
                    validateStatus: () => true
                })
                const length = response.headers['content-length']
                return new Response(response.data, {
                    status: response.status,
                    headers: length === undefined ? {} : { 'content-length': String(length) }
                })
            },
            config?.signal
        )
    }
}
