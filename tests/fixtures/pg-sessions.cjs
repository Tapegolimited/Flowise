'use strict'
// Isolated comparison implementation. No registration as a Flowise node and no production schema.
const { randomUUID } = require('node:crypto')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../../packages/components/package.json'))
const { Pool } = c('pg')

const error = (code) => Object.assign(new Error(code), { code })
function connect() {
    if (process.env.TT_PG_FIXTURE !== '1' || process.env.PGHOST || process.env.PGPASSWORD || process.env.DATABASE_URL)
        throw error('OFFLINE_ONLY')
    const pool = new Pool({
        host: '/var/run/postgresql',
        database: 'memory_fixture',
        user: 'memory_fixture',
        password: 'local-only',
        max: 6,
        connectionTimeoutMillis: 1500,
        statement_timeout: 3000,
        application_name: 'synthetic-memory'
    })
    pool.on('error', () => {}) // A removed idle connection is replaced on the next explicit operation.
    return pool
}

async function setup(pool) {
    const {
        rows: [server]
    } = await pool.query(
        "select current_database() as db, current_setting('listen_addresses') addresses, current_setting('server_version') version"
    )
    if (server.db !== 'memory_fixture' || server.addresses !== '') throw error('OFFLINE_ONLY')
    await pool.query('CREATE SCHEMA fixture')
    await pool.query(
        'CREATE TABLE fixture.sessions (scope uuid PRIMARY KEY, principal uuid NOT NULL, subject uuid NOT NULL, org uuid NOT NULL, chat uuid NOT NULL, generation int NOT NULL DEFAULT 1, next_seq int NOT NULL DEFAULT 1, UNIQUE(org,principal,subject,chat))'
    )
    await pool.query(
        'CREATE TABLE fixture.turns (scope uuid REFERENCES fixture.sessions ON DELETE CASCADE, seq integer NOT NULL, turn uuid NOT NULL, question text NOT NULL, answer text NOT NULL, expires_at timestamptz NOT NULL, PRIMARY KEY(scope,seq), UNIQUE(scope,turn))'
    )
    await pool.query('CREATE INDEX fixture_expiry ON fixture.turns(expires_at)')
    return server.version
}

const tuple = ({ scope, org, principal, subject, chat }) => [scope, org, principal, subject, chat]
const where = 'scope=$1 AND org=$2 AND principal=$3 AND subject=$4 AND chat=$5'
async function issue(pool, approved) {
    // This helper represents trusted creation by the session owner, never user input.
    const grant = { ...approved, scope: randomUUID(), generation: 1 }
    await pool.query('INSERT INTO fixture.sessions(scope,org,principal,subject,chat) VALUES ($1,$2,$3,$4,$5)', tuple(grant))
    return Object.freeze(grant)
}

function sessions(pool, stamp) {
    async function tx(grant, fn) {
        let client
        let released = false
        try {
            client = await pool.connect()
            await client.query('BEGIN')
            const {
                rows: [row]
            } = await client.query('SELECT generation,next_seq FROM fixture.sessions WHERE ' + where + ' FOR UPDATE', tuple(grant))
            if (!row || row.generation !== grant.generation) throw error('DENIED')
            const result = await fn(client, row)
            await client.query('COMMIT')
            return result
        } catch (e) {
            if (client)
                try {
                    await client.query('ROLLBACK')
                } catch {
                    client.release(true)
                    released = true
                }
            if (['DENIED', 'TURN_CONFLICT', 'BAD_INPUT'].includes(e?.code)) throw e
            throw error('MEMORY_UNAVAILABLE')
        } finally {
            if (client && !released) client.release()
        }
    }
    const valid = (t) => typeof t === 'string' && t.length > 0 && Buffer.byteLength(t) <= 65536
    return {
        append: (grant, turn) =>
            tx(grant, async (client, row) => {
                if (!valid(turn.question) || !valid(turn.answer) || !turn.id) throw error('BAD_INPUT')
                const {
                    rows: [prior]
                } = await client.query('SELECT seq,question,answer FROM fixture.turns WHERE scope=$1 AND turn=$2', [grant.scope, turn.id])
                if (prior) {
                    if (prior.question !== turn.question || prior.answer !== turn.answer) throw error('TURN_CONFLICT')
                    return { inserted: false, seq: prior.seq }
                }
                if (turn.expected !== row.next_seq) throw error('TURN_CONFLICT')
                await client.query("INSERT INTO fixture.turns VALUES($1,$2,$3,$4,$5,$6::timestamptz+interval '1 hour')", [
                    grant.scope,
                    row.next_seq,
                    turn.id,
                    turn.question,
                    turn.answer,
                    stamp()
                ])
                await client.query('UPDATE fixture.sessions SET next_seq=next_seq+1 WHERE scope=$1', [grant.scope])
                return { inserted: true, seq: row.next_seq }
            }),
        read: (grant, limit = 5) =>
            tx(grant, async (client) => {
                if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw error('BAD_INPUT')
                const { rows } = await client.query(
                    'SELECT seq,question,answer FROM fixture.turns WHERE scope=$1 AND expires_at>$2 ORDER BY seq DESC LIMIT $3',
                    [grant.scope, stamp(), limit]
                )
                return rows.reverse()
            }),
        export: (grant, after = 0) =>
            tx(grant, async (client) => {
                if (!Number.isSafeInteger(after) || after < 0) throw error('BAD_INPUT')
                return (
                    await client.query(
                        'SELECT seq,question,answer FROM fixture.turns WHERE scope=$1 AND expires_at>$2 AND seq>$3 ORDER BY seq LIMIT 20',
                        [grant.scope, stamp(), after]
                    )
                ).rows
            }),
        clear: (grant) =>
            tx(grant, async (client) => {
                await client.query('DELETE FROM fixture.turns WHERE scope=$1', [grant.scope])
                await client.query('UPDATE fixture.sessions SET generation=generation+1,next_seq=1 WHERE scope=$1', [grant.scope])
                return Object.freeze({ ...grant, generation: grant.generation + 1 })
            }),
        erase: (grant) =>
            tx(grant, async (client) => (await client.query('DELETE FROM fixture.sessions WHERE scope=$1', [grant.scope])).rowCount),
        expire: async () => (await pool.query('DELETE FROM fixture.turns WHERE expires_at<=$1', [stamp()])).rowCount
    }
}
module.exports = { connect, setup, issue, sessions }
