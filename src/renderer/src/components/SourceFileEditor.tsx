import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSourceText } from './SourceFileText'
import { useSourceSyntax } from './SourceSyntax'

type Props = {
  path: string
  draft: string
  readOnly: boolean
  hidden: boolean
  numbers: boolean
  wrap: boolean
  jump?: { line: number }
  change: (value:string)=>void
}
const lineHeight = 21

// Only paint the visible line numbers. A 1 MiB source may have a million empty lines.
export function SourceFileEditor({ path,draft,readOnly,hidden,numbers,wrap,jump,change }:Props) {
  const t = useSourceText()
  const area = useRef<HTMLTextAreaElement>(null)
  const overlay = useRef<HTMLDivElement>(null)
  const [composing,setComposing] = useState(false)
  const syntax = useSourceSyntax(path, hidden || composing ? '' : draft)
  const painted = syntax !== null
  const [offset,setOffset] = useState(0)
  const [height,setHeight] = useState(0)
  const total = useMemo(()=>{
    if (!numbers) return 0
    let count = 1
    for (let i=0;i<draft.length;i++) if (draft.charCodeAt(i)===10) count++
    return count
  },[draft,numbers])
  function scroll(input: HTMLTextAreaElement) {
    if (numbers) setOffset(input.scrollTop)
    if (overlay.current) {
      overlay.current.scrollTop = input.scrollTop
      overlay.current.scrollLeft = input.scrollLeft
    }
  }
  useLayoutEffect(()=>{
    const input=area.current
    if (!input || (!numbers && !painted) || hidden) return
    const size = ()=>{
      if (numbers) setHeight(input.clientHeight)
      if (overlay.current) {
        // Only the native control has scrollbars. Mirror its actual viewport.
        overlay.current.style.width = input.clientWidth+'px'
        overlay.current.style.height = input.clientHeight+'px'
      }
      scroll(input)
    }
    size()
    const observer = new ResizeObserver(size)
    observer.observe(input)
    return ()=>observer.disconnect()
  },[numbers,hidden,painted,wrap])
  useLayoutEffect(()=>{
    const input = area.current
    if (!input || !jump) return
    const text = input.value
    let start = 0, line = 1
    while (line < jump.line) {
      const next = text.indexOf('\n',start)
      if (next===-1) break
      start = next+1
      line++
    }
    const end = text.indexOf('\n',start)
    input.focus({preventScroll:true})
    input.setSelectionRange(start,end===-1?text.length:end)
    input.scrollTop=Math.max(0,(line-1)*lineHeight-input.clientHeight/2)
    input.scrollLeft=0
    scroll(input)
  },[jump])
  const textStyle = { whiteSpace:wrap?'pre-wrap':'pre',overflowWrap:wrap?'anywhere':'normal' } as const
  const first = Math.floor(offset/lineHeight)
  const count = Math.max(0,Math.min(total-first,Math.ceil(height/lineHeight)+3))
  return <div hidden={hidden} className="source-editor">
    {numbers && <div className="source-editor-gutter" data-testid="source-file-gutter" aria-hidden="true"
      style={{width:String(total).length+3+'ch'}}>
      <div style={{transform:'translateY(-'+(offset%lineHeight)+'px)'}}>
        {Array.from({length:count},(_,i)=>i+first+1).join('\n')}
      </div>
    </div>}
    <div className="source-editor-surface">
      {painted && <div ref={overlay} className="source-syntax" data-testid="source-file-highlight"
        aria-hidden="true" style={textStyle} data-wrap={wrap} data-final-newline={draft.endsWith('\n')}>{syntax}</div>}
      <textarea ref={area} data-testid="source-file-editor" aria-label={t('File contents')} spellCheck={false}
        wrap={wrap?'soft':'off'} style={textStyle}
        hidden={hidden} readOnly={readOnly} value={draft} onChange={e=>change(e.currentTarget.value)}
        onCompositionStart={()=>setComposing(true)} onCompositionEnd={()=>setComposing(false)}
        onScroll={e=>scroll(e.currentTarget)}/>
    </div>
  </div>
}
