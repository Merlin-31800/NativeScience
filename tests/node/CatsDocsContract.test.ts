import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function readDoc(name: string): string {
  return readFileSync(fileURLToPath(new URL(`../../docs/${name}`, import.meta.url)), 'utf8')
}

describe('Cats docs current-state contract (B-08)', () => {
  it('CATS_NATIVE_SCIENCE_PLAN.md records current navigation and historical PASS corrections', () => {
    const doc = readDoc('CATS_NATIVE_SCIENCE_PLAN.md')
    expect(doc).toContain('## 当前真实导航面 / 状态更正（2026-12-21）')
    expect(doc).toContain('旧 7-tab 工作台已退休')
    expect(doc).toContain('旧面板已删除（J3B）')
    expect(doc).toContain('src/shared/catsMcpPolicy.ts')
    expect(doc).toContain('formatCatsError')
    expect(doc).toContain('useCatsText()')
    expect(doc).toContain('Native 非 Cats UI 才直接使用 `useI18n()`')
    expect(doc).toContain('src/preload/index.d.ts')
    expect(doc).toContain('src/shared/catsBridgeTypes.ts')
    // Historical PASS rows keep their original evidence and carry an explicit correction note.
    expect(doc).toMatch(/Batch 2 · Cats Workbench[\s\S]*历史记录：原 44\/44 PASS 仅代表当时组件级测试/)
    expect(doc).toMatch(/P5-1 · `CatWorkspacePanel`[\s\S]*旧面板已删除（J3B）|P5-1 · `CatWorkspacePanel`[\s\S]*原 PASS 仅覆盖当时独立组件测试/)
  })

  it('HANDOFF_NEXT_SESSION.md records J1/J2/J3 closure and marks deleted-panel PASS as history', () => {
    const doc = readDoc('HANDOFF_NEXT_SESSION.md')
    expect(doc).toContain('当前真实状态 / 已收口批次 J1/J2/J3 摘要（2026-12-21 更正）')
    expect(doc).toContain('旧 7-tab 工作台已退休')
    expect(doc).toContain('旧面板已删除（J3B）')
    expect(doc).toContain('useCatsText()')
    expect(doc).toContain('CatGroupsPanel` 及旧 DOM 测试已删除')
    expect(doc).toMatch(/去重 P5-1[\s\S]*旧面板已删除（J3B）\/仅历史记录/)
  })

  it('CATS_PERF_AUDIT_PLAN.md marks historical deleted-panel rows', () => {
    const doc = readDoc('CATS_PERF_AUDIT_PLAN.md')
    expect(doc).toContain('**状态更正（2026-12-21）**')
    expect(doc).toContain('三个零引用旧面板 `CatGroupsPanel` / `CatWorkspacePanel` / `CatAutomationPanel` 已在 J3B 删除')
    expect(doc).toMatch(/P3-2a[\s\S]*旧面板 `CatGroupsPanel` 已删除[\s\S]*历史快照保留/)
    expect(doc).toMatch(/P5-Fix3[\s\S]*旧面板 `CatGroupsPanel` 已删除[\s\S]*历史快照保留/)
  })
})