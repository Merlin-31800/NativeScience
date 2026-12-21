// Explicit opt-in. Uses only a fixed synthetic prompt and a non-executable sample tool.
const assert = require('node:assert/strict')
const {
  streamCodexAppServer,
  listCodexModels,
  codexAccountBinding,
  shutdownCodexAppServers,
} = require('./load.cjs')
async function main() {
  assert(process.argv.includes('--real'))
  const catalog = await listCodexModels()
  const model = catalog.defaultModel
  assert(catalog.models.includes(model))
  assert.equal((await codexAccountBinding()).length, 64)
  console.log('models', catalog.models.length, 'default', model)
  for (const tools of [
    [],
    [
      {
        name: 'sample_word_count',
        description: 'Request a word count for a synthetic document.',
        inputSchema: {
          type: 'object',
          properties: { document: { type: 'string', enum: ['fixture'] } },
          required: ['document'],
          additionalProperties: false,
        },
      },
    ],
  ]) {
    const times = [],
      deltas = [],
      calls = [],
      start = performance.now()
    const target =
      '纸页上的文字可以逐步出现，图表与题注保持在同一页，目录中的页码应当以实际排版为准。'
    await streamCodexAppServer(
      { model },
      'Follow the user request exactly. Never run any tools yourself.',
      [
        {
          role: 'user',
          text: tools.length
            ? 'Request exactly one sample_word_count call with document fixture. Return no visible prose.'
            : 'Only repeat this exact sentence, without quotes: ' + target,
        },
      ],
      tools,
      1024,
      {
        signal: AbortSignal.timeout(120000),
        onDelta: (s) => {
          times.push(Math.round(performance.now() - start))
          deltas.push(s)
        },
        onToolCall: (c) => calls.push(c),
      },
    )
    console.log(
      'deltas',
      times.length,
      'first(ms)',
      times[0],
      'total(ms)',
      Math.round(performance.now() - start),
      'toolCalls',
      calls.length,
    )
    if (!tools.length) {
      assert(deltas.join('') === target)
      assert(times.length > 1)
      assert.equal(calls.length, 0)
    } else {
      assert.equal(calls.length, 1)
      assert(calls[0].name === 'sample_word_count' && calls[0].input.document === 'fixture')
      assert(!deltas.join('').includes('inputJson'))
    }
  }
}
main()
  .catch((e) => {
    console.error(e.message)
    process.exitCode = 1
  })
  .finally(shutdownCodexAppServers)
