import { useEffect, useLayoutEffect, useRef, useState, useCallback } from 'react'
import type { LibraryEntry } from '@shared/library'
import type { Part, Snapshot, Note, Answer, PaperResults } from '@shared/paperReader'
import { ArrowLeft, BookOpen, PanelLeft, X } from 'lucide-react'
import Viewport, { type Target } from './Viewport'
import { Client, freezeParts, id, message, matches, ReaderError } from './client'
import HistoryPanel from './HistoryPanel'
import './reader.css'

type Props = { entry: LibraryEntry; close: () => void }
type Draft = {
  snapshot: Snapshot
  body: string
  opId: string
  noteId: string
  expectedNoteRev: number
  prior?: PaperResults['listNotes']['history'][number]
}
const where = (s: Snapshot) =>
  '第 ' +
  [...new Set(s.fragments.map((f) => f.frame.page0 + 1))].join('、') +
  ' 页' +
  (s.omissions?.length ? ' · 非连续摘录，省略标记不属于原文' : '')
const fresh = (snapshot: Snapshot): Draft => ({ snapshot, noteId: id(), opId: id(), expectedNoteRev: 0, body: '' })
export default function Reader({ entry, close }: Props) {
  const root = useRef<HTMLDialogElement>(null),
    session = useRef<Client | undefined>(undefined)
  const [client, ready] = useState<Client>(),
    [error, fail] = useState(''),
    [password, prompt] = useState(false),
    [attempt, retry] = useState(0)
  const [expired, expire] = useState('')
  const open = async (c: Client, pw?: string) => {
    prompt(false)
    fail('')
    try {
      await c.open(entry.path, pw)
      if (c === session.current) ready(c)
    } catch (e) {
      if (c === session.current) {
        fail(message(e))
        prompt(e instanceof ReaderError && ['PASSWORD', 'BAD_PASSWORD'].includes(e.code))
      }
    }
  }
  useEffect(() => {
    const dialog = root.current!
    dialog.showModal()
    const api = window.electronAPI?.paperReader
    if (!api) {
      fail('此版本缺少阅读服务，请更新后重试')
      return
    }
    const c = new Client(api, expire)
    session.current = c
    void open(c)
    return () => {
      session.current = undefined
      c.close()
      dialog.close()
    }
  }, [attempt])
  return (
    <dialog
      ref={root}
      className="pr-root"
      aria-label="论文阅读"
      onCancel={(e) => {
        e.preventDefault()
        if (!client) close()
      }}
      onKeyDown={(e) => e.stopPropagation()}
    >
      {client ? (
        <Work client={client} name={entry.name} close={close} expired={expired} />
      ) : (
        <div className="pr-center">
          <BookOpen />
          <strong>{entry.name}</strong>
          <p role="status">{error || '正在授权并打开 PDF…'}</p>
          {password ? (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                const input = e.currentTarget.elements.namedItem('pw') as HTMLInputElement
                void open(session.current!, input.value)
                input.value = ''
              }}
            >
              <input
                type="password"
                autoComplete="off"
                maxLength={255}
                name="pw"
                aria-label="PDF 密码"
                autoFocus
              />
              <button className="pr-primary">解锁</button>
            </form>
          ) : (
            error && <button onClick={() => retry((x) => x + 1)}>重试</button>
          )}
          <button onClick={close}>返回资料库</button>
        </div>
      )}
    </dialog>
  )
}
function Work({
  client,
  name,
  close,
  expired,
}: {
  client: Client
  name: string
  close: () => void
  expired: string
}) {
  const doc = client.doc!
  const [pick, setPick] = useState<Snapshot>(),
    picked = useRef<Snapshot | undefined>(undefined)
  picked.current = pick
  const [info, notify] = useState(''),
    [target, setTarget] = useState<Target>()
  const [narrow, compact] = useState(innerWidth < 960),
    [nav, toggle] = useState(true),
    [drawer, show] = useState<'nav' | 'side'>(),
    [tab, switchTo] = useState<'Chat' | '笔记'>('Chat')
  const [attachment, attach] = useState<Snapshot>(),
    [q, query] = useState(''),
    [history, record] = useState<{ q: string; a: Answer; full: boolean }[]>([])
  const [progress, report] = useState(''),
    [notes, list] = useState<Note[]>([]),
    [draft, edit] = useState<Draft>(),
    [saving, saveState] = useState(false),
    [fault, problem] = useState('')
  const [issues, flag] = useState<PaperResults['listNotes']['historyIssues']>()
  const [past, versions] = useState<PaperResults['listNotes']['history']>([])
  const [cursor, page] = useState(0),
    [next, more] = useState<number>()
  const [conflict, compare] = useState<Note>(),
    [loading, loadingNotes] = useState(false)
  const [exit, confirmExit] = useState(false)
  const freeze = useRef<AbortController | undefined>(undefined),
    ask = useRef<AbortController | undefined>(undefined),
    resolve = useRef<AbortController | undefined>(undefined)
  const listing = useRef<AbortController | undefined>(undefined)
  const readingNotes = useRef<Promise<void> | undefined>(undefined)
  const back = useRef<HTMLButtonElement | undefined>(undefined),
    [returnTo, remember] = useState<typeof tab>()
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const mq = matchMedia('(max-width:959px)')
    const read = () => {
      compact(mq.matches)
      show(undefined)
      requestAnimationFrame(() => box.current?.querySelector<HTMLElement>('.pr-scroll')?.focus())
    }
    mq.addEventListener('change', read)
    return () => mq.removeEventListener('change', read)
  }, [])
  const base = useRef<Part[]>([])
  useLayoutEffect(() => {
    const root = box.current!
    const other = root.querySelectorAll<HTMLElement>(
      'header,.pr-view,.pr-preview,.pr-return,.pr-parts,[role=alert].pr-exit',
    )
    for (const el of other) el.inert = !!drawer && !expired
    if (drawer === 'nav') root.querySelector<HTMLElement>('nav [aria-current=true]')?.focus()
    if (drawer === 'side' && !root.querySelector('aside')?.contains(document.activeElement))
      root.querySelector<HTMLElement>('aside button[aria-pressed=true]')?.focus()
  }, [drawer, pick, returnTo, expired, exit, target])
  useEffect(() => {
    if (!info || info.endsWith('…')) return
    const timer = setTimeout(() => notify(''), 4200)
    return () => clearTimeout(timer)
  }, [info])
  const begin = useCallback((append = false) => {
    freeze.current?.abort()
    base.current = append && picked.current ? picked.current.parts : []
    picked.current = undefined
    setPick(undefined)
    notify('')
  }, [])
  const cancel = useCallback(() => {
    resolve.current?.abort()
    setTarget(undefined)
    notify((prev) => (prev === '核验原文位置…' ? '' : prev))
  }, [])
  const select = useCallback(
    async (parts: Part[], append = false) => {
      cancel()
      freeze.current?.abort()
      const action = (freeze.current = new AbortController())
      if (append) parts = [...(picked.current?.parts ?? base.current), ...parts]
      base.current = []
      picked.current = undefined
      setPick(undefined)
      notify('核对选区…')
      try {
        const s = await freezeParts(client, parts, action.signal)
        if (!matches(doc, s)) throw new ReaderError('CHANGED', '选区版本已失效，请重选')
        if (!action.signal.aborted) {
          setPick(s)
          notify('')
        }
      } catch (e) {
        if (action.signal.aborted) return
        // paper:v1 uses AMBIGUOUS for both cases. Only a confirmed column
        // lock warrants suggesting continuation.
        const ambiguous =
          e instanceof ReaderError && e.code === 'AMBIGUOUS' && e.message !== '已锁定起始栏，请开启续栏再选'
        notify(ambiguous && parts.some((p) => p.kind === 'range') ? '无法确认选区，请分段核对' : message(e))
      }
    },
    [client, cancel, doc],
  )
  function panel(t: typeof tab, compose = false) {
    switchTo(t)
    show(narrow ? 'side' : undefined)
    requestAnimationFrame(() =>
      box.current
        ?.querySelector<HTMLElement>(compose ? 'aside textarea' : 'aside button[aria-pressed=true]')
        ?.focus(),
    )
  }
  const go = useCallback(
    (n: number) => {
      cancel()
      freeze.current?.abort()
      notify('')
      show(undefined)
      setTarget({ n, key: id() })
    },
    [cancel],
  )
  async function jump(s: Snapshot, source: HTMLButtonElement, index = 0) {
    cancel()
    begin()
    notify('核验原文位置…')
    const action = (resolve.current = new AbortController())
    if (narrow) {
      back.current = source
      remember(tab)
      show(undefined)
      box.current?.querySelector<HTMLElement>('.pr-scroll')?.focus()
    }
    try {
      const snapshot = await client.run('resolve', { snapshotId: s.snapshotId }, action.signal)
      if (!matches(doc, snapshot) || snapshot.snapshotId !== s.snapshotId) throw Error()
      if (!action.signal.aborted) {
        setPick(undefined)
        setTarget({ key: id(), n: snapshot.fragments[index].frame.page0, snapshot, index })
      }
    } catch (e) {
      if (!action.signal.aborted) notify(message(e))
    }
  }
  async function send(full = false) {
    if ((!full && !attachment) || progress) return
    const job = (ask.current = new AbortController())
    report('正在本地查找…')
    try {
      const a = await client.run(
        'ask',
        {
          mode: full ? 'summary' : /差值|比较|减去|相差|difference/i.test(q) ? 'compare' : 'lookup',
          question: full ? '' : q,
          source: full ? 'document' : [attachment!.snapshotId],
        },
        job.signal,
        (p) => report('已读 ' + p.done + ' / ' + p.total),
      )
      if (job.signal.aborted) return
      if (
        a.citations.some(
          (c, i) =>
            c.number !== i + 1 ||
            !c.snapshot.raw.trim() ||
            c.snapshot.omissions?.length ||
            !matches(doc, c.snapshot),
        ) ||
        a.facts.some(
          (f) =>
            !f.references.length ||
            f.references.some(
              (r) =>
                !a.citations.some(
                  (c) =>
                    c.number === r &&
                    matches(doc, c.snapshot) &&
                    a.coverage.some(
                      (p) =>
                        p.page0 === c.snapshot.fragments[0].frame.page0 &&
                        p.read.includes(c.snapshot.fragments[0].blockId),
                    ) &&
                    (f.kind !== 'quote' || c.snapshot.raw === f.text),
                ),
            ),
        )
      )
        throw new ReaderError('INVALID', '证据核验失败，无法展示')
      record((h) => [
        ...h.slice(-19),
        {
          q: full
            ? '整篇速读'
            : where(attachment!) +
              ' · ' +
              (q || '摘录原文') +
              (attachment!.omissions?.length ? ' · ' + attachment!.raw : ''),
          a,
          full,
        },
      ])
      if (!a.refusal && !full) query((value) => (value === q ? '' : value))
      requestAnimationFrame(() => {
        const el = box.current?.querySelector('.pr-history')
        if (el) el.scrollTop = el.scrollHeight
      })
    } catch (e) {
      if (!job.signal.aborted) notify(message(e))
    } finally {
      if (ask.current === job) report('')
    }
  }
  function load(offset = 0, last = false) {
    readingNotes.current = readNotes(offset, last)
    return readingNotes.current
  }
  async function readNotes(offset: number, last: boolean) {
    listing.current?.abort()
    const job = (listing.current = new AbortController())
    loadingNotes(true)
    try {
      let r = await client.run('listNotes', { cursor: offset, history: true }, job.signal)
      if (job.signal.aborted) return
      versions(r.history)
      flag(r.historyIssues)
      while (last && r.next !== undefined) {
        offset = r.next
        r = await client.run('listNotes', { cursor: offset }, job.signal)
      }
      if (job.signal.aborted) return
      list(r.notes.filter((n) => matches(doc, n.snapshot)))
      page(offset)
      more(r.next)
      if (r.recovered) notify('已恢复笔记，请核对')
    } catch (e) {
      if (!job.signal.aborted) notify(message(e))
    } finally {
      if (!job.signal.aborted) loadingNotes(false)
    }
  }
  useEffect(() => {
    if (tab === '笔记' && doc.extract && !saving) void load(cursor)
  }, [tab])
  function discard() {
    edit(undefined)
    problem('')
    compare(undefined)
    confirmExit(false)
  }
  async function save() {
    if (!draft || saving) return
    saveState(true)
    const { snapshot, prior, ...data } = draft
    try {
      // The journal uses the same lock for listing and writing. A quick save
      // must not compete with this panel's own opening read.
      await readingNotes.current
      const args = { ...data, snapshotId: snapshot.snapshotId }
      if (prior)
        await client.run('rebind', {
          ...args,
          previousNoteId: prior.noteId,
          previousRevision: prior.revision,
          confirmed: true,
        })
      else await client.run('saveNote', args)
      discard()
      notify('已保存到本机')
      await load(data.expectedNoteRev ? cursor : 0, !data.expectedNoteRev)
    } catch (e) {
      problem(message(e))
      if (e instanceof ReaderError && e.code === 'CONFLICT') {
        try {
          const r = await client.run('listNotes', { cursor })
          compare(r.notes.find((n) => n.noteId === draft.noteId && matches(doc, n.snapshot)))
        } catch {
          notify('请刷新列表后核对版本')
        }
      }
    } finally {
      saveState(false)
    }
  }
  useEffect(() => {
    if (!draft) return
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = true
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [draft])
  const cell = pick?.fragments[0].cell,
    n = pick?.fragments[0].frame.page0
  // An empty table header also has source=area. Only unstructured regions
  // and figures lack a text evidence path.
  const area = pick?.fragments.some((f) => f.source === 'area' && !f.cell) || !pick?.raw.trim()
  const hide = () => {
    show(undefined)
    requestAnimationFrame(() =>
      box.current?.querySelector<HTMLElement>(drawer === 'nav' ? '.pr-navbtn' : '.pr-sidebtn')?.focus(),
    )
  }
  return (
    <div
      ref={box}
      onCopy={(e) => {
        if (!(e.target instanceof HTMLTextAreaElement)) e.preventDefault()
      }}
      className="pr-work"
      data-drawer={drawer}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !(e.target instanceof HTMLTextAreaElement))
          e.preventDefault()
        if (drawer && e.key === 'Tab') {
          const controls = Array.from(
            box.current!.querySelectorAll<HTMLElement>(
              (drawer === 'nav' ? 'nav' : 'aside') + ' :is(button,textarea,summary):not(:disabled)',
            ),
          ).filter((e) => e.offsetHeight && !!e.getClientRects().length)
          const i = controls.indexOf(document.activeElement as HTMLElement)
          if (i < 0 || (e.shiftKey ? i === 0 : i === controls.length - 1)) {
            e.preventDefault()
            controls[e.shiftKey ? controls.length - 1 : 0]?.focus()
          }
        }
        if (e.key === 'Escape') {
          e.preventDefault()
          if (drawer) hide()
          else {
            cancel()
            freeze.current?.abort()
            setPick(undefined)
            notify('')
            confirmExit(false)
          }
        }
      }}
    >
      <header>
        <button disabled={saving} onClick={() => (draft ? confirmExit(true) : close())}>
          <ArrowLeft />
          资料库
        </button>
        <button className="pr-navbtn" aria-label="缩略导航" onClick={() => (narrow ? show('nav') : toggle(!nav))}>
          <PanelLeft />
        </button>
        <strong>{name}</strong>
        <small className="pr-badge">{doc.extract ? '本地阅读' : '只读 · 禁止提取'}</small>
        {narrow && doc.extract && (
          <button className="pr-sidebtn" onClick={() => panel(tab)}>
            {tab}
          </button>
        )}
      </header>
      {exit && (
        <div className="pr-exit" role="alert">
          笔记尚未保存。
          <button
            onClick={() => {
              confirmExit(false)
              panel('笔记')
            }}
          >
            继续编辑
          </button>
          <button disabled={saving} onClick={close}>
            放弃并退出
          </button>
        </div>
      )}
      {expired ? (
        <div className="pr-center" role="alert">
          {expired}
          {draft && <textarea readOnly value={draft.body} aria-label="未保存笔记草稿" />}
        </div>
      ) : (
        <>
          <div className="pr-body">
            {drawer && <div className="pr-veil" onClick={hide} />}
            <Viewport
              {...{ client, target, pick, select, notify, cancel, go, begin }}
              nav={narrow ? drawer === 'nav' : nav}
              dismiss={() => (narrow ? hide() : toggle(false))}
            />
            {doc.extract && (
              <aside hidden={narrow && drawer !== 'side'}>
                <div className="pr-tabs">
                  {(['Chat', '笔记'] as const).map((t) => (
                    <button key={t} aria-pressed={tab === t} onClick={() => panel(t)}>
                      {t}
                    </button>
                  ))}
                  {narrow && (
                    <button aria-label="收起" onClick={hide}>
                      <X />
                    </button>
                  )}
                </div>
                {tab === 'Chat' ? (
                  <>
                    <div className="pr-history">
                      <small>
                        {doc.capabilities.model} · 仅本地查找、摘录与同表比较，不能推断因果或图像内容。
                        {doc.capabilities.vision}。
                      </small>
                      {!history.length && (
                        <div className="pr-intro">
                          <BookOpen />
                          <h3>选一段原文开始阅读</h3>
                          <p>拖选文字，点击表格单元格，或用方向键切换原文块后按 Enter。核对预览，再放入 Chat。</p>
                          <p>输入原文关键词查找，或选择同表数据询问差值。查看整篇内容请点「整篇速读」。</p>
                        </div>
                      )}
                      {history.map(({ q, a, full }, i) => (
                        <article key={i}>
                          <p className="pr-question">{q}</p>
                          <b>
                            本地摘录 ·{' '}
                            {full
                              ? a.complete
                                ? '全文覆盖'
                                : '部分覆盖'
                              : a.coverage.some((c) => c.pending.length || c.reason)
                                ? '仅选区 · 部分覆盖'
                                : '仅选区'}
                          </b>
                          {a.refusal ? (
                            <p>{a.refusal}</p>
                          ) : (
                            a.facts.map((f, j) => (
                              <p key={j}>
                                {f.text}
                                {f.references.map((r) => {
                                  const c = a.citations.find((c) => c.number === r)!
                                  return (
                                    <button
                                      className="pr-ref"
                                      key={r}
                                      title={where(c.snapshot)}
                                      onClick={(e) => jump(c.snapshot, e.currentTarget)}
                                    >
                                      {r}
                                    </button>
                                  )
                                })}
                              </p>
                            ))
                          )}
                          {a.coverage.some((c) => c.reason === 'visual') && <p>图像未覆盖，无法判断图中内容。</p>}
                          <details>
                            <summary>覆盖明细</summary>
                            {a.coverage.map((c, k) => (
                              <div key={k}>
                                <button onClick={() => go(c.page0)}>第 {c.page0 + 1} 页</button>
                                {c.reason &&
                                  {
                                    visual: '图像未覆盖',
                                    failed: '解析失败',
                                    partial: '部分覆盖',
                                    blank: '空白',
                                    truncated: '截断',
                                  }[c.reason]}{' '}
                                已读 {c.read.join('、') || '无'} · 未读 {c.pending.join('、') || '无'}
                              </div>
                            ))}
                          </details>
                        </article>
                      ))}
                    </div>
                    <div className="pr-compose">
                      <button disabled={!!progress} onClick={() => send(true)}>
                        整篇速读
                      </button>
                      {attachment && (
                        <div>
                          <button disabled={!!progress} onClick={() => attach(undefined)}>
                            移除
                          </button>
                          {where(attachment)} · 仅附件<pre>{attachment.raw}</pre>
                        </div>
                      )}
                      <textarea
                        aria-label="向论文提问"
                        maxLength={1000}
                        placeholder="放入选区后查找关键词，留空可摘录"
                        value={q}
                        onChange={(e) => query(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !progress) {
                            e.preventDefault()
                            void send()
                          }
                        }}
                      />
                      {progress ? (
                        <div role="status">
                          {progress}
                          <button
                            onClick={() => {
                              ask.current?.abort()
                              report('')
                              notify('已取消')
                            }}
                          >
                            取消
                          </button>
                        </div>
                      ) : (
                        <button className="pr-primary" disabled={!attachment} onClick={() => send()}>
                          发送
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <>
                    <div className="pr-history">
                      <div className="pr-pages">
                        <button onClick={() => load(cursor)} disabled={loading || saving}>
                          {loading ? '正在读取…' : '刷新'}
                        </button>
                        <button onClick={() => load(cursor - 10)} disabled={!cursor || loading || saving}>
                          前十条
                        </button>
                        <button onClick={() => load(next)} disabled={next === undefined || loading || saving}>
                          后十条
                        </button>
                      </div>
                      {!loading && !notes.length && <p>选择原文或框选区域后添加笔记。</p>}
                      {!loading && (
                        <HistoryPanel
                          client={client}
                          records={past}
                          issues={issues}
                          canBind={!!pick && !draft}
                          bind={(v) => {
                            if (pick) {
                              edit({ ...fresh(pick), prior: v })
                              begin()
                            }
                          }}
                        />
                      )}
                      {notes.map((note) => (
                        <article key={note.noteId}>
                          <button onClick={(e) => jump(note.snapshot, e.currentTarget)}>
                            {where(note.snapshot)} · 返回原文
                          </button>
                          <pre>{note.snapshot.raw || '区域手记'}</pre>
                          <p>{note.body}</p>
                          {note.previous && (
                            <small>
                              关联旧版 {note.previous.revision.slice(0, 10)} · {note.previous.noteId.slice(0, 10)}
                            </small>
                          )}
                          <button
                            disabled={!!draft}
                            onClick={() => {
                              edit({
                                ...fresh(note.snapshot),
                                noteId: note.noteId,
                                body: note.body,
                                expectedNoteRev: note.noteRev,
                              })
                            }}
                          >
                            编辑 v{note.noteRev}
                          </button>
                        </article>
                      ))}
                    </div>
                    {draft && (
                      <div className="pr-compose">
                        {draft.prior && (
                          <p>
                            确认重绑旧版 {draft.prior.revision.slice(0, 10)} 笔记 {draft.prior.noteId.slice(0, 10)}{' '}
                            到当前选区
                          </p>
                        )}
                        {where(draft.snapshot)}
                        <pre>{draft.snapshot.raw || '区域手记'}</pre>
                        <textarea
                          aria-label="笔记正文"
                          autoFocus
                          disabled={saving}
                          maxLength={16000}
                          value={draft.body}
                          onChange={(e) => edit({ ...draft, body: e.target.value, opId: id() })}
                        />
                        {fault && <p role="alert">{fault}</p>}
                        {conflict && (
                          <div>
                            磁盘版本 v{conflict.noteRev}
                            <pre>{conflict.body}</pre>
                            <button
                              disabled={saving}
                              onClick={() => {
                                edit({ ...draft, expectedNoteRev: conflict.noteRev, opId: id() })
                                compare(undefined)
                                problem('已选择覆盖当前版本，请核对后重试')
                              }}
                            >
                              采用我的版本
                            </button>
                            <button
                              disabled={saving}
                              onClick={() => {
                                edit({ ...fresh(draft.snapshot), body: draft.body })
                                compare(undefined)
                                problem('')
                              }}
                            >
                              另存为新笔记
                            </button>
                          </div>
                        )}
                        <button disabled={saving} onClick={discard}>
                          放弃
                        </button>
                        <button
                          className="pr-primary"
                          disabled={saving || !draft.body.trim() || !!conflict}
                          onClick={save}
                        >
                          {saving ? '保存中…' : fault ? '重试' : draft.prior ? '确认重绑并保存' : '保存'}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </aside>
            )}
          </div>
          {pick && (
            <section className="pr-preview">
              <div>
                <b>
                  {where(pick)} ·{' '}
                  {area ? '区域 · 视觉模型未配置' : pick.tsv !== undefined ? '表格 TSV' : '选区预览'}
                </b>
                <button aria-label="清除选择" onClick={() => begin()}>
                  <X />
                </button>
                {pick.fragments.length > 1 && (
                  <details>
                    <summary>核对 {pick.fragments.length} 个片段</summary>
                    {pick.fragments.map((f, i) => (
                      <p key={i}>
                        {i + 1} · 第 {f.frame.page0 + 1} 页{' '}
                        {f.cell &&
                          [f.cell.rowLabel, ...f.cell.headers, f.cell.unit, ...f.cell.footnotes]
                            .filter(Boolean)
                            .join(' / ')}{' '}
                        {f.text || '区域'}
                      </p>
                    ))}
                  </details>
                )}
                {cell && (
                  <>
                    {cell.headers.join(' / ')} {cell.unit} {cell.footnotes.join(' ')}
                    <button
                      onClick={() => select([{ kind: 'table', page0: n!, tableId: cell.tableId, row: cell.row }])}
                    >
                      整行
                    </button>
                    <button
                      onClick={() => select([{ kind: 'table', page0: n!, tableId: cell.tableId, col: cell.col }])}
                    >
                      整列
                    </button>
                    <button onClick={() => select([{ kind: 'table', page0: n!, tableId: cell.tableId }])}>
                      整表
                    </button>
                  </>
                )}
              </div>
              <pre>
                {pick.tsv ?? pick.raw}
                {area &&
                  pick.fragments
                    .filter((f) => f.source === 'area' && !f.cell)
                    .map(
                      (f) =>
                        ' 第 ' +
                        (f.frame.page0 + 1) +
                        ' 页 · 区域 ' +
                        [...f.quad[0], ...f.quad[2]].map((x) => (100 * x).toFixed(1) + '%').join(' / '),
                    )
                    .join('\n')}
              </pre>
              {!pick.omissions?.length && pick.joined !== pick.raw && (
                <details>
                  <summary>查看断词重连 · 仅供阅读</summary>
                  <pre>{pick.joined}</pre>
                </details>
              )}
              {!area && (
                <>
                  <button
                    title="系统可能保留剪贴板历史或跨设备同步"
                    onClick={() =>
                      client
                        .run('copy', {
                          snapshotId: pick.snapshotId,
                          format: pick.tsv !== undefined ? 'tsv' : 'raw',
                          opId: id(),
                          userAction: true,
                        })
                        .then(
                          () => notify('已复制'),
                          (e) => notify(message(e)),
                        )
                    }
                  >
                    复制{pick.tsv !== undefined ? ' TSV' : ''}
                  </button>
                  <button
                    className="pr-primary"
                    onClick={() => {
                      attach(pick)
                      begin()
                      panel('Chat', true)
                    }}
                  >
                    {attachment ? '替换附件' : '放入 Chat'}
                  </button>
                </>
              )}
              <button
                onClick={() => {
                  if (!draft) {
                    edit(fresh(pick))
                    begin()
                  } else notify('请先处理已有草稿')
                  panel('笔记', true)
                }}
              >
                {area ? '添加手记' : '添加笔记'}
              </button>
              {!area && <small className="pr-risk">系统剪贴板可能保留历史或跨设备同步</small>}
            </section>
          )}
          {target?.snapshot && target.snapshot.fragments.length > 1 && (
            <div className="pr-parts">
              {target.snapshot.fragments.map((f, i) =>
                i === 0 ||
                target.snapshot!.fragments[i - 1].frame.page0 !== f.frame.page0 ||
                target.snapshot!.omissions?.some((o) => o.beforeFragment === i) ? (
                  <button key={i} onClick={(e) => jump(target.snapshot!, back.current ?? e.currentTarget, i)}>
                    第 {f.frame.page0 + 1} 页{target.snapshot!.omissions?.length ? ' · 片段 ' + (i + 1) : ''}
                  </button>
                ) : null,
              )}
            </div>
          )}
          {returnTo && (
            <button
              className="pr-return"
              onClick={() => {
                panel(returnTo)
                remember(undefined)
                requestAnimationFrame(() => {
                  const el = back.current?.isConnected
                    ? back.current
                    : box.current?.querySelector<HTMLElement>('aside button[aria-pressed=true]')
                  el?.focus()
                })
              }}
            >
              返回{returnTo === 'Chat' ? '回答' : '笔记'}
            </button>
          )}
          {info && (
            <div role="status" className="pr-toast" onClick={() => notify('')}>
              {info}
            </div>
          )}
        </>
      )}
    </div>
  )
}
