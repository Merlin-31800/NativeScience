// Derived from GenOffice Docs 0688a850 (Copyright 2026 Mainfunc, Inc., Apache-2.0).
// Modified for Native Science DW-001. 2026-12-20: C1 sizing, per-document
// confirmation, decisions, revision controls and turn history. Apache-2.0.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentProps } from 'react'
import type { Editor } from '@tiptap/core'
import type { ChangeResult } from '@shared/docxWriting'
import { listRevisionEntries } from '../ai/revision-ops'
import { sameStoryRevision, storyName, type StoryRevision } from '../editor/revisions'
import { rolledBackReplies } from '../ai/writing'
import {
  connectWritingPanel, connectToolPanel, type ToolPreview, decideSuggestion, displayedRevisions, documentSelection, prepareAppend, prepareSelection,
  rollbackTurn, writingAvailability, watchWritingReceipts, writingReceiptRun,
  type ReceiptRun, type ReceiptStatus,
} from './DocumentWriting'
import { EditQueueCard } from '../ai/EditQueueCard'
import { useRevisionLabels } from './ReviewingPane'
import { useI18n } from '../i18n/locale'
import type { MindMapTreeNode } from '@genoffice/agent-core'
import { MindMapCard } from '../ai/MindMapCard'
import { mindMapText } from '../i18n/mind-map'
import { selectionMapInstruction, selectionMindMap } from '../ai/mind-map-tool'

/**
 * Resizable AI-panel width: the same clamp/load/save contract every app's
 * AiPanel carried by hand (docs/slides/pdf/markdown/html/sheets). The storage
 * key stays per-app so existing persisted widths migrate unchanged; slides
 * keeps its width session-only and uses only the clamp.
 */

export const AI_PANEL_WIDTH_DEFAULT = 360
export const AI_PANEL_WIDTH_MIN = 280

/** Hard ceiling, matching the widest panel any app allowed. */
export const AI_PANEL_WIDTH_MAX = 720

export function maxAiPanelWidth(): number {
  // The viewport can be transiently tiny (a WebContentsView is 0×0 until the
  // shell lays it out), so never let the ceiling drop below the minimum
  return Math.max(
    AI_PANEL_WIDTH_MIN,
    Math.min(AI_PANEL_WIDTH_MAX, Math.round(window.innerWidth * 0.6)),
  )
}

export function clampAiPanelWidth(w: number): number {
  return Math.min(Math.max(w, AI_PANEL_WIDTH_MIN), maxAiPanelWidth())
}

/**
 * Restores the persisted preference, or null when none is stored. Static
 * bounds only — clamping against the window here would bake a transiently
 * small viewport into the restored preference.
 */
export function loadAiPanelWidth(key: string): number | null {
  const saved = Number(localStorage.getItem(key))
  return Number.isFinite(saved) && saved > 0
    ? Math.min(Math.max(saved, AI_PANEL_WIDTH_MIN), AI_PANEL_WIDTH_MAX)
    : null
}

export function saveAiPanelWidth(key: string, width: number): void {
  localStorage.setItem(key, String(Math.round(width)))
}

type Props = Omit<ComponentProps<typeof EditQueueCard>, 'busy' | 'onSend'> & {
  open: boolean
  onOpen: (open: boolean) => void
  preset: { text: string; nonce: number; quote?: string; selectionId?: string } | null
  locked: boolean
  tracking: boolean
  setTracking: (on: boolean) => void
  count: number
  storyRevisions?: StoryRevision[]
  showStoryRevision?: (target: StoryRevision) => void
  applyAll: (action: 'accept' | 'reject') => void
}

const WIDTH_KEY = 'docs-ai-panel-width'

type Mode = 'mindmap' | 'ask' | 'suggest' | 'execute' | 'append'
type Preview = NonNullable<ReturnType<typeof prepareSelection>>
type Proposal = { preview: Preview; result: ChangeResult; id: string }
type Turn = { id: string; instruction: string; rolled?: boolean; truncated?: boolean }

// GenOffice Docs image chips adapted for the local-only DW-001 composer.
// No paths, base64 data or clipboard content enter the text-only request.
function LocalImage({ file, remove }: { file: File; remove: () => void }) {
  const { t } = useI18n()
  const [url, setUrl] = useState('')
  useEffect(() => {
    const local = URL.createObjectURL(file)
    setUrl(local)
    return () => URL.revokeObjectURL(local)
  }, [file])
  return <span className="ai-attachment-thumb">
    {url && <img src={url} alt={file.name} />}
    <button type="button" className="ai-attachment-thumb-remove"
      aria-label={t('aiRemoveAttachmentTitle')} onClick={remove}>×</button>
  </span>
}

function Consent({ editor, preview, cancel, confirm, zh }: {
  editor: Editor; preview: Preview | ToolPreview; cancel: () => void; confirm: (event: Event) => void; zh: boolean
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [waiting, setWaiting] = useState(false)
  const { t } = useI18n()
  useLayoutEffect(() => {
    const node = dialog.current!
    // Re-project PM after Chromium moved the native range into the composer.
    if (preview.isCurrent()) editor.view.focus()
    node.showModal()
    return () => {
      node.close()
      if (preview.isCurrent()) editor.view.focus()
    }
  }, [editor, preview])
  const tool = 'command' in preview ? preview : null
  const effect = tool ? (tool.mode === 'ask'
    ? tool.image ? (zh ? '仅读取所选图片的尺寸和布局，不发送图片内容' : 'Read selected picture size and layout only, without sending the image')
      : tool.table ? (zh ? '读取整表结构，不发送单元格正文' : 'Read table structure without cell text')
      : (zh ? '读取选区并返回给模型' : 'Return selection to model')
    : tool.mode === 'dryRun' ? (zh ? '仅预演，正文不变' : 'Preview only. No edits.')
    : (zh ? '执行选区修改' : 'Apply changes to selection'))
    : preview.mode === 'ask' ? (zh ? '仅提问，正文不变' : 'Ask only') :
    preview.mode === 'suggest' ? (zh ? '先看差异，接受后才写入' : 'Review before applying') :
    (zh ? '生成后直接写入选区' : 'Replace selection immediately')
  return (
    <dialog ref={dialog} className="ai-ask-pop dw-writing-confirm" data-tool={tool?.command}
      style={{ margin: 'auto', width: 440, maxWidth: '94vw', maxHeight: '85vh',
        overflow: 'auto', overflowWrap: 'anywhere', color: 'inherit', padding: 20 }}
      aria-label={effect} onCancel={e => { e.preventDefault(); cancel() }}
      onClose={e => { if (!e.currentTarget.open && tool) tool.cancel() }}>
      <strong>{effect}</strong>
      {tool && <div>
        <b>docx_{tool.command}</b> · {tool.mode}
        <div>{zh ? '运行号' : 'Run'}　{tool.runId}</div>
        <div>{zh ? '调用号' : 'Call'}　{tool.requestId}</div>
        <div>{zh ? '会话' : 'Session'}　{tool.session}</div>
        <div>{zh ? '文档' : 'Document'}　{tool.docId}</div>
        <div>{zh ? '代次 / 正文版本 / 侧部版本' : 'Generation / revision / side revision'}　{tool.generation} / {tool.revision} / {tool.sideRevision}</div>
      </div>}
      <div>{zh ? '接收方' : 'Recipient'}　{preview.recipient}</div>
      <div>{zh ? '模型' : 'Model'}　{preview.model}</div>
      {tool ? <>
        <div>{tool.image ? (zh ? '选中图片' : 'Selected picture') : tool.table ? (zh ? '选中整表' : 'Whole table') : (zh ? '正文选区' : 'Body selection')} [{tool.from}, {tool.to})　{tool.direction === 'forward' ? '→' : '←'}</div>
        {tool.image && <div>{zh ? '块索引' : 'Block index'} {tool.image.block} · {tool.image.widthEmu / 360000} × {tool.image.heightEmu / 360000} cm</div>}
        {!tool.table && !tool.image && <blockquote style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{tool.text}</blockquote>}
        <strong>{zh ? '完整操作参数' : 'Operation parameters'}</strong>
        <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', margin: 0 }}>{tool.parameters}</pre>
      </> : 'append' in preview && preview.append ?
        <div>{zh ? '仅发送指令，不发送正文。接受后追加至文末，位置在内容块之后' :
          'Send only this instruction. Append at document end after block'} #{preview.after}</div> :
        <>
          <div>{zh ? '仅发送以下选区和指令' : 'Only this selection and instruction'} [{preview.from}, {preview.to})</div>
          <blockquote style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{preview.text}</blockquote>
        </>}
      {'instruction' in preview && <div style={{ whiteSpace: 'pre-wrap' }}>{preview.instruction}</div>}
      {preview.mode !== 'ask' && preview.mode !== 'dryRun' && <strong>{preview.tracking ? (zh ? '保留修订' : 'Track changes') :
        (zh ? '直接应用，不保留修订' : 'Apply without tracking')}</strong>}
      <div className="ai-ask-pop-foot">
        <button type="button" className="ai-ask-cancel" onClick={cancel}>{t('appCancel')}</button>
        <button type="button" className="ai-ask-confirm" disabled={waiting} onClick={e => {
          if (!e.nativeEvent.isTrusted) return
          if (tool) setWaiting(true)
          confirm(e.nativeEvent)
        }}>
          {waiting ? (zh ? '正在核验' : 'Checking') : tool ?
            (tool.mode === 'ask' ? (zh ? '允许读取' : 'Allow read') :
              tool.mode === 'dryRun' ? (zh ? '确认预演' : 'Preview') : (zh ? '确认执行' : 'Apply')) :
            (zh ? '确认发送' : 'Confirm and send')}
        </button>
      </div>
    </dialog>
  )
}

function Difference({ result, append }: { result: ChangeResult; append: boolean }) {
  if (append) {
    // TL has validated the allowed HTML. Render only inert text, never inject HTML.
    const body = new DOMParser().parseFromString(result.diff ?? '', 'text/html').body
    return <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      {Array.from(body.children, (node, index) => <p key={index}>{node.textContent}</p>)}
    </div>
  }
  try {
    const [diff] = JSON.parse(result.diff ?? '')
    const styles = (runs: [number, string[]][]) => runs.map(([length, marks]) =>
      (marks.join(' + ') || '—') + ' × ' + length).join(' / ')
    return <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
      <del>{diff.before}</del><div><small>{styles(diff.styles[0])}</small></div>
      <ins>{diff.after}</ins><div><small>{styles(diff.styles[1])}</small></div>
    </div>
  } catch { return <div role="alert">INVALID_DIFF</div> }
}

const receiptLabels: Record<ReceiptStatus, [string, string]> = {
  verified: ['修改已核实', 'Change verified'], already: ['已符合，未写入', 'Already matched'],
  preview: ['仅预演', 'Preview only'], partial: ['部分完成', 'Partial'],
  unverified: ['尚未核实', 'Unverified'], failed: ['失败', 'Failed'],
  rejected: ['已拒绝', 'Denied'], stale: ['目标已失效', 'Stale target'],
  unsupported: ['不支持', 'Unsupported'], unmatched: ['未命中', 'No match'],
  stopped: ['已停止', 'Stopped'], read: ['读取回执', 'Read result'],
}
const formatTerms = new Map<string, string>([
  ['direct','直接设置'], ['characterStyle','字符样式'], ['paragraphStyle','段落样式'],
  ['defaultStyle','默认样式'], ['docDefaults','文档默认'], ['theme','主题'],
  ['mixed','混排'], ['unknown','未知'], ['unset','未设置'], ['unavailable','不可用'],
  ['restricted','受限'], ['fontSize','字号'], ['fontSizePt','字号（磅）'], ['bold','粗体'],
  ['font','字体'], ['borders','边框'], ['pt','磅'], ['value','值'], ['source','来源'],
  ['unit','单位'], ['runs','区间'], ['status','状态'], ['from','起点'], ['to','终点'],
  ['uniform','统一'], ['counts','分布'], ['requested','指定'], ['family','字体族'],
  ['italic','斜体'], ['eighthPt','八分之一磅'], ['hex','十六进制'], ['boolean','布尔值'],
  ['rowIndex','行'], ['columnIndex','列'], ['tableIndex','表'],
  ['NO_RECEIPT','缺少操作回执'], ['NO_READBACK','缺少实际读回值'], ['VALUE_MISMATCH','实际值与目标不一致或不可比'],
  ['INCOMPLETE_EVIDENCE','缺少核实所需的操作信息'], ['GRANT_DENIED','未获授权'],
  ['STALE_RANGE','选区已失效'], ['STALE_REVISION','文档版本已更新'], ['USER_STOPPED','用户停止'],
  ['UNSUPPORTED_RANGE','不支持此范围'], ['INVALID_INPUT','操作参数有误'], ['NOT_FOUND','未找到目标'],
  ['read_blocks','格式读取'], ['apply_ops','修改操作'], ['count','数量'],
  ['fontFamily','字体'], ['color','颜色'], ['grid','网格'], ['threeLine','三线表'], ['effective','有效值'],
  ['INVALID_GRID','表格网格无效'], ['CROSSES_HEADER','合并单元格跨越表头'],
  ['HEADER_RANGE','表头行范围不符'], ['NO_ORIGINAL','缺少原始表格'],
  ['CONFLICTING_TARGET','目标设置冲突'], ['DRY_RUN','仅预演'], ['NO_MATCH','未命中目标'],
  ['DUPLICATE_TARGET','重复指定目标'], ['ALREADY_MATCHES','已符合要求'],
  ['NO_CHANGE','文档未发生变化'], ['UNVERIFIED','无法核实修改'],
  ['UNKNOWN_READ_STATUS','无法确认读取状态'], ['CANCELED','操作已取消'],
  ['PROTECTED','文档受保护'], ['WRONG_DOCUMENT','当前文档已切换'],
  ['NOT_AUTHORIZED','未获授权'], ['TOOL_ERROR','工具执行失败'],
  ['MIXED','存在多种格式'], ['TOOL_FAILED','工具执行失败'], ['HOST_ERROR','宿主执行失败'],
  ['NO_TOOL_RESULT','未收到工具回执'], ['STALE_DOCUMENT','文档已失效'], ['NO_ANCHOR','无法确定原选区'],
  ['NO_SESSION','未绑定会话'], ['READ_ONLY','文档只读'], ['NO_PERMISSION','没有操作权限'],
  ['utf16','UTF-16 代码单元'], ['edges','边数（主格四边及表级六边）'],
  ['PARTIAL','部分操作未完成'],
])
const englishTerms = new Map<string, string>([
  ['direct','Direct setting'], ['characterStyle','Character style'], ['paragraphStyle','Paragraph style'],
  ['defaultStyle','Default style'], ['docDefaults','Document defaults'], ['unknown','Unknown'],
  ['fontSize','Font size'], ['fontSizePt','Font size (pt)'], ['fontFamily','Font'], ['bold','Bold'],
  ['italic','Italic'], ['borders','Borders'], ['threeLine','Three-line table'], ['eighthPt','eighths of a point'],
  ['read_blocks','Read formatting'], ['apply_ops','Formatting'], ['utf16','UTF-16 code units'],
  ['edges','Edges (four per primary cell and six per table)'],
  ['NO_RECEIPT','Missing tool receipt'], ['NO_READBACK','No value read back'],
  ['VALUE_MISMATCH','The actual and requested values differ or cannot be compared'],
  ['INCOMPLETE_EVIDENCE','Insufficient evidence to verify the change'], ['GRANT_DENIED','Permission denied'],
  ['STALE_RANGE','Selection expired'], ['STALE_REVISION','Document version changed'], ['USER_STOPPED','Stopped by user'],
  ['UNSUPPORTED_RANGE','Unsupported range'], ['INVALID_INPUT','Invalid parameters'], ['NOT_FOUND','Target not found'],
  ['INVALID_GRID','Invalid table grid'], ['CROSSES_HEADER','A merged cell spans the header boundary'],
  ['HEADER_RANGE','Invalid header row range'], ['NO_ORIGINAL','Original table unavailable'],
  ['CONFLICTING_TARGET','Conflicting targets'], ['DRY_RUN','Preview only'], ['NO_MATCH','No matching target'],
  ['DUPLICATE_TARGET','Duplicate target'], ['ALREADY_MATCHES','Already matched'],
  ['NO_CHANGE','Document unchanged'], ['UNVERIFIED','Could not verify the change'],
  ['UNKNOWN_READ_STATUS','Could not verify the read result'], ['CANCELED','Operation canceled'],
  ['PROTECTED','Document protected'], ['WRONG_DOCUMENT','Active document changed'],
  ['NOT_AUTHORIZED','Permission denied'], ['TOOL_ERROR','Tool failed'], ['PARTIAL','Some operations were incomplete'],
  ['MIXED','Mixed formatting'], ['TOOL_FAILED','Tool failed'], ['HOST_ERROR','Host failed'],
  ['NO_TOOL_RESULT','No tool result received'], ['STALE_DOCUMENT','Document expired'], ['NO_ANCHOR','Original selection unavailable'],
  ['NO_SESSION','No linked session'], ['READ_ONLY','Read-only document'], ['NO_PERMISSION','Permission denied'],
])

function receiptValue(value: unknown, zh: boolean, depth = 0): string {
  if (value == null || value === '' || depth > 8) return zh ? '未知' : 'Unknown'
  if (typeof value === 'boolean') return zh ? (value ? '开' : '关') : (value ? 'On' : 'Off')
  if (typeof value === 'string') return (zh ? formatTerms : englishTerms).get(value) ?? value
  if (typeof value === 'number') return String(value)
  const show = (v: unknown) => receiptValue(v, zh, depth + 1)
  if (Array.isArray(value)) return value.map(show).join(' / ') || show(null)
  if (typeof value === 'object' && 'value' in value) {
    const measurement = value as Record<string, unknown>
    const unit = ['pt','eighthPt'].includes(String(measurement.unit)) ? ' ' + show(measurement.unit) : ''
    const measure = (x: unknown) => show(x) + (typeof x === 'number' ? unit : '')
    const primary = measurement.status === 'mixed' ? show('mixed') :
      measurement.value == null ? show(measurement.status === 'uniform' ? null : measurement.status) :
      measure(measurement.value)
    const direct = measurement.direct == null ? (zh ? '未直接设置' : 'No direct setting') :
      (zh ? '直接值 ' : 'Direct ') + measure(measurement.direct)
    const source = measurement.source === 'mixed' ? (zh ? '多种来源' : 'Mixed sources') :
      measurement.source && measurement.source !== measurement.status &&
        measurement.source !== 'requested' && show(measurement.source)
    const counts = Array.isArray(measurement.counts) && measurement.counts.map(c =>
      measure(c?.value) + ' × ' + show(c?.count)).join(' / ')
    const table = measurement.unit === 'eighthPt'
    const lines = table && measurement.top != null && [measurement.top, measurement.header,
      measurement.bottom].map(x => typeof x === 'number' ? String(x / 8) + (zh ? ' 磅' : ' pt') : show(x)).join(' / ')
    return [primary, source,
      'direct' in measurement && measurement.source !== 'requested' && measurement.source !== 'mixed' &&
        measurement.direct !== measurement.value && !table && direct,
      measurement.styleChain && show(measurement.styleChain),
      lines && (zh ? '顶线 / 表头 / 底线 ' : 'Top / header / bottom ') + lines,
      table && measurement.headerRows != null && (zh ? '表头行数 ' : 'Header rows ') + show(measurement.headerRows),
      table && measurement.differentEdges != null && (zh ? '差异边数 ' : 'Different edges ') + show(measurement.differentEdges),
      table && measurement.tableEdges != null && (zh ? '其中表级 ' : 'Of which table-level ') + show(measurement.tableEdges),
      measurement.count != null && '× ' + show(measurement.count),
      measurement.from != null && measurement.to != null &&
        '[' + show(measurement.from) + ', ' + show(measurement.to) + ')',
      counts, measurement.runs && show(measurement.runs)]
      .filter(Boolean).join(' · ')
  }
  // Only display formatting evidence. Never dump the tool payload or document text.
  return Object.entries(value).filter(([key]) =>
    !/text|html|xml|path|grant|approval|token|secret|credential|password/i.test(key))
    .map(([key, v]) => {
      if (['row','column','rowIndex','columnIndex','tableIndex'].includes(key) &&
          typeof v === 'number' && v >= 0) return show(key) + ' ' + (v + 1)
      return show(key) + ' ' + show(v)
    }).join(' · ') || show(null)
}

/** One paged card for the active turn. Only the final summary is a live region. */
function ReceiptCard({ run, zh }: { run: ReceiptRun; zh: boolean }) {
  const [page, setPage] = useState(0)
  const pageSize = 5
  const pages = Math.max(1, Math.ceil(run.items.length / pageSize))
  const counts = new Map<ReceiptStatus, number>()
  for (const row of run.items) counts.set(row.status, (counts.get(row.status) ?? 0) + 1)
  const status = (key: ReceiptStatus) => receiptLabels[key][zh ? 0 : 1]
  const value = (x: unknown) => receiptValue(x, zh)
  const saves = {
    dirty: zh ? '有未保存的更改' : 'Unsaved changes',
    clean: zh ? '无待保存更改' : 'No pending changes',
    unknown: zh ? '保存状态未知' : 'Save state unknown',
    saved: zh ? '已保存' : 'Saved',
  }
  // MX can report failed + PARTIAL, or retain that code when a user stops the turn.
  // Only local item receipts can establish which edits actually succeeded.
  const reason = (code?: string) => (zh ? formatTerms : englishTerms).get(code ?? '') ??
    (zh ? '原因未知' : 'Reason unavailable')
  const partial = run.reason === 'PARTIAL' || run.partial
  const title = !run.end ? (zh ? '操作回执' : 'Tool results') :
    run.end === 'stopped' ? (zh ? '本轮已停止' : 'Turn stopped') :
    partial && counts.has('verified') ? (zh ? '本轮部分完成' : 'Turn partially completed') :
    partial || run.reason === 'UNVERIFIED' ? (zh ? '本轮结果未核实' : 'Turn result unverified') :
    run.reason === 'UNSUPPORTED_RANGE' || run.reason === 'TOOL_FAILED' ? reason(run.reason) :
    run.end === 'failed' ? (zh ? '本轮失败' : 'Turn failed') : (zh ? '本轮回执' : 'Turn summary')
  const summary = Array.from(counts, ([key, n]) => status(key) + ' ' + n).join(' · ')
  const incomplete = run.items.flatMap((item, i) =>
    ['read','verified','already','preview'].includes(item.status) ? [] : [{ item, i }])
  const recovery = counts.has('stale') || counts.has('unmatched')
    ? (zh ? '请回到原文档，重新选择目标。' : 'Return to the original document and reselect the target.')
    : counts.has('rejected')
      ? (zh ? '请核对文档权限和绑定会话。' : 'Check document permissions and the linked session.')
      : counts.has('unsupported')
        ? (zh ? '请核对目标范围，必要时手动处理。' : 'Check the range or edit manually.')
        : (zh ? '继续前请核对当前选区和保留的修改。' : 'Check the selection and retained changes before continuing.')
  return <section className="dw-receipt" aria-label={title} data-run={run.id}
    style={{ overflowWrap: 'anywhere', fontSize: 13, lineHeight: 1.55, marginBottom: 12 }}>
    <div role={run.end ? 'status' : undefined} data-end={run.end}>
      <strong>{title}</strong>
      <div>{summary || (zh ? '没有逐项回执，尚未核实' : 'No item receipts. Unverified.')}</div>
      <div>{zh ? '回执时' : 'At receipt'} · {saves[run.save]}</div>
      {run.reason && run.end !== 'stopped' && run.reason !== 'PARTIAL' &&
        run.reason !== 'UNVERIFIED' && reason(run.reason) !== title &&
        <div>{reason(run.reason)}</div>}
      {run.stopRetry && <div>{zh ? '无需重复尝试此操作' : 'Do not retry this operation'}</div>}
      {run.end && incomplete.slice(0, 2).map(({ item, i }) =>
        <div key={i}>{zh ? '未完成' : 'Incomplete'} · {i + 1}. {value(item.field ?? item.command)}
          {' · '}{item.detail || item.reason ? reason(item.detail ?? item.reason) : status(item.status)}</div>)}
      {run.end && incomplete.length > 2 &&
        <div>{zh ? '其余未完成项' : 'Other incomplete items'} · {incomplete.length - 2}</div>}
      {run.unconfirmedEdit &&
        <div>{zh ? '本轮有修改未完全核实。请先检查原处，勿重复写入。' :
          'Some edits remain unverified. Check before retrying.'}</div>}
      {run.recordedUndo ? <div>{zh ?
        '已留本轮撤销记录。当前能否回退须重新核验，回退可能影响后续修改。' :
        'Undo was recorded for this turn. Recheck availability first. Rollback may include later edits.'}</div> :
        run.unconfirmedEdit && <div>{zh ? '可撤销性未核实。' : 'Undo availability unverified.'}</div>}
      {run.end && (incomplete.length > 0 || run.end !== 'completed' || !summary) &&
        (!run.unconfirmedEdit || counts.has('stale') || counts.has('rejected') || counts.has('unmatched')) &&
        <div>{recovery}</div>}
    </div>
    <small>{zh ? '运行号' : 'Run'}　{run.id}</small>
    {pages > 1 && <nav style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
      <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>{zh ? '上一页' : 'Previous'}</button>
      <span>{page + 1} / {pages}</span>
      <button type="button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>{zh ? '下一页' : 'Next'}</button>
    </nav>}
    {run.items.slice(page * pageSize, (page + 1) * pageSize).map((item, i) =>
      <article key={page * pageSize + i} data-call={item.call} data-status={item.status}
        data-unit={item.unit} data-count-unit={item.countUnit}
        style={{ marginTop: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
        <b>{page * pageSize + i + 1}. {value(item.field ?? item.command)} · {status(item.status)}</b>
        {item.objectId && <div>{zh ? '对象' : 'Object'}　{item.objectId}</div>}
        {item.block != null && <div>{zh ? '内容块' : 'Block'} {item.block + 1}</div>}
        {item.row != null && item.col != null && <div>{zh ? '行' : 'Row'} {item.row + 1} · {zh ? '列' : 'Column'} {item.col + 1}</div>}
        {item.command !== 'read_blocks' && (item.before != null || item.target != null || item.actual != null) && <>
          <div>{zh ? '原值' : 'Before'}　{value(item.before)}</div>
          {!(item.before as {source?: unknown} | undefined)?.source &&
            <div>{zh ? '来源' : 'Source'}　{value(item.source)}</div>}
          <div>{zh ? '目标' : 'Target'}　{value(item.target)}</div>
          <div>{zh ? '实际' : 'Actual'}　{value(item.actual)}</div>
        </>}
        {item.image && <div>{item.image.widthCm} × {item.image.heightCm} cm · {item.image.wrap} · {item.image.align ?? (zh ? '默认' : 'Default')}</div>}
        {item.status === 'read' ? <div>{zh ? '总计' : 'Total'} {value(item.total)}
          {item.truncated && (zh ? ' · 结果已截断' : ' · Result truncated')}</div> :
          item.command !== 'read_blocks' && (item.matched != null || item.changed != null || item.skipped != null) &&
          <div>
            {item.countUnit && <div>{zh ? '计数单位' : 'Count unit'}　{value(item.countUnit)}</div>}
            {zh ? '命中' : 'Matched'} {value(item.matched)} · {zh ? '改变' : 'Changed'} {value(item.changed)} · {zh ? '跳过' : 'Skipped'} {value(item.skipped)}
            {!!item.skipped && item.status === 'preview' && (zh ? '（预演未执行）' : ' (preview only)')}
            {!!item.skipped && item.status === 'already' && (zh ? '（已符合）' : ' (already matched)')}
          </div>}
        {item.reason && !['DRY_RUN','ALREADY_MATCHES'].includes(item.reason) &&
          <div>{zh ? '原因' : 'Reason'}　{reason(item.reason)}{item.detail && ' · ' + reason(item.detail)}</div>}
        {item.save !== run.save && item.save !== 'unknown' &&
          <div>{zh ? '该调用结束时' : 'After this call'} · {saves[item.save]}</div>}
        <small>{zh ? '调用号' : 'Call'}　{item.call}</small>
      </article>)}
  </section>
}

// The host can be far narrower than the webContents. Preserve the paper gutter.
export function DocsQueueDock({
  open, onOpen, preset, locked, tracking, setTracking, count, applyAll: _legacyApplyAll,
  storyRevisions, showStoryRevision, ...queue
}: Props) {
  const { t, lang } = useI18n()
  const labels = useRevisionLabels()
  const dock = useRef<HTMLDivElement>(null)
  const [expandedWidth, setWidth] = useState(() => loadAiPanelWidth(WIDTH_KEY) ?? AI_PANEL_WIDTH_DEFAULT)
  const [viewport, setViewport] = useState(window.innerWidth)
  const [dragging, drag] = useState(false)
  const [draft, setDraft] = useState('')
  const [pictures, setPictures] = useState<{ key: string; file: File }[]>([])
  const zh = lang.startsWith('zh')
  const { editor } = queue
  const receipt = useSyncExternalStore(
    useCallback(update => watchWritingReceipts(editor, update), [editor]),
    () => writingReceiptRun(editor),
  )
  const [mode, setMode] = useState<Mode>('suggest')
  // Ribbon presets can ask to rewrite or summarize the whole file. Keep those
  // instructions out of the map prompt without discarding a typed focus.
  const [mapFocus, setMapFocus] = useState<string>()
  const prompt = mode === 'mindmap' ? mapFocus ?? (draft === preset?.text ? '' : draft) : draft
  const [notice, setNotice] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [tool, setTool] = useState<ToolPreview>()
  const [toolFeedback, setToolFeedback] = useState('')
  useEffect(() => {
    if (!toolFeedback) return
    const timer = window.setTimeout(() => setToolFeedback(''), 4500)
    return () => window.clearTimeout(timer)
  }, [toolFeedback])
  const [suggestion, suggest] = useState<Proposal>()
  const [busy, setBusy] = useState(false)
  const [turns, setTurns] = useState<Turn[]>([])
  const [undoId, setUndoId] = useState('')
  const [answer, setAnswer] = useState('')
  const [map, setMap] = useState<{ tree: MindMapTreeNode; source: Preview }>()
  const mapRequest = useRef<Preview | undefined>(undefined)
  const composer = useRef<HTMLTextAreaElement>(null)
  const active = useRef<Preview | undefined>(undefined)
  const pending = useRef(false)
  const availability = writingAvailability(editor)
  const ready = availability === 'READY'
  const hint = availability === 'NO_SESSION'
    ? (zh ? '请在已绑定会话中重新打开文档。当前仅可本地暂存。' : 'Reopen in a linked session. Local drafts only.')
    : (zh ? '文档授权或模型不可用，指令仅本地暂存。' : 'Authorization or model unavailable. Local drafts only.')
  const selected = documentSelection(editor)
  const matches = !!preset?.selectionId && selected?.anchor.selectionId === preset.selectionId
  const canStart = ready && !locked && !busy && !suggestion && !preview && !tool && !pictures.length
  const stale = zh ? '选区或授权已变化，请重新选择。' : 'Selection or authorization changed. Select again.'
  const start = (instruction: string, requested: Mode, selectionId?: string) => {
    if (!canStart || pending.current || active.current || (!instruction.trim() && requested !== 'mindmap')) return false
    const next = requested === 'append' ? prepareAppend(editor, instruction.trim()) :
      selectionId && documentSelection(editor)?.anchor.selectionId === selectionId &&
      (requested === 'mindmap'
        ? prepareSelection(editor, selectionMapInstruction(instruction.trim(), zh), 'ask')
        : prepareSelection(editor, instruction.trim(), requested))
    if (!next) { setNotice(stale); return false }
    active.current = next
    mapRequest.current = requested === 'mindmap' ? next : undefined
    setMap(undefined)
    setNotice('')
    setAnswer('')
    setPreview(next)
    onOpen(true)
    return true
  }
  useLayoutEffect(() => connectWritingPanel(editor, (text, id) => start(text, 'ask', id)))
  useLayoutEffect(() => connectToolPanel(editor, {
    show(item) {
      if (pending.current || active.current || document.querySelector('dialog[open]')) return false
      setToolFeedback('')
      setTool(item)
      return true
    },
    dismiss(result) {
      setTool(undefined)
      setToolFeedback(result === 'approved' ? (zh ? '本次工具请求已授权。' : 'Tool request approved.') :
        result === 'cancelled' ? (zh ? '工具请求已取消。' : 'Tool request cancelled.') :
        result === 'stale' ? stale : (zh ? '工具授权未通过。' : 'Tool approval denied.'))
    },
  }), [editor, zh, stale])
  useLayoutEffect(() => () => {
    active.current?.cancel()
    active.current = undefined
  }, [editor])
  const cancel = () => {
    active.current?.cancel()
    active.current = undefined
    mapRequest.current = undefined
    setPreview(undefined)
    suggest(undefined)
    pending.current = false
    setBusy(false)
    setNotice(t('aiStopped'))
  }
  const perform = async (item: Preview, event: Event, decision?: 'accept' | 'reject') => {
    if (active.current !== item || pending.current || !event.isTrusted) return
    if (!item.isCurrent() || locked) { cancel(); setNotice(stale); return }
    pending.current = true
    setBusy(true)
    setPreview(undefined)
    suggest(undefined)
    try {
      // A button taking focus can leave Chromium's selection at offsets from
      // before PM redraws the replacement. Re-sync before the deciding transaction.
      if (decision) editor.view.focus()
      const result = decision && suggestion
        ? await decideSuggestion(editor, event, suggestion.id, decision)
        : await item.confirm(event)
      if (active.current !== item) return
      if (result.status === 'proposed' && result.proposalId && result.diff) {
        suggest({ preview: item, id: result.proposalId, result })
        return
      }
      if (result.status === 'answered' && mapRequest.current === item) {
        const tree = await selectionMindMap(editor, result.text ?? '', item.from)
        if (active.current !== item) return
        if (!item.isCurrent()) setNotice(stale)
        else if (tree) setMap({ tree, source: item })
        else setNotice(zh ? '未收到有效的思维导图，请重试。' : 'Invalid mind map response. Please try again.')
      } else if (result.status === 'answered') setAnswer(result.text ?? '')
      else if (result.status === 'applied' && result.historyId) {
        const id = result.historyId
        setUndoId('')
        setTurns(prev => [...prev, { id, instruction: item.instruction, truncated: result.truncated }].slice(-20))
      } else if (result.status === 'failed') setNotice(result.code ?? stale)
      else if (result.status === 'rejected') setNotice(zh ? '已拒绝' : 'Rejected')
      active.current = undefined
      mapRequest.current = undefined
    } catch {
      if (active.current === item) { cancel(); setNotice(stale) }
    } finally {
      if (!active.current || active.current === item) { pending.current = false; setBusy(false) }
    }
  }
  const localAction = async (run: () => Promise<ChangeResult>, historyId?: string, undo = false) => {
    if (locked || pending.current || active.current) return
    pending.current = true
    setBusy(true)
    setNotice('')
    try {
      editor.view.focus()
      const result = await run()
      if (!result.changed) setNotice(result.code ?? stale)
      else if (!historyId && result.historyId) {
        const id = result.historyId
        setUndoId('')
        setTurns(prev => [...prev, { id, instruction: zh ? '处理修订' : 'Review changes' }].slice(-20))
      }
      else if (historyId) {
        const ids = rolledBackReplies(editor)
        setUndoId(undo ? '' : historyId)
        setTurns(prev => prev.map(turn => ({ ...turn, rolled: ids.includes(turn.id) })))
      }
    } catch { setNotice(stale) }
    finally { pending.current = false; setBusy(false) }
  }
  const reviewDoc = editor.state.doc
  const blocked = locked || busy || !!suggestion || !!preview || !!tool
  const displayed = open && (count || storyRevisions?.length) ? displayedRevisions(editor) : null
  const pressedReview = useRef<typeof displayed>(null)
  // Pointer-down blurs the editor. Its focus transaction can re-render the
  // panel before click, so hold the snapshot the user actually pressed.
  const freezeReview = () => { pressedReview.current = displayed }
  const body = displayed?.entries.filter(e => e.area === 'body') ??
    (open && count ? listRevisionEntries(reviewDoc) : [])
  const outside = displayed?.entries.filter(e => e.area !== 'body') ?? []
  const locations = new Map(storyRevisions?.map(r => [r.story.id, r]))
  const writable = !!displayed?.available && outside.length === locations.size &&
    outside.length === (storyRevisions?.length ?? 0) && outside.every(e => {
      if (!('story' in e.range)) return false
      const row = locations.get(e.range.story.id)
      return row && sameStoryRevision(row, e.range)
    })
  const decideRevision = (event: Event, action: 'accept' | 'reject', id?: string) => {
    const original = pressedReview.current ?? displayed
    pressedReview.current = null
    if (!original || !writable || reviewDoc !== editor.state.doc) return setNotice(stale)
    void localAction(() => original.decide(event, action, id))
  }
  useEffect(() => {
    setMapFocus(undefined)
    setMap(undefined)
    if (preset) {
      setDraft(preset.text)
      setMode(current => current === 'append' ? 'suggest' : current === 'mindmap' ? 'ask' : current)
    }
  }, [preset])
  useEffect(() => {
    const host = dock.current?.parentElement
    if (!host) return
    const sync = () => setViewport(Math.min(window.innerWidth, host.clientWidth || window.innerWidth))
    sync()
    const observer = new ResizeObserver(sync)
    observer.observe(host)
    window.addEventListener('resize', sync)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [])
  const limit = Math.max(AI_PANEL_WIDTH_MIN, Math.min(AI_PANEL_WIDTH_MAX, Math.round(viewport * 0.6)))
  const width = Math.min(clampAiPanelWidth(expandedWidth), limit)
  const fromRight = document.documentElement.dataset.aiPanelSide === 'right'
  const resize = (x: number) => {
    const next = Math.min(limit, clampAiPanelWidth(x))
    setWidth(next)
    saveAiPanelWidth(WIDTH_KEY, next)
  }
  return (
    <div ref={dock} className={open ? 'ai-dock' : 'ai-dock collapsed'}
      style={open ? { width, maxWidth: 'calc(100% - 44px)' } : undefined}>
      {!open ? (
        <button type="button" className="ai-rail" aria-label={t('appExpandAiPanel')}
          title={receipt ? (zh ? '查看本轮回执' : 'View turn results') : undefined}
          onClick={() => onOpen(true)}>AI{receipt && ' •'}</button>
      ) : (
        <aside className={dragging ? 'ai-panel ai-panel-resizing' : 'ai-panel'}
          style={{ width: '100%' }} aria-label="AI">
          <div className="ai-panel-resizer" role="separator" tabIndex={0}
            aria-label="AI" aria-orientation="vertical" aria-valuenow={width}
            aria-valuemin={AI_PANEL_WIDTH_MIN} aria-valuemax={limit}
            onKeyDown={(e) => {
              if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return
              e.preventDefault()
              resize(width + ((e.key === 'ArrowRight') !== fromRight ? 12 : -12))
            }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId)
              drag(true)
            }}
            onPointerMove={(e) => {
              if (!e.currentTarget.hasPointerCapture(e.pointerId) || !dock.current) return
              const box = dock.current.getBoundingClientRect()
              const right = document.documentElement.dataset.aiPanelSide === 'right'
              setWidth(Math.min(limit, clampAiPanelWidth(right ? box.right - e.clientX : e.clientX - box.left)))
            }}
            onLostPointerCapture={() => { drag(false); saveAiPanelWidth(WIDTH_KEY, expandedWidth) }}
          />
          <header className="ai-panel-header">AI
            <button type="button" onClick={() => onOpen(false)} aria-label={t('appClose')}>×</button>
          </header>
          <div style={{ flex: 1, overflow: 'auto', padding: 12 }}>
            {receipt && <ReceiptCard key={receipt.id} run={receipt} zh={zh} />}
            {!ready && <p role="status">{hint}</p>}
            {queue.items.length > 0 && <p>{zh ? '队列仅本地暂存，暂不支持批量发送。' : 'Local queue. Batch sending unavailable.'}</p>}
            <EditQueueCard {...queue} busy={busy} />
            {notice && <p role="status">{notice}</p>}
            {busy && active.current && <button className="ai-queue-discard" onClick={cancel}>{t('aiStop')}</button>}
            {answer && <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{answer}</div>}
            {map && ready && matches && (
              <MindMapCard
                tree={map.tree}
                onAsk={(label) => {
                  if (!map.source.isCurrent()) { setNotice(stale); return }
                  setMode('ask')
                  setDraft(mindMapText(lang, 'aiMindMapAskPrompt', { label }))
                  composer.current?.focus()
                }}
                onJumpBlock={() => {
                  // Return to exactly the approved range, never a model-supplied block.
                  if (!map.source.isCurrent()) { setNotice(stale); return }
                  editor.view.focus()
                  editor.view.dispatch(editor.state.tr.scrollIntoView())
                }}
              />
            )}
            {suggestion && <section className="ai-queue dw-proposal">
              {suggestion.result.truncated && <strong role="status">{t('aiPartialTitle')}</strong>}
              {suggestion.preview.append && <div>{zh ? '追加至文末' : 'Append at document end'}</div>}
              <Difference result={suggestion.result} append={suggestion.preview.append} />
              {suggestion.result.warnings.map(code => <div role="alert" key={code}>{code}</div>)}
              <div className="ai-queue-foot">
                <button className="ai-queue-discard" onClick={e => void perform(suggestion.preview, e.nativeEvent, 'reject')}>{t(suggestion.result.truncated ? 'aiPartialDiscard' : 'ribbonReject')}</button>
                <button className="ai-queue-send" disabled={locked || !!suggestion.result.warnings.length}
                  onClick={e => void perform(suggestion.preview, e.nativeEvent, 'accept')}>{t(suggestion.result.truncated ? 'aiPartialAdopt' : 'ribbonAccept')}</button>
              </div>
            </section>}
            {turns.map((turn, index) => <div key={turn.id} className="dw-writing-turn">
              {index + 1}. {turn.instruction}
              {turn.truncated && <span>{t('aiTruncatedNote')}</span>}
              {turn.rolled ? (zh ? '（已回滚）' : ' (rolled back)') :
                <button className="ai-queue-discard" disabled={blocked}
                  title={zh ? '恢复到本轮之前，包含之后的手动编辑' : 'Restore before this turn, including later manual edits'}
                  onClick={() => void localAction(() => rollbackTurn(editor, turn.id, false), turn.id)}>{t('aiRollback')}</button>}
            </div>)}
            {undoId && <button className="ai-queue-discard dw-undo-turn" disabled={blocked}
              onClick={() => void localAction(() => rollbackTurn(editor, undoId, true), undoId, true)}>
              {zh ? '撤销回滚' : 'Undo rollback'}
            </button>}
            {(body.length > 0 || !!storyRevisions?.length || outside.length > 0) && <p className="dw-revision-summary">
              {zh ? '正文' : 'Body'} {body.length} · {zh ? '其他区域' : 'Other areas'} {storyRevisions?.length ?? (displayed ? outside.length : '—')}
            </p>}
            {[...body, ...outside].map(entry => (
              <div key={entry.id} className="dw-revision">
                {'area' in entry && entry.area !== 'body' && 'story' in entry.range &&
                  <button className="ai-queue-discard" disabled={!showStoryRevision}
                    onClick={() => showStoryRevision?.(entry.range as StoryRevision)}>{storyName(entry.area, zh)}</button>}
                <div>{entry.author || t('appUnknownAuthor')} · {labels[entry.kind]}　{entry.change || entry.text}</div>
                {(['reject', 'accept'] as const).map(action => (
                  <button key={action} disabled={blocked || !writable}
                    onPointerDown={freezeReview} onKeyDown={freezeReview}
                    className="ai-queue-discard"
                    onClick={e => decideRevision(e.nativeEvent, action, entry.id)}>
                    {t(action === 'accept' ? 'ribbonAcceptOne' : 'ribbonRejectOne')}</button>
                ))}
              </div>
            ))}
            {!displayed && storyRevisions?.map(r => <div className="dw-story-revision" key={r.story.id}>
              <button className="ai-queue-discard" disabled={!showStoryRevision}
                onClick={() => showStoryRevision?.(r)}>{storyName(r.story.kind, zh)} · {r.author || t('appUnknownAuthor')} · {labels[r.kind]}</button>
              <div>{r.story.text.slice(0, 80)}</div>
            </div>)}
            {!writable && (!!storyRevisions?.length || body.length > 0 || outside.length > 0) && <p role="status">
              {zh ? '当前修订仅供查看。' : 'Review is read-only.'}
            </p>}
          </div>
          <div className="ai-composer">
            {(body.length + outside.length > 0) && (
              <div className="ai-revision-bar" role="group" onPointerDown={freezeReview} onKeyDown={freezeReview}>
                <span className="ai-revision-count">{displayed ? displayed.entries.length : '—'}</span>
                <button type="button" className="ai-queue-discard" disabled={blocked || !writable}
                  onClick={e => decideRevision(e.nativeEvent, 'reject')}>{t('ribbonRejectAll')}</button>
                <button type="button" className="ai-queue-send" disabled={blocked || !writable}
                  onClick={e => decideRevision(e.nativeEvent, 'accept')}>{t('ribbonAcceptAll')}</button>
              </div>
            )}
            {mode !== 'append' && preset?.quote && <blockquote className="dw-selection-quote">{preset.quote}</blockquote>}
            {ready && <select aria-label={zh ? '写作范围与方式' : 'Scope and action'} value={mode}
              disabled={blocked} onChange={e => setMode(e.target.value as Mode)}>
              <option value="suggest">{zh ? '仅选区 · 先看差异' : 'Selection · Preview'}</option>
              <option value="ask">{zh ? '仅选区 · 提问' : 'Selection · Ask'}</option>
              <option value="mindmap">{zh ? '仅选区 · ' : 'Selection · '}{mindMapText(lang, 'aiMindMapTitle')}</option>
              <option value="execute">{zh ? '仅选区 · 直接执行' : 'Selection · Execute'}</option>
              <option value="append">{zh ? '仅指令 · 追加至文末' : 'Instruction only · Append at end'}</option>
            </select>}
            <div className="ai-input-box">
              {pictures.length > 0 && <>
                <div className="ai-attachments">
                  {pictures.map(pic => <LocalImage file={pic.file} key={pic.key}
                    remove={() => setPictures(prev => prev.filter(other => other.key !== pic.key))} />)}
                </div>
                <p role="status">{zh ? '图片仅本地预览。当前仅支持文本，请移除图片再发送。' :
                  'Local previews only. Remove images to send text.'}</p>
              </>}
              {mode === 'mindmap' && <p role="status">{zh
                ? '仅根据一段内的选区生成导图，可填写关注点。'
                : 'Select text within one paragraph. A focus for the map is optional.'}</p>}
              <textarea ref={composer} value={prompt}
                onChange={(e) => mode === 'mindmap' ? setMapFocus(e.target.value) : setDraft(e.target.value)}
                onPaste={e => {
                  const files = Array.from(e.clipboardData.files)
                  if (!files.length) return
                  e.preventDefault()
                  const added = files.filter(f => ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(f.type))
                  if (!added.length || added.length !== files.length) {
                    setNotice(zh ? '仅支持本地预览 PNG、JPEG、WebP 或 GIF。' : 'Only PNG, JPEG, WebP and GIF previews are supported.')
                    return
                  }
                  if (pictures.length + added.length > 20) {
                    setNotice(zh ? '本地最多预览 20 张图。' : 'Up to 20 local previews.')
                    return
                  }
                  const chips = added.map(file => ({ key: crypto.randomUUID(), file }))
                  setPictures(prev => [...prev, ...chips])
                }}
                aria-label={t('aiInputPlaceholder')} placeholder={t('aiInputPlaceholder')} />
              <div className="ai-input-footer">
                <button type="button" className={tracking ? 'ai-track-btn on' : 'ai-track-btn'}
                  aria-pressed={tracking} disabled={blocked}
                  onClick={() => setTracking(!tracking)}>{t('aiTrackChanges')}</button>
                <button type="button" className="ai-queue-send dw-writing-start"
                  disabled={!canStart || (mode !== 'append' && !matches) || (mode !== 'mindmap' && !draft.trim())}
                  title={pictures.length ? (zh ? '图片仅本地预览' : 'Local image previews only') :
                    !ready ? hint : mode !== 'append' && !matches ? stale : t('aiSend')}
                  onClick={() => start(prompt, mode, preset?.selectionId)}>{t('aiSend')}</button>
              </div>
            </div>
          </div>
        </aside>
      )}
      {preview && <Consent editor={editor} preview={preview} zh={zh} cancel={cancel}
        confirm={event => void perform(preview, event)} />}
      {tool && <Consent key={tool.requestId} editor={editor} preview={tool} zh={zh}
        cancel={tool.cancel} confirm={tool.confirm} />}
      {toolFeedback && <div className="app-toast show dw-tool-feedback" role="status"
        style={{ top: 'auto', bottom: 48, whiteSpace: 'normal' }}>{toolFeedback}</div>}
    </div>
  )
}
