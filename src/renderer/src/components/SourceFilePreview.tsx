import { useMemo } from 'react'
import { marked } from 'marked'
import { parseFragment, type DefaultTreeAdapterMap } from 'parse5'
import { useSourceText } from './SourceFileText'

// Parse without a browser document. Rebuild inert formatting only, dropping every attribute,
// URL, media resource and active element before the sandboxed document is created.
const allowed = new Set('h1 h2 h3 h4 h5 h6 p b i em strong del s hr br ul ol li blockquote pre code table thead tbody th tr td details summary kbd div span sup sub'.split(' '))
function inert(node: DefaultTreeAdapterMap['childNode']): string {
  if (node.nodeName === '#text' && 'value' in node) {
    return node.value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
  }
  if (!('tagName' in node) || ['script', 'style', 'template', 'iframe', 'svg', 'object', 'noscript'].includes(node.tagName)) return ''
  const content = node.childNodes.map(inert).join('')
  return allowed.has(node.tagName) ? '<' + node.tagName + '>' + content + '</' + node.tagName + '>' : content
}

export function SourceFilePreview({ path, draft, visible }: {path:string; draft:string; visible:boolean}) {
  const t = useSourceText()
  const html = useMemo(() => {
    try {
      const input = /\.(md|markdown)$/i.test(path) ? marked.parse(draft, { async: false }) : draft
      const body = parseFragment(input).childNodes.map(inert).join('')
      return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
        <style>body{font:15px/1.6 system-ui,sans-serif;margin:24px;color:#302f2c;overflow-wrap:anywhere}pre,code{white-space:pre-wrap;background:#f4f3ef}pre,td,th{padding:.5em}td,th{border:1px solid #ddd}table{border-collapse:collapse}blockquote{border-left:2px solid #ccc;margin-left:0;padding-left:1em}</style>
        <body>${body}</body>`
    } catch { return null }
  }, [path, draft])
  return html === null ? <p hidden={!visible}>{t('Preview unavailable.')}</p> :
    <iframe data-testid="source-file-frame" sandbox="" referrerPolicy="no-referrer" title={t('Preview')} hidden={!visible} srcDoc={html} />
}
