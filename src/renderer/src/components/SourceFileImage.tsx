import { useRef, useState } from 'react'
import { Maximize, Minus, Plus } from 'lucide-react'
import type { SourceFile } from '@shared/sourceFiles'
import { useSourceText } from './SourceFileText'

export function SourceFileImage({file}:{file:Extract<SourceFile,{kind:'image'}>}) {
  const t = useSourceText()
  const viewport = useRef<HTMLDivElement>(null)
  const [scale,setScale] = useState<number>()
  const zoom = (factor:number)=>{
    const area = viewport.current
    const fitted = area && area.clientWidth && area.clientHeight
      ? Math.min(1,area.clientWidth/file.width,area.clientHeight/file.height) : 1
    setScale(Math.max(.01,Math.min(8,(scale??fitted)*factor)))
  }
  return <>
    <div className="source-files-tools source-image-actions">
      <button type="button" title={t('Zoom out')} disabled={scale===.01} onClick={()=>zoom(.8)}><Minus/></button>
      <button type="button" title={t('Actual size')} onClick={()=>setScale(1)}>
        {scale===undefined ? t('Fit') : Math.round(scale*100)+'%'}
      </button>
      <button type="button" data-testid="source-image-zoom-in" title={t('Zoom in')} disabled={scale===8} onClick={()=>zoom(1.25)}><Plus/></button>
      <button type="button" data-testid="source-image-fit" title={t('Fit image')} onClick={()=>setScale(undefined)}><Maximize/></button>
      <small>{file.width} × {file.height}</small>
    </div>
    <div className="source-image-view" ref={viewport} onDoubleClick={()=>setScale(scale===undefined?1:undefined)}>
      <img src={'data:'+file.mime+';base64,'+file.data} alt={file.path} draggable={false}
        style={scale===undefined?undefined:{maxWidth:'none',maxHeight:'none',width:file.width*scale,height:file.height*scale}}/>
    </div>
  </>
}
