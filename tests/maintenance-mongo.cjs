'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const c = createRequire(require.resolve('../packages/components/package.json'))
const { MongoClient } = c('mongodb')
const { nodeClass: Memory } = c('./dist/nodes/memory/MongoDBMemory/MongoDBMemory')
const uri = 'mongodb://127.0.0.1:27017/?directConnection=true&serverSelectionTimeoutMS=4000'
const databaseName = 'fixture_' + randomUUID().replaceAll('-', '')

test('Atlas integration and LlamaIndex load the same supported driver as MongoDB memory', async () => {
    const adapter = createRequire(c.resolve('@langchain/mongodb'))
    const llama = createRequire(c.resolve('llamaindex'))
    assert.equal(adapter('mongodb').MongoClient, MongoClient)
    assert.equal(llama('mongodb').MongoClient, MongoClient)
    assert.ok(c('@langchain/mongodb').MongoDBAtlasVectorSearch)
    const client = new MongoClient(uri)
    assert.equal(client.db(databaseName).collection('history').collectionName, 'history')
    await client.close()
})

test(
    'private MongoDB fixture preserves turns, override selection and an unrelated session through clear',
    {
        skip: process.env.TT_LOCAL_MONGO_FIXTURE !== '1',
        timeout: 30000
    },
    async () => {
        const memory = await new Memory().init(
            {
                inputs: {
                    mongoDBConnectUrl: uri,
                    databaseName,
                    collectionName: 'history',
                    sessionId: 'one',
                    memoryKey: 'chat_history'
                }
            },
            '',
            { orgId: 'test' }
        )
        const turn = (a, b) => [
            { text: a, type: 'userMessage' },
            { text: b, type: 'apiMessage' }
        ]
        await memory.addChatMessages(turn('one', 'two'))
        await memory.addChatMessages(turn('other', 'session'), 'two')
        await memory.addChatMessages(turn('three', 'four'))
        const history = async (id) => (await memory.getChatMessages(id, true)).map((m) => m.content)
        assert.deepEqual(await history('one'), ['one', 'two', 'three', 'four'])
        assert.deepEqual(await history('two'), ['other', 'session'])
        await memory.clearChatMessages('one')
        assert.deepEqual(await history('one'), [])
        assert.deepEqual(await history('two'), ['other', 'session'])
    }
)
