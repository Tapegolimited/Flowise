/**
 * One-process interactive admission. Every waiter owns a place and a deadline.
 * The first completed request hands its place directly to a live waiter.
 */
export class Admission {
    private active = 0
    private readonly waiting = new Set<() => void>()

    constructor(private readonly limit: number, private readonly waitMs: number) {
        if (!Number.isInteger(limit) || limit < 1 || limit > 16 || !Number.isInteger(waitMs) || waitMs < 0 || waitMs > 5000)
            throw new Error('Invalid admission limits')
    }

    counts() {
        return { active: this.active, waiting: this.waiting.size }
    }

    private lease() {
        this.active++
        let held = true
        return () => {
            if (!held) return
            held = false
            this.active--
            this.waiting.values().next().value?.()
        }
    }

    async enter(signal: AbortSignal): Promise<(() => void) | undefined> {
        if (signal.aborted) return undefined
        if (this.active < this.limit) return this.lease()
        if (!this.waitMs || this.waiting.size >= this.limit) return undefined
        return new Promise((resolve) => {
            const start = performance.now()
            const end = (admit: boolean) => {
                if (!this.waiting.delete(resume)) return
                clearTimeout(timer)
                signal.removeEventListener('abort', cancel)
                resolve(admit && !signal.aborted && performance.now() - start < this.waitMs ? this.lease() : undefined)
                if (admit && this.active < this.limit) this.waiting.values().next().value?.()
            }
            const resume = () => end(true)
            const cancel = () => end(false)
            const timer = setTimeout(cancel, this.waitMs)
            this.waiting.add(resume)
            signal.addEventListener('abort', cancel, { once: true })
        })
    }
}
