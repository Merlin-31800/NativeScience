/**
 * Word TRK-03:"Different authors' changes are indicated with different colors."
 * 按作者名稳定散列(FNV-1a)到 10 色循环:同一作者任何会话都得到同一颜色;
 * slot 0 沿用既有 --docs-paper-rev-ink 红色,单作者文档观感不变。
 * 每色给出 light(纸面墨色)/dark(暗页提亮)双档。确切的 Word 官方作者色板
 * 无公开文档(需实测校准,见对比文件 TRK-03 备注),此处按可辨识度自定。
 */
const PALETTE: Array<{ ink: string; darkInk: string }> = [
  { ink: '#b91c1c', darkInk: '#ff8a8a' }, // 红 —— 既有 --docs-paper-rev-ink 双档
  { ink: '#1d4ed8', darkInk: '#8ab4f8' }, // 蓝
  { ink: '#0f766e', darkInk: '#4dd6c3' }, // 青
  { ink: '#86198f', darkInk: '#e879f9' }, // 紫
  { ink: '#a16207', darkInk: '#facc15' }, // 琥珀
  { ink: '#be185d', darkInk: '#f9a8d4' }, // 玫红
  { ink: '#166534', darkInk: '#86efac' }, // 绿
  { ink: '#4338ca', darkInk: '#a5b4fc' }, // 靛
  { ink: '#0e7490', darkInk: '#67e8f9' }, // 湖蓝
  { ink: '#7c2d12', darkInk: '#fdba74' }, // 棕
]

export function revisionAuthorColor(author: string): { ink: string; darkInk: string } {
  if (!author) return PALETTE[0]!
  let h = 0x811c9dc5
  for (let i = 0; i < author.length; i++) {
    h ^= author.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return PALETTE[h % PALETTE.length]!
}

/** 内联自定义属性串,供 CSS 双档取色(color/text-decoration/border-left 等) */
export function revisionAuthorVars(author: string): string {
  const { ink, darkInk } = revisionAuthorColor(author)
  return `--rev-ink:${ink};--dk-rev-ink:${darkInk}`
}
