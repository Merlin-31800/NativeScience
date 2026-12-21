// Offline HTTP fixture for the pinned GenOffice ai-search code. No host keys.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { transformSync } = require('esbuild')
const { runInNewContext } = require('node:vm')
const [sample] = require('./cases.cjs')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const requests = []

function load(name) {
  const source = execFileSync(
    'git',
    [
      '-C',
      '.tmp/dw001-upstream-0688a850/objects.git',
      'show',
      rev + ':packages/ai-search/src/' + name + '.ts',
    ],
    { encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } },
  )
  const module = { exports: {} }
  runInNewContext(
    transformSync(source, { loader: 'ts', format: 'cjs' }).code,
    {
      module,
      exports: module.exports,
      process: { env: {} },
      setTimeout,
      clearTimeout,
      AbortController,
      URL,
      require(id) {
        if (id === './shared') return load('shared')
        assert(
          [
            './gsk',
            './parallel-mcp',
            './genoffice-auth',
            './media-tools',
            './search-tools',
          ].includes(id),
          id,
        )
        return {}
      },
      fetch: async (url) => {
        requests.push(url)
        const q = encodeURIComponent(sample.args.query)
        if (url === 'https://duckduckgo.com/?q=' + q) return new Response('vqd="123-456"')
        assert.equal(url, 'https://duckduckgo.com/i.js?l=us-en&o=json&q=' + q + '&vqd=123-456')
        return Response.json({ results: sample.images })
      },
    },
    { timeout: 2000 },
  )
  return module.exports
}

let search
async function imageSearch(query, maxResults) {
  assert.deepEqual({ query, maxResults }, sample.args)
  search ||= load('index').imageSearch
  const start = requests.length
  const result = await search(query, maxResults, {
    useGsk: false,
    serperKey: '',
    serplyKey: '',
    searchapiKey: '',
    tavilyKey: '',
    parallelKey: '',
    exaKey: '',
    firecrawlKey: '',
    keenableKey: '',
  })
  assert.equal(result.method, 'duckduckgo')
  assert.equal(requests.length, start + 2)
  return structuredClone(result)
}
module.exports = { imageSearch, requests, rev }
