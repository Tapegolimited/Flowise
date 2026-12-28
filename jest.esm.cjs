// Jest 29 runs CommonJS tests. Load the real ESM parsers through the existing Babel preset.
const packages = [
    'eventsource-parser',
    'domhandler',
    'domutils',
    'domelementtype',
    'dom-serializer',
    'entities',
    'css-what',
    'parse5',
    'parse5-htmlparser2-tree-adapter',
    'parse5-parser-stream',
    'htmlparser2',
    'html-dom-parser',
    'html-react-parser',
    'style-to-js',
    'style-to-object',
    'inline-style-parser'
]
const allow = packages.join('|')
module.exports = {
    transformIgnorePatterns: ['/node_modules/(?!\\.pnpm/|(?:' + allow + ')/)'],
    jsTransform: {
        ['node_modules/(?:' + allow + ')/.+\\.m?js$']: [
            require.resolve('babel-jest'),
            {
                babelrc: false,
                configFile: false,
                presets: [[require.resolve('@babel/preset-env'), { targets: { node: 'current' }, modules: 'commonjs' }]]
            }
        ]
    }
}
