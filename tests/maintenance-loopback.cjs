'use strict'
const assert = require('node:assert/strict')
const { request } = require('node:http')
const { Readable } = require('node:stream')

// Supply the path separately so even a malformed route cannot set the host, port or protocol.
function localRequest(port, route, options = {}) {
    assert(Number.isInteger(port) && port > 0 && port <= 65535)
    assert(/^\/(?!\/)/.test(route) && !/[\\#\r\n]/.test(route))
    return new Promise((resolve, reject) => {
        const client = request(
            {
                host: '127.0.0.1',
                port,
                path: route,
                method: options.method || 'GET',
                headers: options.headers,
                signal: options.signal
            },
            (res) => {
                const status = res.statusCode
                if (status >= 300 && status < 400) {
                    res.destroy()
                    return reject(new TypeError('Loopback fixture refused redirect'))
                }
                const noBody = status === 204 || status === 205 || options.method === 'HEAD'
                if (noBody) res.resume()
                resolve(new Response(noBody ? null : Readable.toWeb(res), { status, headers: res.headers }))
            }
        )
        client.on('error', reject)
        client.end(options.body)
    })
}
module.exports = { localRequest }
