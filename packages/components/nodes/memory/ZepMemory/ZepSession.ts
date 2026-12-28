import { Memory, Message, NotFoundError, ZepClient } from '@getzep/zep-js'
import { BaseChatMemory, BaseChatMemoryInput } from '@langchain/classic/memory'
import { getInputValue, getOutputValue, InputValues, MemoryVariables, OutputValues } from '@langchain/core/memory'
import { AIMessage, BaseMessage, ChatMessage, getBufferString, HumanMessage, SystemMessage } from '@langchain/core/messages'
import { normalizeZepMemoryMessages } from './ZepMemoryMessages'

export interface ZepMemoryInput extends BaseChatMemoryInput {
    baseURL: string
    apiKey?: string
    memoryKey?: string
    humanPrefix?: string
    aiPrefix?: string
    sessionId?: string
    k?: number
}

function unavailable() {
    return Object.assign(new Error('Conversation memory is unavailable.'), { code: 'ZEP_UNAVAILABLE' })
}

// Share the transport only. A rejected initialization can be tried on the next
// operation. Never automatically retry a turn or expose the SDK error or key.
function transport(baseURL: string, apiKey?: string) {
    let connection: Promise<ZepClient> | undefined
    return async function operate<T>(request: (client: ZepClient) => Promise<T>, missing?: () => T): Promise<T> {
        let active: Promise<ZepClient> | undefined
        try {
            active = connection ??= ZepClient.init(baseURL, apiKey)
            const client = await active
            try {
                return await request(client)
            } catch (error) {
                if (missing && error instanceof NotFoundError) return missing()
                throw error
            }
        } catch {
            if (connection === active) connection = undefined
            throw unavailable()
        }
    }
}

/** v1 transport for the existing Zep node. Caller authentication is upstream.
 * Resolve the session on each invocation before awaiting the shared client.
 * The configured fallback and in-process BaseChatMemory stay free of overrides.
 */
export class ZepMemory extends BaseChatMemory {
    readonly sessionId: string
    readonly memoryKey: string
    readonly humanPrefix: string
    readonly aiPrefix: string
    readonly lastN: number
    private readonly operate: ReturnType<typeof transport>

    constructor(fields: ZepMemoryInput) {
        super({ returnMessages: fields.returnMessages ?? false, inputKey: fields.inputKey, outputKey: fields.outputKey })
        this.sessionId = fields.sessionId ?? ''
        this.memoryKey = fields.memoryKey ?? 'history'
        this.humanPrefix = fields.humanPrefix ?? 'Human'
        this.aiPrefix = fields.aiPrefix ?? 'AI'
        this.lastN = fields.k ?? 10
        if (!Number.isSafeInteger(this.lastN) || this.lastN < 1 || this.lastN > 100) {
            throw Object.assign(new Error('Invalid conversation memory window.'), { code: 'ZEP_WINDOW' })
        }
        this.operate = transport(fields.baseURL, fields.apiKey)
    }

    get memoryKeys(): string[] {
        return [this.memoryKey]
    }

    private resolveSession(override: string) {
        const id = override === '' ? this.sessionId : override
        if (typeof id !== 'string' || !id || id.length > 512 || id === '.' || id === '..' || /[/\\?#%\x00-\x20\x7f]/.test(id)) {
            throw Object.assign(new Error('Invalid conversation scope.'), { code: 'ZEP_SCOPE' })
        }
        return id
    }

    async loadMemoryVariables(_values: InputValues, overrideSessionId = ''): Promise<MemoryVariables> {
        const id = this.resolveSession(overrideSessionId)
        const memory = await this.operate(
            (client) => client.memory.getMemory(id, this.lastN),
            () => null
        )
        const messages: BaseMessage[] = []
        if (memory?.summary?.content) messages.push(new SystemMessage(memory.summary.content))
        for (const { role, content } of memory?.messages?.slice(-this.lastN) ?? []) {
            if (!content) continue
            if (role === this.humanPrefix) messages.push(new HumanMessage(content))
            else if (role === this.aiPrefix) messages.push(new AIMessage(content))
            else messages.push(new ChatMessage(content, role))
        }
        const history = this.returnMessages
            ? normalizeZepMemoryMessages(messages)
            : getBufferString(messages, this.humanPrefix, this.aiPrefix)
        return { [this.memoryKey]: history }
    }

    async saveContext(inputValues: InputValues, outputValues: OutputValues, overrideSessionId = ''): Promise<void> {
        const id = this.resolveSession(overrideSessionId)
        const input = getInputValue(inputValues, this.inputKey)
        const output = getOutputValue(outputValues, this.outputKey)
        if (input == null || output == null) throw Object.assign(new Error('Incomplete conversation turn.'), { code: 'ZEP_TURN' })
        const payload = new Memory({
            messages: [
                new Message({ role: this.humanPrefix, content: String(input) }),
                new Message({ role: this.aiPrefix, content: String(output) })
            ]
        })
        await this.operate((client) => client.memory.addMemory(id, payload))
    }

    async clear(overrideSessionId = ''): Promise<void> {
        const id = this.resolveSession(overrideSessionId)
        await this.operate(
            (client) => client.memory.deleteMemory(id),
            () => ''
        )
    }
}
