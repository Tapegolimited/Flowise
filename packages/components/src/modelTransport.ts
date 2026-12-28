// Server-configured opt-in for bounded trials. No prompts, client overrides or
// wildcard selects an entire provider. Match the actual model passed to the SDK.
export function singleAttemptModel(model: string | undefined): boolean {
    if (!model || model.includes(',') || model.includes('*')) return false
    return (process.env.FLOWISE_SINGLE_ATTEMPT_MODELS || '').split(',').some((item) => item.trim() === model)
}
