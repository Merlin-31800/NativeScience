const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { analyze } = require('./run.cjs')

// In memory only. The receipts exercise correlation, not actual model or document behavior.
function sample() {
  const workspace = path.resolve('synthetic', 'workspace')
  const prompt = 'private sample prompt'
  const doc = '终稿.docx', pdf = '终稿.pdf'
  const main = [
    { event: 'sent', matches: true },
    { event: 'ipc', main: true, ok: true, channel: 'agent:send-message' },
    { event: 'utility', pidChild: 8 },
    { event: 'probe', type: 'turn_started' },
    { event: 'fs-write', file: path.join('workspace', doc) },
    { event: 'pdf-window' },
    { event: 'probe', type: 'status_change', status: 'completed' },
  ]
  const toolCalls = [], toolResults = []
  for (const [name, args, output] of [
    ['Read', { file_path: 'source.md' }, 'simulated source'],
    ['docx_create', { filePath: doc, content: 'private text' }, '{"status":"created"}'],
    ['docx_export_pdf', { filePath: doc, outputPath: pdf }, JSON.stringify({ outputPath: pdf, bytes: 500, pages: 3 })],
  ]) {
    const id = 'synthetic-id-' + toolCalls.length
    main.push({ event: 'probe', type: 'tool_call_start', tool: name, id, ms: 0 })
    main.push({ event: 'probe', type: 'tool_call_complete', id, refused: false, ms: 1 })
    toolCalls.push({ id, name, arguments: args })
    toolResults.push({ toolCallId: id, name, output, isError: false })
  }
  const events = [
    { type: 'turn-start', runId: 'r', userMessageId: 'u', assistantMessageId: 'a', cwd: workspace },
    { type: 'user', uuid: 'u', cwd: workspace, message: { content: prompt, role: 'user' } },
    { type: 'assistant', uuid: 'a', message: { toolCalls, toolResults, content: 'secret reply' } },
    { type: 'turn-commit', runId: 'r', leafUuid: 'a' },
  ]
  const expected = {}, files = { [doc]: { bytes: 1000 }, [pdf]: { bytes: 500 } }
  for (const n of ['draft.docx', 'source.md', 'data.xlsx', 'rules.pdf', 'apparatus.png', 'texture-a.png', 'texture-b.png']) {
    files[n] = { sha256: 'sample' }
    expected[n] = 'sample'
  }
  return { workspace, files, expected, source: 'simulated source', main, events, prompt,
    agent: [{ event: 'appServerLaunched', pid: 8, pidChild: 9 }],
    closed: true, exited: true, pass: {}, receipt: { outputs: [doc,pdf] } }
}

test('complete correlation emits no user text or raw identifiers', () => {
  const result = analyze(sample())
  assert.equal(result.coherent, true)
  assert.doesNotMatch(JSON.stringify(result), /private|secret|synthetic-id|simulated source/)
})

test('missing, duplicate or conflicting receipts cannot prove a successful tool call', () => {
  for (const alter of [
    s => s.events[2].message.toolResults.pop(),
    s => s.main.pop(),
    s => s.main.push(s.main.at(-1)),
    s => { s.events[2].message.toolResults.at(-1).isError = true },
    s => { s.events[2].message.toolResults.at(-1).toolCallId = 'not-the-call' },
  ]) {
    const s = sample()
    alter(s)
    const result = analyze(s)
    assert.equal(result.coherent, false)
    assert.equal(result.tools.linkedAll, false)
  }
})

test('wrong prompt, extra turn, missing server, changed input, different export or abandoned run fail', () => {
  for (const alter of [
    s => { s.prompt += '!' },
    s => s.events.push(s.events[1]),
    s => s.agent.pop(),
    s => { s.files['draft.docx'].sha256 = 'changed' },
    s => { s.files['终稿.pdf'].bytes++ },
    s => { s.events[2].message.toolCalls[2].arguments.filePath = 'draft.docx' },
    s => { s.closed = false },
    s => s.events.pop(),
  ]) {
    const s = sample()
    alter(s)
    assert.equal(analyze(s).coherent, false)
  }
})

test('foreground process evidence needs a hash match, distinct IDs and an independent process check', () => {
  const { foregroundEvidence } = require('./run.cjs')
  const at = '2020-01-01T12:00:00.1234567Z'
  const record = { at, mainPid: 10, hostPid: 11, cliPid: 12, appServer: true, model: 'gpt-6.3-astra' }
  const bytes = Buffer.from(JSON.stringify(record))
  const checks = {
    checkedAt: at, observationSha256: require('node:crypto').createHash('sha256').update(bytes).digest('hex'),
    expectedProcessTypes: true, realParentChain: true, sameWorkspace: true, cliServer: true, aliveAtObservation: true,
  }
  const main = [{ event:'window', visible:true, focused:true, time:at }, { event:'sent', matches:true, workspace:true, time:at }]
  assert(foregroundEvidence(bytes,checks,main).processVerified)
  assert(!foregroundEvidence(bytes,undefined,main).processVerified)
  assert(!foregroundEvidence(Buffer.concat([bytes,Buffer.from(' ')]),checks,main).processVerified)
  assert(!foregroundEvidence(Buffer.from(JSON.stringify({ ...record, cliPid: 11 })),checks,main).processRecord)
  assert(!foregroundEvidence(bytes,{ ...checks, realParentChain:false },main).processVerified)
  assert(!foregroundEvidence(bytes,{ ...checks, checkedAt:'2000-01-01T00:00:00Z' },main).processVerified)
  assert(!foregroundEvidence(undefined,checks,main).processVerified)
})

test('foreground open and committed turns do not fabricate desktop receipts', () => {
  const s = sample()
  s.foreground = { submitted:true, activeWindow:true, leafMatches:true, processVerified:true }
  s.main = s.main.filter(e => !['ipc','utility','pdf-window','fs-write'].includes(e.event))
  s.agent = []
  s.pass = s.receipt = s.closed = s.exited = undefined
  const commit = s.events.pop()
  assert.equal(analyze(s).stage,'foreground-open-turn')
  s.events.push(commit)
  const report = analyze(s)
  assert.equal(report.stage,'foreground-turn-finished')
  assert(report.foreground.linkedTurn && report.foreground.outputReceiptsMatch)
  assert(!report.coherent && !report.evidence.corresponds)
  assert(Object.values(report.foreground.desktopEvidence).every(v => v === false))
  s.foreground.leafMatches = false
  assert(!analyze(s).submissions.oneSubmission)
})

test('right-pane samples distinguish visible lengths, save events and post-save frame flags', () => {
  const { paneEvidence } = require('./run.cjs')
  const start = Date.parse('2025-01-01T00:00:00Z')
  const at = n => new Date(start + n).toISOString()
  const main = [
    { event:'sent', time:at(0) },
    { event:'draft-text', time:at(1), length:20 },
    { event:'draft-saved', time:at(4), bytes:4073 },
  ]
  const frames = [-1,1,2,3,4,5].map(i => ({ at:start+i, right:i!==3, width:i===4 ? 0 : 599.75,
    draftChars: i<3 ? i*10 : 0, rendered:i>=2, label:'sensitive' }))
  const data = frames.map(e => JSON.stringify(e)).join('\n') + '\n{'
  const result = paneEvidence(data,main)
  assert.equal(result.validSamples,4)
  assert.equal(result.excludedSamples,3)
  assert.equal(result.rightSamples,3)
  assert.equal(result.visibleLengthIncreases,1)
  assert.equal(result.peakVisibleDraftLength,20)
  assert.equal(result.lastSavedBytes,4073)
  assert.equal(result.renderedSamples,2)
  assert.equal(result.renderedAfterLastSave,1)
  assert(!JSON.stringify(result).includes('sensitive'))
  const absent = paneEvidence(undefined,main.slice(0,2))
  assert(!absent.layoutRecorded)
  assert.equal(absent.rightSamples,0)
  assert.equal(absent.renderedAfterLastSave,null)
})

test('missing active leaf is only acceptable with an independently matched IPC session', () => {
  const s = sample()
  s.foreground = { submitted:true, activeWindow:true, leafMatches:null, processVerified:true }
  assert(!analyze(s).submissions.oneSubmission)
  s.foreground.sessionIdMatched = true
  assert(analyze(s).submissions.oneSubmission)
  s.foreground.leafMatches = false
  assert(!analyze(s).submissions.oneSubmission)
})

function editorFixture() {
  const t = Date.parse('2025-01-01T00:00:00Z')
  const time = ms => new Date(t + ms).toISOString()
  const main = [{event:'sent', time:time(0)}]
  const trace = []
  for (const [n,start,end] of [[1,20,80],[2,1000,1300],[3,2000,2200]]) {
    main.push({event:'probe', type:'tool_call_start', id:n, time:time(start)})
    main.push({event:'probe', type:'tool_call_complete', id:n, time:time(end)})
    trace.push({n, tool:n===1 ? 'docx_create' : 'docx_insert_content', status:'returned',
      effect:n===1 ? 'created' : 'applied', file:'终稿.docx', savedBlocks:n})
  }
  const frames = [500,1700,2500].map((ms,i) => ({
    at:t+ms, width:700, right:true, editable:true, ribbon:true, extraPreview:false, characters:100,
    blocks:i+1, dirty:false, target:true,
  }))
  const journal = {versions:[50,1100,2100].map((ms,i) => ({modifiedMs:t+ms, at:t+ms+100, sha256:String(i).repeat(64), bytes:100+i}))}
  return { main, trace, frames, journal, disk:journal.versions.at(-1) }
}

test('two individual saved edits require a real editor and a matching disk version after creation', () => {
  const { nativeEvidence } = require('./run.cjs')
  const check = s => nativeEvidence(s.frames.map(e => JSON.stringify(e)).join('\n'),s.main,s.trace,s.journal,s.disk)
  const sample = check(editorFixture())
  assert.equal(sample.pairedCleanSaves,2)
  assert.equal(sample.multipleCorroboratedSaves,true)
  for (const alter of [
    s => { s.frames[1].dirty = true },
    s => { s.frames[2].extraPreview = true },
    s => { s.frames[0].editable = false },
    s => { s.frames[1].ribbon = false },
    s => { s.frames[2].target = false },
    s => { s.frames[2].blocks = 1 },
    s => { s.disk = {bytes:102, sha256:'different'} },
    s => { s.journal.versions[2].modifiedMs += 2000 },
    s => { s.journal = undefined },
    s => { s.trace[2].status = 'unverified' },
    s => { s.main[4].time = s.main[6].time },
  ]) {
    const s = editorFixture()
    alter(s)
    assert.equal(check(s).multipleCorroboratedSaves,false)
  }
})

test('external version observations must match the launch and process records', () => {
  const { versionJournal } = require('./run.cjs')
  const versions = editorFixture().journal.versions.map(v => ({...v, event:'version'}))
  const log = [
    {event:'begin', at:0, observationSha256:'process', launchSha256:'launch'},
    ...versions, {event:'end', count:3, missed:0},
  ]
  const raw = () => log.map(e => JSON.stringify(e)).join('\n')
  assert.equal(versionJournal(raw(),'process','launch').versions.length,3)
  assert.throws(() => versionJournal(raw(),'wrong','launch'))
  assert.throws(() => versionJournal(raw(),'process','wrong'))
  log[2].sha256 = log[1].sha256
  assert.throws(() => versionJournal(raw(),'process','launch'))
})
