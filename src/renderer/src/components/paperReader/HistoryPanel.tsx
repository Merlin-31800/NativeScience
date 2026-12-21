import { useEffect, useRef, useState } from 'react'
import type { HistoryReview, PaperResults } from '@shared/paperReader'
import { Client, message } from './client'

export type Prior = PaperResults['listNotes']['history'][number]
type Props = {
  client: Client
  records: Prior[]
  issues: PaperResults['listNotes']['historyIssues']
  canBind: boolean
  bind: (prior: Prior) => void
}
// History is display-only. Never promote a legacy excerpt into a Snapshot,
// draft body, clipboard write, search, or a document position.
export default function HistoryPanel({ client, records, issues, canBind, bind }: Props) {
  const job = useRef<AbortController | undefined>(undefined)
  const [current, pick] = useState<Prior>(),
    [result, set] = useState<HistoryReview>(),
    [error, fail] = useState('')
  useEffect(() => () => job.current?.abort(), [])
  function clear() {
    job.current?.abort()
    set(undefined)
    pick(undefined)
    fail('')
  }
  async function review(prior: Prior) {
    clear()
    pick(prior)
    const ac = (job.current = new AbortController())
    try {
      const value = await client.run(
        'readHistory',
        { previousRevision: prior.revision, previousNoteId: prior.noteId },
        ac.signal,
      )
      if (ac.signal.aborted) return
      if (
        value.status === 'available' &&
        (value.trusted !== false ||
          value.revision !== prior.revision ||
          value.noteId !== prior.noteId ||
          value.noteRev !== prior.noteRev ||
          value.pages0.some((n) => n < 0 || n >= client.doc!.pages))
      ) {
        fail('旧版身份或内容已变化，请刷新后核对')
        return
      }
      set(value)
    } catch (e) {
      if (!ac.signal.aborted) fail(message(e))
    }
  }
  return (
    <>
      {issues?.map((i) => (
        <p role="alert" key={i.revision}>
          旧版 {i.revision.slice(0, 10)} 的记录无法验证，已隔离。请保留备份并检查记录。
        </p>
      ))}
      {!!records.length && (
        <details
          onToggle={(e) => {
            if (!e.currentTarget.open) clear()
          }}
        >
          <summary>其他版本的笔记 · {records.length} 条</summary>
          <p>排版或文件已变化。原句可能重复，旧位置可能失效。请核对后在当前页面重新选择，原记录保留。</p>
          {records.map((v) => (
            <div className="pr-old" key={v.revision + v.noteId}>
              <small>
                版本 {v.revision.slice(0, 10)} · 笔记 {v.noteId.slice(0, 10)} v{v.noteRev}
              </small>
              <button onClick={() => review(v)}>核对旧笔记</button>
              {current?.revision === v.revision && current.noteId === v.noteId && (
                <div className="pr-review" role="status">
                  {error ||
                    (!result ? (
                      '正在本机核对…'
                    ) : result.status === 'available' ? (
                      <>
                        <b>旧版记录 · 未核验 · 仅供对照</b>
                        <p>旧摘录可能包含页面上不可见的文字。请对照纸面重新选择，不可用作引用依据。</p>
                        <p>
                          {result.layout} · 第 {[...new Set(result.pages0.map((n) => n + 1))].join('、')} 页
                        </p>
                        旧摘录<pre>{result.excerpt || '区域手记'}</pre>
                        旧正文<pre>{result.body}</pre>
                      </>
                    ) : result.status === 'missing' ? (
                      '旧记录已失效，请刷新列表并重新定位。'
                    ) : result.reason === 'DOCUMENT_CHANGED' ? (
                      '文件内容已变化，无法显示旧摘录。请核对原文件，手动重新定位。'
                    ) : result.reason === 'CURRENT_REVISION' ? (
                      '这是当前版本，请刷新后在笔记列表中查看。'
                    ) : (
                      '旧记录无法验证，已限制访问。'
                    ))}
                  {result &&
                    (result.status === 'available' ||
                      (result.status === 'restricted' && result.reason === 'DOCUMENT_CHANGED')) && (
                      <>
                        <p>在本版选好原文再重绑。请重新填写正文。</p>
                        <button
                          disabled={!canBind}
                          onClick={() => {
                            bind(v)
                            clear()
                          }}
                        >
                          使用当前选区重绑
                        </button>
                      </>
                    )}
                  <button onClick={clear}>取消核对</button>
                </div>
              )}
            </div>
          ))}
        </details>
      )}
    </>
  )
}
