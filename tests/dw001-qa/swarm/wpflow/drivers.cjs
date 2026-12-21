// The fixtures below extend pinned test drivers in memory. Neither app is patched.
'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { compileFunction } = require('node:vm')
const { createRequire } = require('node:module')
const assert = require('node:assert/strict')
const sha = (b) => require('node:crypto').createHash('sha256').update(b).digest('hex')
function driver(name, digest, adapt) {
  const file = require.resolve('../' + name + '/run.cjs')
  const src = fs.readFileSync(file, 'utf8')
  assert.equal(sha(src), digest, 'Review changed ' + name + ' driver before adapting it')
  return compileFunction(adapt(src), ['require', '__dirname', '__filename'], { filename: file })(
    createRequire(file),
    path.dirname(file),
    file,
  )
}

// Expose the exact same build copier and private desktop launcher that the editing run uses.
const { run, copyBundle, launch } = driver(
  'docapproval',
  'e521a694ef67680264b9af827fb776b1de2d6af75f187c7cfba00f08f74ac4ad',
  (src) => src.slice(0, src.indexOf('function seed()')) + 'return {run,copyBundle,launch}',
)

// Serialized into the private desktop renderer. Wait for actual image decode, not a fixed delay.
async function probe() {
  const host = document.querySelector('[data-word-host] .ProseMirror')
  const p = [...host.querySelectorAll('p')].find((p) => p.textContent.includes('TiO2'))
  for (let i = 0; i < 90 && !host.querySelector('img'); i++)
    await new Promise((r) => setTimeout(r, 30))
  const images = await Promise.all(
    [...host.querySelectorAll('img')].map(async (img) => {
      await img.decode()
      return [img.naturalWidth, img.naturalHeight]
    }),
  )
  const w = document.createTreeWalker(p, NodeFilter.SHOW_TEXT),
    runs = []
  while (w.nextNode()) {
    const text = w.currentNode,
      style = getComputedStyle(text.parentElement)
    let vertical = 'baseline'
    for (let a = text.parentElement; a && a !== p; a = a.parentElement) {
      const v = getComputedStyle(a).verticalAlign
      if (v === 'sub' || v === 'super') {
        vertical = v
        break
      }
    }
    runs.push({ text: text.data, vertical, weight: style.fontWeight, size: style.fontSize })
  }
  return {
    runs,
    images,
    alignment: getComputedStyle(p).textAlign,
    line: getComputedStyle(p).lineHeight,
  }
}
async function reopen(edit, bytes, inspect = probe) {
  const dir = fs.mkdtempSync(path.resolve('.tmp', 'dw001-loopback-'))
  console.log('cold', dir)
  for (const d of ['workspace', 'home', 'profile']) fs.mkdirSync(path.join(dir, d))
  const file = path.join(dir, 'workspace/size.docx')
  fs.writeFileSync(file, bytes, { flag: 'wx' })
  assert.deepEqual(
    copyBundle(dir, true),
    JSON.parse(fs.readFileSync(path.join(edit.dir, 'inputs.json'), 'utf8')),
  )
  const script = path.join(dir, 'build/p7ui.cjs')
  const mark = "const cold=await record('reopened');"
  const code = fs.readFileSync(script, 'utf8')
  assert(code.includes(mark))
  fs.writeFileSync(
    script,
    code.replace(
      mark,
      mark + 'cold.probe=await read(' + JSON.stringify('(' + inspect.toString() + ')()') + ');',
    ),
  )
  const { cold } = await launch(dir, true)
  assert.equal(cold.hash, edit.after)
  assert.deepEqual(fs.readFileSync(file), bytes)
  return { dir, ...cold }
}

async function upstream(input, prompt, steps) {
  const calls = steps.map(({ name, args }) => ({
    name: name.slice(5),
    id: 'fixture-' + name.slice(5),
    input: args,
  }))
  // Extend only the model's one-call script. The original assertion still checks the first receipt.
  const { createDriver } = driver(
    'updesk',
    '1d84ea7bf5f1ffdb044a8e7d68cd1533e6dbe4ed3710dbaa181362a652ecb022',
    (src) =>
      src
        .slice(0, src.indexOf('module.exports='))
        .replace(
          "const call={id:'fixture-'+name,name,input:args}",
          'const calls=' + JSON.stringify(calls),
        )
        .replace(
          'if(record.turns.length===1){',
          'const call=calls[record.turns.length-1];if(call){',
        )
        .replace('t.name===name', 't.name===call.name') + 'return {createDriver}',
  )
  const d = await createDriver()
  try {
    const { after, ...meta } = await d.run({
      before: input,
      prompt,
      name: calls[0].name,
      args: calls[0].input,
    })
    const { debug } = JSON.parse(fs.readFileSync(path.join(meta.out, 'result.json'), 'utf8'))
    const turns = debug.record.turns
    assert.equal(turns.length, calls.length + 1)
    for (const [i, call] of calls.entries()) {
      const r = turns[i + 1].result.at(-1)
      assert.equal(r.id, call.id)
      assert.equal(r.name, call.name)
      assert(!r.isError && r.output.trim(), r.output)
    }
    assert.equal(meta.input, sha(input))
    return { after, meta }
  } finally {
    await d.close()
  }
}
module.exports = { run, reopen, upstream, sha }
