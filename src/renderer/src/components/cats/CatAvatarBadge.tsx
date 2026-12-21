import { Bot } from 'lucide-react'
import { PRESET_AVATARS, parsePresetAvatarId } from '../../../../shared/catsTemplates'

export interface CatAvatarBadgeProps {
  avatarHash?: string | null
  avatarDataUrl?: string | null
  displayName: string
  size?: number
}

export function CatAvatarBadge({
  avatarHash,
  avatarDataUrl,
  displayName,
  size = 28,
}: CatAvatarBadgeProps) {
  if (avatarDataUrl) {
    return (
      <img
        src={avatarDataUrl}
        alt={displayName}
        data-testid="cat-avatar-img"
        style={{
          width: size,
          height: size,
          borderRadius: '50%',
          objectFit: 'cover',
          flexShrink: 0,
          border: '1px solid #e5e5e5',
        }}
      />
    )
  }
  const presetId = parsePresetAvatarId(avatarHash)
  const preset = presetId ? PRESET_AVATARS.find(p => p.id === presetId) : undefined
  if (preset) {
    return (
      <span
        aria-label={displayName}
        data-testid={`cat-avatar-preset-${preset.id}`}
        style={{
          width: size,
          height: size,
          borderRadius: '50%',
          backgroundColor: preset.bgColor,
          color: preset.accentColor,
          display: 'inline-flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontSize: Math.round(size * 0.56),
          flexShrink: 0,
          border: '1px solid rgba(0,0,0,0.06)',
        }}
      >
        {preset.symbol}
      </span>
    )
  }
  return (
    <span
      aria-label={displayName}
      style={{
        width: size,
        height: size,
        borderRadius: '50%',
        backgroundColor: '#f5f5f5',
        color: '#737373',
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
        border: '1px solid #e5e5e5',
      }}
    >
      <Bot size={Math.round(size * 0.55)} />
    </span>
  )
}
