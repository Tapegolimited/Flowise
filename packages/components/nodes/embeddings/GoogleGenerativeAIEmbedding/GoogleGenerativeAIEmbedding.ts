import { ICommonObject, INode, INodeData, INodeOptionsValue, INodeParams } from '../../../src/Interface'
import { getBaseClasses, getCredentialData, getCredentialParam } from '../../../src/utils'
import { GoogleGenAI } from '@google/genai'
import { Embeddings } from '@langchain/core/embeddings'
import { MODEL_TYPE, getModels } from '../../../src/modelLoader'

const taskTypes = ['TASK_TYPE_UNSPECIFIED', 'RETRIEVAL_QUERY', 'RETRIEVAL_DOCUMENT', 'SEMANTIC_SIMILARITY', 'CLASSIFICATION', 'CLUSTERING']

class GoogleGenerativeAIEmbeddings extends Embeddings {
    readonly #sdk: GoogleGenAI
    readonly model: string
    readonly modelName: string
    readonly taskType: string
    readonly stripNewLines: boolean

    constructor(apiKey: string, modelName: string, taskType: string, stripNewLines: boolean) {
        super({ maxConcurrency: 2, maxRetries: 0 })
        const key = apiKey ?? process.env.GOOGLE_API_KEY
        if (!key) throw new Error('A Google API key is required')
        this.modelName = this.model = modelName?.replace(/^models\//, '') ?? 'embedding-001'
        this.taskType = taskTypes.includes(taskType) ? taskType : 'TASK_TYPE_UNSPECIFIED'
        this.stripNewLines = stripNewLines ?? false
        this.#sdk = new GoogleGenAI({ apiKey: key, vertexai: false, httpOptions: { apiVersion: 'v1beta', retryOptions: { attempts: 1 } } })
    }

    async embedQuery(text: string): Promise<number[]> {
        const [vector] = await this.embedDocuments([text])
        return vector
    }

    async embedDocuments(texts: string[]): Promise<number[][]> {
        const vectors: number[][] = []
        for (let start = 0; start < texts.length; start += 100) {
            const contents = texts
                .slice(start, start + 100)
                .map((text) => ({ role: 'user', parts: [{ text: this.stripNewLines ? text.replace(/\n/g, ' ') : text }] }))
            let batch
            try {
                const result = await this.caller.call(() =>
                    this.#sdk.models.embedContent({
                        model: this.model,
                        contents,
                        config: { taskType: this.taskType }
                    })
                )
                batch = result.embeddings
            } catch {
                throw new Error('Google embedding request failed')
            }
            // Keep inputs and vectors aligned. Never pass placeholders to an index after a failed batch.
            if (!Array.isArray(batch) || batch.length !== contents.length) throw new Error('Google embedding response invalid')
            for (const embedding of batch) {
                const values = embedding?.values
                if (
                    !Array.isArray(values) ||
                    values.length === 0 ||
                    (vectors.length && vectors[0].length !== values.length) ||
                    !values.every(Number.isFinite)
                ) {
                    throw new Error('Google embedding response invalid')
                }
                vectors.push(values)
            }
        }
        return vectors
    }
}

class GoogleGenerativeAIEmbedding_Embeddings implements INode {
    label: string
    name: string
    version: number
    type: string
    icon: string
    category: string
    description: string
    baseClasses: string[]
    inputs: INodeParams[]
    credential: INodeParams

    constructor() {
        this.label = 'Google Gemini Embedding'
        this.name = 'googleGenerativeAiEmbeddings'
        this.version = 2.0
        this.type = 'GoogleGenerativeAiEmbeddings'
        this.icon = 'GoogleGemini.svg'
        this.category = 'Embeddings'
        this.description = 'Google Generative API to generate embeddings for a given text'
        this.baseClasses = [this.type, GoogleGenerativeAIEmbeddings.name, ...getBaseClasses(GoogleGenerativeAIEmbeddings)]
        this.credential = {
            label: 'Connect Credential',
            name: 'credential',
            type: 'credential',
            credentialNames: ['googleGenerativeAI'],
            optional: false,
            description: 'Google Generative AI credential.'
        }
        this.inputs = [
            {
                label: 'Model Name',
                name: 'modelName',
                type: 'asyncOptions',
                loadMethod: 'listModels',
                default: 'gemini-embedding-001'
            },
            {
                label: 'Task Type',
                name: 'tasktype',
                type: 'options',
                description: 'Type of task for which the embedding will be used',
                options: taskTypes.map((name) => ({ name, label: name })),
                default: 'TASK_TYPE_UNSPECIFIED'
            },
            {
                label: 'Strip New Lines',
                name: 'stripNewLines',
                type: 'boolean',
                optional: true,
                additionalParams: true,
                description: 'Remove new lines from input text before embedding to reduce token count'
            }
        ]
    }

    //@ts-ignore
    loadMethods = {
        async listModels(): Promise<INodeOptionsValue[]> {
            return await getModels(MODEL_TYPE.EMBEDDING, 'googleGenerativeAiEmbeddings')
        }
    }

    // eslint-disable-next-line unused-imports/no-unused-vars
    async init(nodeData: INodeData, _: string, options: ICommonObject): Promise<any> {
        const modelName = nodeData.inputs?.modelName as string
        const credentialData = await getCredentialData(nodeData.credential ?? '', options)
        const apiKey = getCredentialParam('googleGenerativeAPIKey', credentialData, nodeData)
        const stripNewLines = nodeData.inputs?.stripNewLines as boolean

        return new GoogleGenerativeAIEmbeddings(apiKey, modelName, nodeData.inputs?.tasktype as string, stripNewLines)
    }
}

module.exports = { nodeClass: GoogleGenerativeAIEmbedding_Embeddings }
