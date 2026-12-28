import { compareKeys, compareRequestKey, generateAPIKey, generateSecretHash } from './apiKey'

describe('Api Key', () => {
    it('should be able to generate a new api key', () => {
        const apiKey = generateAPIKey()
        expect(typeof apiKey === 'string').toEqual(true)
    })

    describe('generateSecretHash', () => {
        it('should return a string in hash.salt format', () => {
            const apiKey = 'test-api-key'
            const stored = generateSecretHash(apiKey)
            expect(typeof stored).toBe('string')
            const parts = stored.split('.')
            expect(parts).toHaveLength(2)
            expect(parts[0]).toMatch(/^[0-9a-f]+$/)
            expect(parts[1]).toMatch(/^[0-9a-f]+$/)
        })

        it('should produce different hashes for the same key (different salt)', () => {
            const apiKey = 'test-api-key'
            const stored1 = generateSecretHash(apiKey)
            const stored2 = generateSecretHash(apiKey)
            expect(stored1).not.toBe(stored2)
            expect(compareKeys(stored1, apiKey)).toBe(true)
            expect(compareKeys(stored2, apiKey)).toBe(true)
        })
    })

    describe('compareKeys', () => {
        it('should return true when supplied key matches stored hash', () => {
            const apiKey = generateAPIKey()
            const storedKey = generateSecretHash(apiKey)
            expect(compareKeys(storedKey, apiKey)).toBe(true)
        })

        it('should return false when supplied key does not match stored hash', () => {
            const apiKey = generateAPIKey()
            const storedKey = generateSecretHash(apiKey)
            expect(compareKeys(storedKey, 'wrong-key')).toBe(false)
        })
    })
})

describe('guarded request verification', () => {
    const supplied = generateAPIKey()
    const stored = generateSecretHash(supplied)
    const original = process.env.FLOWISE_ORIGIN_POLICY_FILE
    afterEach(() => {
        if (original === undefined) delete process.env.FLOWISE_ORIGIN_POLICY_FILE
        else process.env.FLOWISE_ORIGIN_POLICY_FILE = original
    })
    it('retains the existing validation in ordinary mode', async () => {
        delete process.env.FLOWISE_ORIGIN_POLICY_FILE
        expect(await compareRequestKey(stored, supplied)).toBe(true)
        expect(await compareRequestKey(stored, 'disabled')).toBe(false)
    })
    it('interoperates with existing salted keys and rejects disabled and malformed records', async () => {
        process.env.FLOWISE_ORIGIN_POLICY_FILE = 'fixture'
        const results = await Promise.all([
            compareRequestKey(stored, supplied),
            compareRequestKey(stored, 'disabled'),
            compareRequestKey('', supplied),
            compareRequestKey('00.00', supplied)
        ])
        expect(results).toEqual([true, false, false, false])
    })
})
