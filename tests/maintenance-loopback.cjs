'use strict'
const assert = require('node:assert/strict')

// Test servers bind IPv4 loopback only. A route can set a path and query, never the authority.
function localRequest(port, route, options) {
    assert(Number.isInteger(port) && port > 0 && port <= 65535)
    assert(/^\/(?!\/)/.test(route) && !/[\\#\r\n]/.test(route))
    const endpoint = new URL('http://127.0.0.1/')
    endpoint.port = String(port)
    const query = route.indexOf('?')
    endpoint.pathname = query < 0 ? route : route.slice(0, query)
    if (query >= 0) endpoint.search = route.slice(query)
    const request = new Request(endpoint, { ...options, redirect: 'error' })
    const target = new URL(request.url)
    assert.equal(target.hostname, '127.0.0.1')
    assert.equal(Number(target.port || 80), port)
    assert.equal(target.pathname + target.search, route)
    return fetch(request)
}
module.exports = { localRequest }
