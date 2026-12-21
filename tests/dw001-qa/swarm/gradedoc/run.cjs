// Offline proof for the isolated single-send desktop scenario. No transcript is printed.
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { strict: assert } = require('node:assert')
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')
const inputs = ['draft.docx', 'source.md', 'data.xlsx', 'rules.pdf', 'apparatus.png', 'texture-a.png', 'texture-b.png']
const doc = '终稿.docx', pdf = '终稿.pdf'
const known = [...inputs, doc, pdf]
const only = (xs) => xs.length === 1 ? xs[0] : undefined
const unique = (xs) => xs.every((x) => typeof x.id === 'string' && x.id) && new Set(xs.map(x => x.id)).size === xs.length
const same = (a, b) => typeof a === 'string' && !!a && !path.relative(path.resolve(a), b)
const json = (s) => { try { return JSON.parse(s) } catch { return null } }
const tools = new Set(('Read view_image LS Glob Grep TodoWrite TaskCreate TaskUpdate TaskGet TaskList EnterPlanMode ExitPlanMode tool_search Bash Edit Write ' +
  'docx_create docx_insert_content docx_replace_blocks docx_replace_selection docx_apply_ops docx_read_blocks docx_get_context docx_read_comments ' +
  'docx_accept_changes docx_reject_changes docx_read_revisions docx_add_comment docx_reply_comment docx_resolve_comment docx_delete_comment ' +
  'docx_insert_footnote docx_insert_endnote docx_read_notes docx_delete_note docx_edit_note docx_insert_chart docx_edit_chart docx_set_header_footer ' +
  'docx_set_page_setup docx_insert_section_break docx_list_styles docx_define_style docx_set_watermark docx_insert_text_box docx_insert_picture ' +
  'docx_insert_image docx_write_document docx_export_pdf').split(' '))


// Foreground runs have no instrumented Host or private-desktop exit receipt.
// Only compare independent process checks to the exact observation bytes they cover.
function foregroundEvidence(raw, checked, main) {
  const observed = json(raw?.toString('utf8').replace(/^\uFEFF/, ''))
  const win = only(main.filter(e => e.event === 'window')), sent = only(main.filter(e => e.event === 'sent'))
  const activeWindow = !!(win?.visible === true && win.focused === true && Date.parse(win.time) <= Date.parse(sent?.time))
  const submitted = !!(sent?.workspace === true && sent.matches === true)
  const pids = [observed?.mainPid, observed?.hostPid, observed?.cliPid]
  const utc = (s) => typeof s === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,7})?Z$/.test(s) &&
    Number.isFinite(Date.parse(s)) && Date.parse(s) <= Date.now()
  const processRecord = !!(pids.every(n => Number.isSafeInteger(n) && n > 0) && new Set(pids).size === 3 &&
    observed?.appServer === true && utc(observed.at) && Date.parse(observed.at) >= Date.parse(win?.time))
  const processVerified = !!(processRecord && checked && sha(raw) === checked.observationSha256 &&
    utc(checked.checkedAt) && Date.parse(checked.checkedAt) >= Date.parse(observed.at) &&
    ['expectedProcessTypes','realParentChain','sameWorkspace','cliServer','aliveAtObservation'].every(k => checked[k] === true))
  return { activeWindow, submitted, processRecord, processVerified,
    modelAsRecorded: processRecord && observed.model === 'gpt-6.3-astra' }
}


// No text, status labels or file contents are inferred from lengths or frame visibility.
function paneEvidence(raw, main) {
  const start = Date.parse(only(main.filter(e => e.event === 'sent'))?.time)
  const lines = raw?.toString('utf8').split(/\r?\n/).filter(Boolean) || []
  const frames = lines.map(json).filter(f => Number.isSafeInteger(f?.at) && f.at >= start &&
    Number.isFinite(f.width) && f.width > 0 && typeof f.right === 'boolean' &&
    Number.isSafeInteger(f.draftChars) && f.draftChars >= 0 && typeof f.rendered === 'boolean')
  const right = frames.filter(f => f.right).sort((a, b) => a.at - b.at)
  const drafts = right.filter(f => f.draftChars > 0)
  const stream = main.filter(e => e.event === 'draft-text' && Date.parse(e.time) >= start &&
    Number.isSafeInteger(e.length) && e.length >= 0)
  const saves = main.filter(e => e.event === 'draft-saved' && Date.parse(e.time) >= start &&
    Number.isSafeInteger(e.bytes) && e.bytes > 0)
  const displayed = right.filter(f => f.rendered)
  const peak = (rows, key) => rows.length ? rows.reduce((max, row) => Math.max(max, row[key]), 0) : null
  const widths = right.map(f => Math.round(f.width * 100) / 100)
  return {
    layoutRecorded: !!raw, validSamples: frames.length, excludedSamples: lines.length - frames.length,
    rightSamples: right.length, lastWidthPx: widths.at(-1) ?? null,
    minWidthPx: widths.length ? widths.reduce((a, b) => Math.min(a, b)) : null,
    maxWidthPx: widths.length ? widths.reduce((a, b) => Math.max(a, b)) : null,
    textSamples: drafts.length, peakVisibleDraftLength: peak(drafts, 'draftChars'),
    visibleLengthIncreases: drafts.filter((f, i) => i && f.at > drafts[i-1].at && f.draftChars > drafts[i-1].draftChars).length,
    streamEvents: stream.length, peakStreamLength: peak(stream, 'length'),
    saveEvents: saves.length, lastSavedBytes: saves.at(-1)?.bytes ?? null,
    renderedSamples: displayed.length,
    renderedAfterLastSave: saves.length ? displayed.filter(f => f.at >= Date.parse(saves.at(-1).time)).length : null,
  }
}

// Only aggregate native editor measurements. A clean frame alone does not prove persistence.
function nativeEvidence(editor, main, trace, journal, disk) {
  const sent = Date.parse(only(main.filter(e => e.event === 'sent'))?.time)
  const samples = editor?.toString('utf8').split(/\r?\n/).filter(Boolean).map(json) || []
  const valid = samples.filter(f => Number.isSafeInteger(f?.at) && f.at >= sent &&
    Number.isFinite(f.width) && f.width > 0 && Number.isSafeInteger(f.characters) && f.characters >= 0 &&
    ['right','editable','ribbon','target','extraPreview'].every(k => typeof f[k] === 'boolean')).sort((a,b) => a.at-b.at)
  const right = valid.filter(f => f.right)
  const native = right.filter(f => f.editable && f.ribbon && f.target && !f.extraPreview &&
    Number.isSafeInteger(f.blocks) && f.blocks > 0 && typeof f.dirty === 'boolean')
  const clean = native.filter(f => !f.dirty)
  const last = native.at(-1)
  const versions = journal?.versions || []
  const final = versions.at(-1)
  const versionMatches = !!(final && disk?.sha256 === final.sha256 && disk?.bytes === final.bytes)
  const writes = trace.filter(t => t.file === doc && t.status === 'returned' &&
    ((t.effect === 'created' && t.tool === 'docx_create') || (t.effect === 'applied' && t.tool.startsWith('docx_'))))
  const first = writes.find(e => e.effect === 'created')
  const measured = writes.filter(e => e.effect === 'applied' && e.n > first?.n && Number.isSafeInteger(e.savedBlocks))
  const windows = measured.map(e => {
    const started = main.filter(v => v.event === 'probe' && v.type === 'tool_call_start')[e.n-1]
    const start = Date.parse(started?.time)
    const stop = Date.parse(only(main.filter(v => v.event === 'probe' && v.type === 'tool_call_complete' && v.id === started?.id))?.time)
    return { n:e.n, blocks:e.savedBlocks, start, stop }
  })
  const correlated = []
  for (let i=1; i<versions.length; i++) {
    const version = versions[i]
    // Do not assign one disk change to several overlapping requests or vice versa.
    const inside = (v, w) => w.start <= v.modifiedMs && v.modifiedMs < w.stop + 1
    const candidate = only(windows.filter(w => inside(version, w)))
    if (!candidate || !only(versions.filter(v => inside(v,candidate)))) continue
    const next = versions[i+1]?.modifiedMs ?? (versionMatches ? Infinity : version.at)
    const prior = native.some(f => f.at <= candidate.start && candidate.start-f.at <= 3000)
    const after = clean.some(f => f.at >= candidate.stop && f.at < next &&
      f.at-candidate.stop <= 3000 && f.blocks === candidate.blocks)
    correlated.push({ n:candidate.n, diskVersion:i+1, nativeBefore:prior, cleanAfter:after })
  }
  const paired = correlated.filter(x => x.nativeBefore && x.cleanAfter)
  return {
    measured: !!editor, validSamples:valid.length, excludedSamples:samples.length-valid.length,
    rightSamples:right.length, editableTargetWithRibbon:native.length,
    extraPreviewSamples:valid.filter(f => f.extraPreview).length, cleanSamples:clean.length,
    dirtySamples:native.length-clean.length,
    last: last ? { characters:last.characters, blocks:last.blocks, dirty:last.dirty, widthPx:Math.round(last.width*100)/100 } : null,
    appliedReceipts: writes.filter(w => w.effect === 'applied').length,
    structuralReceiptsAfterCreate: measured.length,
    observedVersions: versions.length, distinctHashes:new Set(versions.map(v => v.sha256)).size,
    observerClosed: journal?.closed ?? false, observerReadGaps: journal?.missed ?? null,
    latestHashMatches: versionMatches, correlated, pairedCleanSaves:paired.length,
    multipleCorroboratedSaves: paired.length >= 2 && versionMatches,
  }
}

function versionJournal(raw, observationHash, launchHash) {
  if (!raw) return undefined
  const rows = raw.toString('utf8').split(/\r?\n/).filter(Boolean).map(json)
  const begin = rows.shift()
  assert(begin?.event === 'begin' && begin.observationSha256 === observationHash && begin.launchSha256 === launchHash)
  const end = rows.at(-1)?.event === 'end' ? rows.pop() : undefined
  let previous = begin
  for (const e of rows) {
    assert(e?.event === 'version' && Number.isSafeInteger(e.at) && e.at >= previous.at &&
      /^[a-f0-9]{64}$/.test(e.sha256) && e.sha256 !== previous.sha256 && e.bytes > 0 && Number.isSafeInteger(e.bytes) &&
      Number.isFinite(e.modifiedMs) && e.modifiedMs <= e.at+1 && (!previous.modifiedMs || e.modifiedMs > previous.modifiedMs))
    previous = e
  }
  if (end) assert(end.count === rows.length && Number.isSafeInteger(end.missed) && end.missed >= 0)
  return { versions: rows, closed: !!end, missed:end?.missed }
}

function snapshot(root) {
  // Only a sibling oneshot test tree. Reject path redirection and avoid reading unrelated chats.
  const base = path.resolve(__dirname, '../../../../../oneshot/.tmp')
  assert(same(path.dirname(root), base) && /^dw001-loopback-[a-z0-9]{6}$/i.test(path.basename(root)))
  const checked = (entry, directory = false) => {
    const info = fs.lstatSync(entry)
    assert(!info.isSymbolicLink() && same(fs.realpathSync.native(entry), entry))
    assert(directory ? info.isDirectory() : info.isFile() && info.nlink === 1)
    return entry
  }
  checked(root, true)
  const read = (file) => fs.readFileSync(checked(path.join(root, file)))
  const optional = (file) => fs.existsSync(path.join(root, file)) ? read(file) : undefined
  const launch = JSON.parse(read('launch.json'))
  const workspace = checked(path.join(root, 'workspace'), true)
  assert(same(launch.filePath, path.join(workspace, 'size.docx')) && typeof launch.prompt === 'string' && launch.prompt.trim())
  assert.deepEqual(Object.keys(launch.orig).sort(), [...inputs].sort())
  const expected = {}
  for (const name of inputs) {
    expected[name] = sha(fs.readFileSync(checked(path.join(__dirname, '..', inputs.indexOf(name) < 2 ? 'onedata' : 'aidata', name))))
  }
  assert.deepEqual(launch.orig, expected)
  const files = {}
  for (const name of known) {
    const bytes = optional(path.join('workspace', name))
    if (bytes) files[name] = { bytes: bytes.length, sha256: sha(bytes) }
  }
  const source = fs.readFileSync(path.join(__dirname, '../onedata/source.md'), 'utf8')
  const lines = file => read(file).toString('utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse)
  const main = lines('main.jsonl')
  const isForeground = main.some(e => e.event === 'window') && !fs.existsSync(path.join(root, 'agent.jsonl'))
  const agent = isForeground ? [] : lines('agent.jsonl')
  const sent = main.filter(x => x.event === 'sent')
  let sid = sent[0]?.sid, foreground, editor, versions
  if (isForeground) {
    const observation = optional('process-observation.json')
    const digest = observation && sha(observation)
    const checks = [require('./MTHFl3.process.json'),require('./LHqr6B.process.json'),require('./pBboGX.process.json')]
      .find(item => item.observationSha256 === digest)
    foreground = foregroundEvidence(observation, checks, main)
    editor = optional('editor.jsonl')
    if (foreground.processVerified) {
      const journalPath = path.resolve(__dirname,'../../../../../gradedoc/.tmp/gradedoc-observation',digest+'.jsonl')
      if (fs.existsSync(journalPath)) {
        versions = versionJournal(fs.readFileSync(checked(journalPath)), digest, sha(read('launch.json')))
      }
    }
    if (editor || versions || fs.existsSync(path.join(root,'layout.jsonl')) || main.some(e => e.event === 'draft-text' || e.event === 'draft-saved'))
      foreground.pane = paneEvidence(optional('layout.jsonl'), main)
    const index = JSON.parse(read('profile/sessions/index.json'))
    // Saving can clear activeLeafId in a running desktop session. When available,
    // use the exact IPC session and still require its workspace and matching journal.
    const entry = only(index.filter(e => same(e.workspacePath, workspace) && e.messageCount > 0 &&
      (sid === undefined ? e.activeLeafId : e.id === sid)))
    assert(entry && sent.length === 1 && (sid === undefined || sid === entry.id))
    foreground.sessionIdMatched = sid === undefined ? null : true
    sid = entry.id
    foreground.activeLeafId = entry.activeLeafId
  }
  assert(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(sid) && (isForeground || sent.every(e => e.sid === sid)))
  const projects = checked(path.join(root, 'profile/sessions/projects'), true)
  const candidates = fs.readdirSync(projects, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.isSymbolicLink())
    .map(e => path.join(checked(path.join(projects, e.name), true), sid + '.jsonl'))
    .filter(f => fs.existsSync(f))
  assert.equal(candidates.length, 1)
  const events = lines(path.relative(root, candidates[0]))
  assert(events.every(e => e.sessionId === sid))
  if (foreground) {
    foreground.leafMatches = foreground.activeLeafId ?
      foreground.activeLeafId === only(events.filter(e => e.type === 'turn-start'))?.assistantMessageId : null
    delete foreground.activeLeafId
  }
  const native = optional('native.log')?.toString('utf8') || ''
  return { workspace, main, agent, events, foreground, editor, versions, prompt: launch.prompt, expected, files, source,
    closed: /desktopClosed=True/.test(native),
    exited: /visible=0 foreground=0 tcp=0 udp=0 exit=0\b/.test(native) && /remainingBeforeJobClose=0\b/.test(native),
    pass: json(optional('pass.json')), receipt: json(optional('receipt.json')) }
}

function analyze({ workspace, main, agent, events, foreground, editor, versions, prompt, expected, files, source, closed, exited, pass, receipt }) {
  const me = name => main.filter(x => x.event === name)
  const probe = type => me('probe').filter(x => x.type === type)
  const rows = type => events.filter(x => x.type === type)
  const sent = me('sent')
  const ipc = me('ipc').filter(e => e.channel === 'agent:send-message')
  const user = only(rows('user')), turn = only(rows('turn-start'))
  const promptMatches = !!user && user.message?.role === 'user' && user.message.content === prompt
  const ipcSeen = !!(ipc.length === 1 && ipc[0].ok && ipc[0].main)
  const oneSubmission = !!(sent.length === 1 && sent[0].matches !== false &&
    (foreground ? foreground.submitted && (foreground.leafMatches === true ||
      (foreground.leafMatches === null && foreground.sessionIdMatched === true)) : ipcSeen) &&
    probe('turn_started').length === 1 && promptMatches && turn && turn.runId && turn.assistantMessageId && user.uuid && turn.userMessageId === user.uuid &&
    same(user.cwd, workspace) && same(turn.cwd, workspace) && !user.steerRunId && !turn.attachments?.length)
  const launched = agent.filter(x => x.event === 'appServerLaunched' && Number.isInteger(x.pidChild) &&
    me('utility').some(u => Number.isInteger(u.pidChild) && u.pidChild === x.pid))
  const committed = !!turn && rows('turn-commit').some(e => e.runId === turn.runId && e.leafUuid === turn.assistantMessageId)
  const end = rows('assistant').find(e => e.uuid === turn?.assistantMessageId)?.message
  const saved = rows('turn-snapshot').filter(e => e.runId === turn?.runId && e.assistant?.id === turn?.assistantMessageId).at(-1)?.assistant
  const assistant = end?.toolCalls && end?.toolResults ? end : saved
  const starts = probe('tool_call_start'), completions = probe('tool_call_complete')
  const calls = assistant?.toolCalls || [], results = assistant?.toolResults || []
  const locate = (s) => typeof s === 'string' && s ? known.find(n => same(path.resolve(workspace, s), path.join(workspace, n))) || 'other' : undefined
  const sourceLines = source.split(/\r?\n/).map(s => s.trim()).filter(s => s.length > 2)
  let coveredLines = 0, commentsCountOnly = false
  const trace = starts.map((e, i) => {
    const call = only(calls.filter(t => t.id === e.id))
    const done = only(completions.filter(t => t.id === e.id))
    const result = only(results.filter(t => t.toolCallId === e.id))
    const linked = !!call && call.name === e.tool && !!done && !!result && result.name === e.tool &&
      done.ms >= e.ms && typeof done.refused === 'boolean' && result.isError === done.refused
    const status = linked ? (result.isError ? 'error' : 'returned') : !done && !result ? 'pending' : 'unverified'
    const args = call?.arguments || {}
    const file = locate(args.filePath || args.file_path || (e.tool === 'view_image' ? args.path : undefined))
    const image = /^(docx_insert_picture|docx_insert_image)$/.test(e.tool) ? locate(args.url) : undefined
    const output = e.tool === 'docx_export_pdf' ? locate(args.outputPath) : undefined
    const approval = probe('approval_required').some(x => x.id === e.id)
    const code = status === 'error' && ['IO_FAILED','INVALID_INPUT','INVALID_OP_BATCH','GRANT_DENIED','NO_ANCHOR','PROTECTED',
      'STALE_RANGE','TARGET_EXISTS','UNSAFE_ROUNDTRIP','INVALID_INSERT','CANCELED','OUTCOME_UNKNOWN'].includes(result.error) ? result.error : undefined
    const value = status === 'returned' && typeof result.output === 'string' ? result.output : ''
    const payload = json(value)
    const action = payload?.status ?? value
    const effect = ['created', 'applied', 'read', 'unchanged', 'planned'].includes(action) ? action :
      e.tool === 'docx_create' && /^Created DOCX with \d+ blocks/.test(value) ? 'created' : undefined
    if (e.tool === 'Read' && file === 'source.md')
      coveredLines = Math.max(coveredLines, sourceLines.filter(l => value.includes(l)).length)
    if (e.tool === 'docx_read_comments' && file === 'draft.docx' && payload?.status === 'read' &&
        Object.keys(payload).every(k => ['blocks','status'].includes(k))) commentsCountOnly = true
    const printed = e.tool === 'docx_export_pdf' && file === doc && output === pdf && locate(payload?.outputPath) === pdf &&
      files[pdf]?.bytes > 0 && payload?.bytes === files[pdf].bytes && Number.isSafeInteger(payload.pages) && payload.pages > 0
    const savedBlocks = (editor || versions) && effect === 'applied' && file === doc &&
      Number.isSafeInteger(payload?.blocks) && payload.blocks > 0 && Number.isSafeInteger(payload?.deltaBlocks) &&
      Array.isArray(payload?.structure) && payload.structure.length ? payload.blocks : undefined
    return { n:i + 1, savedBlocks, tool: tools.has(e.tool) ? e.tool : 'other', status, file, image, output, effect, code, approval,
      pages: printed ? payload.pages : undefined }
  })
  const count = status => trace.filter(e => e.status === status).length
  const linkedAll = unique(starts) && unique(completions) && starts.length === completions.length &&
    calls.length === starts.length && results.length === starts.length && count('returned') + count('error') === starts.length
  const state = probe('status_change').at(-1)?.status
  const ended = committed && closed && exited && pass && receipt && ['completed','idle'].includes(state) &&
    !probe('error').length && !me('fail').length && !rows('turn-interrupted').length
  const foregroundStage = rows('turn-interrupted').length || state === 'error' || probe('error').length ? 'foreground-error' :
    committed && ['completed','idle'].includes(state) ? 'foreground-turn-finished' :
    committed ? 'foreground-committed-only' : 'foreground-open-turn'
  const stage = foreground ? foregroundStage : ended ? 'finished' : closed || rows('turn-interrupted').length ? 'interrupted' : 'running-or-unclosed'
  const unchanged = inputs.every(n => expected[n] === files[n]?.sha256)
  const created = trace.find(e => e.tool === 'docx_create' && e.effect === 'created' && e.file === doc)
  const exported = trace.find(e => e.pages)
  const edits = trace.filter(e => e.file === doc && ['applied','created'].includes(e.effect))
  const fileWrites = me('fs-write').filter(e => locate(path.resolve(workspace, '..', e.file)) === doc).length
  const corresponds = !!(files[doc]?.bytes && created && exported && edits.at(-1)?.n < exported.n &&
    fileWrites && me('pdf-window').length && receipt?.outputs?.includes(doc) && receipt.outputs.includes(pdf))
  const imageInputs = [...new Set(trace.filter(e => e.file === doc && e.effect === 'applied' && inputs.includes(e.image)).map(e => e.image))]
  const outputReceiptsMatch = !!(files[doc]?.bytes && created && exported && edits.at(-1)?.n < exported.n)
  const nativeEditor = (editor || versions) ? nativeEvidence(editor,main,trace,versions,files[doc]) : undefined
  const foregroundAudit = foreground && { ...foreground, nativeEditor, outputReceiptsMatch,
    linkedTurn: !!(oneSubmission && foreground.activeWindow && foreground.processVerified &&
      foregroundStage === 'foreground-turn-finished' && unchanged && linkedAll && sourceLines.length === coveredLines),
    desktopEvidence: { ipcSeen, agentLaunch: launched.length > 0, exitReceipt: !!(closed && exited),
      passRecord: !!pass, receipt: !!receipt, docxWrite: fileWrites > 0, pdfWindow: me('pdf-window').length > 0 } }
  const coherent = !!(ended && oneSubmission && launched.length && unchanged && linkedAll && corresponds && sourceLines.length === coveredLines)
  return { stage, coherent, ...(foregroundAudit && { foreground: foregroundAudit }), submissions: { sent: sent.length, users: rows('user').length, turns: rows('turn-start').length,
    promptMatches, ipcPromptMatches: !foreground && typeof sent[0]?.matches === 'boolean' ? sent[0].matches : null, oneSubmission, appServerLaunches: launched.length, committed },
    evidence: { unchanged, sourceLines: sourceLines.length, coveredLines, commentsCountOnly, imageInputs, docxWriteEvents: fileWrites,
      pdfWindows: me('pdf-window').length, corresponds, files },
    tools: { starts: starts.length, completions: completions.length, returned: count('returned'), errors: count('error'),
      pending: count('pending'), unverified: count('unverified'), linkedAll, trace } }
}

module.exports = { analyze, foregroundEvidence, paneEvidence, nativeEvidence, versionJournal }
if (require.main === module) {
  try {
    const report = analyze(snapshot(path.resolve(process.argv[2])))
    console.log(JSON.stringify(report, null, 2))
    if (!report.coherent) process.exitCode = 2
  } catch {
    console.error('Cannot verify isolated synthetic run. Check the run directory and complete JSONL records.')
    process.exitCode = 1
  }
}
