import { ICommonObject } from './Interface'
import { getCredentialData } from './utils'
import OpenAI from 'openai'
import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import type { ReadableStream } from 'node:stream/web'
import { safeVisualSpeechText } from './safeVisualSpeechText'
import { getInworldVoices, streamInworldSpeech } from './inworldTextToSpeech'
import { observeAiOperation } from './posthogAi'

const TextToSpeechType = {
    OPENAI_TTS: 'openai',
    ELEVEN_LABS_TTS: 'elevenlabs',
    INWORLD_TTS: 'inworld'
}

export const convertTextToSpeechStream = async (
    text: string,
    textToSpeechConfig: ICommonObject,
    options: ICommonObject,
    abortController: AbortController,
    onStart: (format: string) => void,
    onChunk: (chunk: Buffer) => void,
    onEnd: () => void
): Promise<void> => {
    return new Promise<void>((resolve, reject) => {
        // Handle abort signal early
        if (abortController.signal.aborted) {
            reject(new Error('TTS generation aborted'))
            return
        }
        const speechText = safeVisualSpeechText(text)
        const abort = () => reject(new Error('TTS generation aborted'))
        abortController.signal.addEventListener('abort', abort, { once: true })
        const processStream = async () => {
            try {
                if (textToSpeechConfig) {
                    const credentialId = textToSpeechConfig.credentialId as string
                    const credentialData = await getCredentialData(credentialId ?? '', options)

                    if (abortController.signal.aborted) return
                    switch (textToSpeechConfig.name) {
                        case TextToSpeechType.INWORLD_TTS:
                            await streamInworldSpeech(
                                speechText,
                                {
                                    apiKey: credentialData.inworldApiKey,
                                    voice: textToSpeechConfig.voice,
                                    model: textToSpeechConfig.model,
                                    instruction: textToSpeechConfig.instruction,
                                    deliveryMode: textToSpeechConfig.deliveryMode,
                                    speakingRate: textToSpeechConfig.speakingRate
                                },
                                abortController.signal,
                                onStart,
                                onChunk,
                                onEnd
                            )
                            break

                        case TextToSpeechType.OPENAI_TTS: {
                            onStart('mp3')

                            const openai = new OpenAI({
                                apiKey: credentialData.openAIApiKey
                            })

                            await observeAiOperation(
                                '$ai_generation',
                                'text_to_speech',
                                'openai',
                                'gpt-4o-mini-tts',
                                async () => {
                                    const response = await openai.audio.speech.create(
                                        {
                                            model: 'gpt-4o-mini-tts',
                                            voice: (textToSpeechConfig.voice || 'alloy') as
                                                | 'alloy'
                                                | 'ash'
                                                | 'ballad'
                                                | 'coral'
                                                | 'echo'
                                                | 'fable'
                                                | 'nova'
                                                | 'onyx'
                                                | 'sage'
                                                | 'shimmer',
                                            input: speechText,
                                            response_format: 'mp3'
                                        },
                                        {
                                            signal: abortController.signal
                                        }
                                    )

                                    const stream = Readable.fromWeb(response.body as unknown as ReadableStream)
                                    if (!stream) {
                                        throw new Error('Failed to get response stream')
                                    }

                                    await processStreamWithRateLimit(stream, onChunk, onEnd, 20, abortController.signal)
                                },
                                { signal: abortController.signal }
                            )
                            break
                        }

                        case TextToSpeechType.ELEVEN_LABS_TTS: {
                            onStart('mp3')

                            const client = new ElevenLabsClient({
                                apiKey: credentialData.elevenLabsApiKey
                            })

                            await observeAiOperation(
                                '$ai_generation',
                                'text_to_speech',
                                'elevenlabs',
                                'eleven_multilingual_v2',
                                async () => {
                                    const response = await client.textToSpeech.stream(
                                        textToSpeechConfig.voice || '21m00Tcm4TlvDq8ikWAM',
                                        {
                                            text: speechText,
                                            modelId: 'eleven_multilingual_v2'
                                        },
                                        { abortSignal: abortController.signal }
                                    )

                                    const stream = Readable.fromWeb(response as unknown as ReadableStream)
                                    if (!stream) {
                                        throw new Error('Failed to get response stream')
                                    }

                                    await processStreamWithRateLimit(stream, onChunk, onEnd, 40, abortController.signal)
                                },
                                { signal: abortController.signal }
                            )
                            break
                        }
                        default:
                            throw new Error('Unsupported text-to-speech provider.')
                    }
                } else {
                    throw new Error('Text to speech is not selected. Please configure TTS in the chatflow.')
                }
            } finally {
                abortController.signal.removeEventListener('abort', abort)
            }
        }

        void processStream().then(resolve, reject)
    })
}

const processStreamWithRateLimit = async (
    stream: Readable,
    onChunk: (chunk: Buffer) => void,
    onEnd: () => void,
    interval: number,
    signal: AbortSignal
) => {
    const stop = () => {
        stream.destroy()
    }
    const ensurePlaying = () => {
        if (signal.aborted) throw new Error('TTS generation aborted')
    }
    // Backpressure the provider instead of buffering the entire recording. Only the
    // incomplete tail of one audio frame needs to survive between transport reads.
    const frame = 640
    let remaining = Buffer.alloc(0)
    signal.addEventListener('abort', stop, { once: true })
    try {
        ensurePlaying()
        for await (const part of stream) {
            const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part)
            const bytes = remaining.length ? Buffer.concat([remaining, chunk]) : chunk
            let offset = 0
            for (; offset + frame <= bytes.length; offset += frame) {
                ensurePlaying()
                if (stream.errored) throw stream.errored
                onChunk(bytes.subarray(offset, offset + frame))
                await delay(interval, undefined, { signal })
            }
            remaining = Buffer.from(bytes.subarray(offset))
        }
        ensurePlaying()
        if (remaining.length) onChunk(remaining)
        ensurePlaying()
        onEnd()
    } finally {
        signal.removeEventListener('abort', stop)
        if (!stream.destroyed) stream.destroy()
    }
}

export const getVoices = async (provider: string, credentialId: string, options: ICommonObject) => {
    const credentialData = await getCredentialData(credentialId ?? '', options)

    switch (provider) {
        case TextToSpeechType.INWORLD_TTS:
            return getInworldVoices(credentialData.inworldApiKey)

        case TextToSpeechType.OPENAI_TTS:
            return [
                { id: 'alloy', name: 'Alloy' },
                { id: 'ash', name: 'Ash' },
                { id: 'ballad', name: 'Ballad' },
                { id: 'coral', name: 'Coral' },
                { id: 'echo', name: 'Echo' },
                { id: 'fable', name: 'Fable' },
                { id: 'nova', name: 'Nova' },
                { id: 'onyx', name: 'Onyx' },
                { id: 'sage', name: 'Sage' },
                { id: 'shimmer', name: 'Shimmer' }
            ]

        case TextToSpeechType.ELEVEN_LABS_TTS: {
            const client = new ElevenLabsClient({
                apiKey: credentialData.elevenLabsApiKey
            })

            const voices = await client.voices.search({
                pageSize: 100,
                voiceType: 'default',
                category: 'premade'
            })

            return voices.voices.map((voice) => ({
                id: voice.voiceId,
                name: voice.name,
                category: voice.category
            }))
        }

        default:
            throw new Error(`Unsupported TTS provider: ${provider}`)
    }
}
