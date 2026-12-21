// Only the keyless fallback. Load pinned upstream code without provider credentials
// or network access. Feed raw HTML to the real GenOffice search implementation.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { transformSync } = require('esbuild')
const { runInNewContext } = require('node:vm')
const { args, html } = require('./fixture.cjs')
const rev = '0688a85052a5e9143e2f25c38c61b73fb4a9a026'
const source = (f) =>
  execFileSync(
    'git',
    [
      '-C',
      '.tmp/dw001-upstream-0688a850/objects.git',
      'show',
      rev + ':packages/ai-search/src/' + f + '.ts',
    ],
    { encoding: 'utf8', env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } },
  )
const requests = []
const load = (f) => {
  const module = { exports: {} }
  const code = transformSync(source(f), { loader: 'ts', format: 'cjs' }).code
  runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      process: { env: {} },
      setTimeout,
      clearTimeout,
      AbortController,
      URL,
      require(name) {
        if (name === './shared') return load('shared')
        assert(
          ['./gsk', './parallel-mcp', './genoffice-auth', './media-tools', './search-tools'].includes(
            name,
          ),
          name,
        )
        return {}
      },
      fetch: async (url) => {
        assert.equal(url, 'https://html.duckduckgo.com/html/?q=' + encodeURIComponent(args.query))
        requests.push(url)
        return new Response(html)
      },
    },
    { timeout: 2000 },
  )
  return module.exports
}
let search
async function webSearch(query, max) {
  assert.deepEqual({ query, maxResults: max }, args)
  search ||= load('index').webSearch
  const i = requests.length
  const result = await search(query, max, false)
  assert.equal(result.method, 'duckduckgo')
  assert.equal(requests.length, i + 1)
  return structuredClone(result)
}
module.exports = { webSearch, requests }
