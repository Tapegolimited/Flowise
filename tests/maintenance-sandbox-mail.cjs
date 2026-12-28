'use strict'
const { strict: assert } = require('node:assert')
const { createRequire } = require('node:module')
const { test } = require('node:test')
const server = createRequire(require.resolve('../packages/server/package.json'))
const components = createRequire(require.resolve('../packages/components/package.json'))
const { executeJavaScriptCode } = components('./dist/src/utils')

test('local tool contracts preserve the protected HTTP interfaces, argument scope and streamed JSON', async () => {
    const output = []
    const opts = { useSandbox: false, timeout: 1000, streamOutput: (part) => output.push(part) }
    const value = await executeJavaScriptCode(
        "return { name: $input.name, fetch: typeof require('node-fetch'), get: typeof require('axios').get }",
        { $input: { name: 'fixture' } },
        opts
    )
    assert.deepEqual(JSON.parse(JSON.stringify(value)), { name: 'fixture', fetch: 'function', get: 'function' })
    assert.deepEqual(JSON.parse(output[0]), JSON.parse(JSON.stringify(value)))
    assert.equal(output.length, 1)
    assert.equal(await executeJavaScriptCode('return typeof $input', {}, { useSandbox: false }), 'undefined')
    await assert.rejects(
        executeJavaScriptCode("return require('unapproved-test-library')", {}, { useSandbox: false }),
        /NodeVM Execution Error/
    )
})
test('quarantine takes precedence over local and hosted sandbox selection', async () => {
    const names = ['E2B_APIKEY', 'FLOWISE_ORIGIN_POLICY_FILE', 'FLOWISE_QUARANTINE_CUSTOM_CODE']
    const original = names.map((key) => process.env[key])
    try {
        for (const control of names.slice(1)) {
            process.env[control] = control === names[1] ? '/fixture-only' : 'true'
            for (const useSandbox of [false, true]) {
                process.env.E2B_APIKEY = 'synthetic-never-used'
                await assert.rejects(executeJavaScriptCode('return "unreachable"', {}, { useSandbox }), /approved execution binding/)
                delete process.env.E2B_APIKEY
                await assert.rejects(executeJavaScriptCode('return "unreachable"', {}, { useSandbox }), /approved execution binding/)
            }
            delete process.env[control]
        }
    } finally {
        names.forEach((name, i) => {
            if (original[i] === undefined) delete process.env[name]
            else process.env[name] = original[i]
        })
    }
})
test('workspace and password templates escape literal values and only deliver to a test sink', async () => {
    const mail = server('nodemailer')
    const original = mail.createTransport
    const sent = []
    const recipient = 'member@example.invalid'
    const target = 'https://example.invalid/?test=1&scope=demo'
    try {
        mail.createTransport = () => ({ sendMail: async (message) => sent.push(message) })
        const controller = server('./dist/enterprise/utils/sendEmail')
        await controller.sendWorkspaceAdd(recipient, 'A < B & C', target)
        await controller.sendWorkspaceInvite(recipient, 'A < B & C', target)
        await controller.sendPasswordResetEmail(recipient, target)
        await controller.sendEmailChangeConfirmationEmail(recipient, target, 'other@example.invalid')
        assert.equal(sent.length, 4)
        for (const message of sent) {
            assert.equal(message.to, recipient)
            assert.ok(message.text.includes(target))
            assert.ok(message.html.includes('&amp;scope'))
            assert.ok(!message.html.includes('A < B & C'))
        }
        assert.match(sent[0].html, /A &lt; B &amp; C/)
    } finally {
        mail.createTransport = original
    }
})
