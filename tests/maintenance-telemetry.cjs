'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createRequire } = require('node:module')
const c = createRequire(require.resolve('../packages/components/package.json'))
const s = createRequire(require.resolve('../packages/server/package.json'))

function sink(t, Exporter) {
    const batches = []
    // Construct real exporters. Terminate each export at the in-memory boundary.
    t.mock.method(Exporter.prototype, 'export', (data, done) => {
        batches.push(data)
        done({ code: 0 })
    })
    return batches
}
test('trace provider exports one bounded synthetic parent and child retaining the service resource', async (t) => {
    const exporter = c('@opentelemetry/exporter-trace-otlp-proto').OTLPTraceExporter
    const batches = sink(t, exporter)
    const api = c('@opentelemetry/api')
    const { getPhoenixTracer } = c('./dist/src/handler')
    const tracer = getPhoenixTracer({
        baseUrl: 'https://fixture.invalid/v1/traces',
        projectName: 'synthetic',
        apiKey: 'fixture',
        enableCallback: false
    })
    assert(tracer)
    const first = tracer.startSpan('request')
    const child = tracer.startSpan('retrieval', {}, api.trace.setSpan(api.context.active(), first))
    child.end()
    first.end()
    await new Promise((resolve) => setImmediate(resolve))
    const spans = batches.flat()
    assert.equal(spans.length, 2)
    const parent = spans.find((x) => x.name === 'request')
    const lookup = spans.find((x) => x.name === 'retrieval')
    assert.equal(parent.resource.attributes['service.name'], 'synthetic')
    assert.equal(parent.resource.attributes['openinference.project.name'], 'synthetic')
    assert.equal(parent.spanContext().traceId, lookup.spanContext().traceId)
    assert.equal(lookup.parentSpanContext?.spanId || lookup.parentSpanId, parent.spanContext().spanId)
    assert.ok(!JSON.stringify(spans.map((span) => span.attributes)).includes('fixture'))
    assert.equal(getPhoenixTracer({ baseUrl: '', projectName: 'invalid', apiKey: 'fixture' }), undefined)
})

for (const protocol of ['grpc', 'proto', 'http'])
    test('metric exporter ' + protocol + ' retains counters, duration and controlled shutdown', async (t) => {
        const Exporter = s('@opentelemetry/exporter-metrics-otlp-' + protocol).OTLPMetricExporter
        const batches = sink(t, Exporter)
        const { OpenTelemetry } = s('./dist/metrics/OpenTelemetry')
        const middleware = []
        const previous = process.listeners('SIGTERM')
        process.env.METRICS_OPEN_TELEMETRY_PROTOCOL = protocol
        process.env.METRICS_SERVICE_NAME = 'synthetic'
        process.env.METRICS_OPEN_TELEMETRY_METRIC_ENDPOINT = 'http://127.0.0.1:1/v1/metrics'
        const provider = new OpenTelemetry({ use: (f) => middleware.push(f) })
        await provider.initializeCounters()
        t.after(async () => {
            for (const cb of process.listeners('SIGTERM')) if (!previous.includes(cb)) process.off('SIGTERM', cb)
            await provider.meterProvider?.shutdown()
        })
        assert.ok(provider.otlpMetricExporter instanceof Exporter)
        assert.equal(middleware.length, 2)
        const counter = provider.counters.keys().next().value
        assert(counter)
        await provider.incrementCounter(counter, { service: 'synthetic' })
        provider.recordHttpRequest('GET', '/synthetic', 200)
        provider.recordHttpRequestDuration(17, 'GET', '/synthetic', 200)
        await provider.meterProvider.forceFlush()
        assert.ok(batches.length)
        const data = batches[0]
        assert.equal(data.resource.attributes['service.name'], 'synthetic')
        const metrics = data.scopeMetrics.flatMap((x) => x.metrics)
        for (const name of [counter, 'http_requests_total', 'http_request_duration_ms']) {
            const metric = metrics.find((x) => x.descriptor.name === name)
            assert.ok(metric, name)
            assert.equal(metric.dataPoints.length, 1)
            assert.equal(metric.dataPoints[0].value?.sum || metric.dataPoints[0].value, name === 'http_request_duration_ms' ? 17 : 1)
        }
    })

test('the optional LangChain callback instrumentation accepts the pinned module without starting an exporter', () => {
    const { LangChainInstrumentation } = c('@arizeai/openinference-instrumentation-langchain')
    const instrument = new LangChainInstrumentation()
    try {
        const callbacks = c('@langchain/core/callbacks/manager')
        instrument.manuallyInstrument(callbacks)
        assert.equal(typeof callbacks.CallbackManager, 'function')
        assert.ok(new callbacks.CallbackManager())
    } finally {
        instrument.disable()
    }
})
