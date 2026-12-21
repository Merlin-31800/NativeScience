import { Package } from 'lucide-react'
import { templates } from '@shared/modelSettings'
const icons = import.meta.glob<string>('../assets/providers/*', { eager: true, import: 'default', query: '?url' })
export function ProviderLogo({ id, size = 16 }: { id?: string; size?: number }) {
  const logo = id === 'codex' ? 'openai' : templates.find((t) => t.id === id)?.logo ?? id
  const src = icons['../assets/providers/' + logo + '.png'] ?? icons['../assets/providers/' + logo + '.svg']
  const dark = icons['../assets/providers/' + logo + '-dark.svg']
  if (dark)
    return (
      <span style={{ width: size, height: size, flexShrink: 0 }}>
        <img alt="" src={src} className="dark:hidden" />
        <img alt="" src={dark} className="hidden dark:block" />
      </span>
    )
  return src ? (
    <img
      width={size}
      height={size}
      style={{ width: size, height: size, objectFit: 'contain', flexShrink: 0 }}
      alt=""
      src={src}
    />
  ) : (
    <Package size={size} />
  )
}
