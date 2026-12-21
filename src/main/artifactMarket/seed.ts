import { BundledSeed } from './marketService'
import { PackManifest } from '../../shared/artifactMarket'

/**
 * 内置播种数据（对齐 ZCode bundled-marketplace 机制）：三个官方内容包 = 画廊
 * 「创建新内容」三张模板卡的 pack 化。内容与 ArtifactsGalleryView 硬编码模板一致
 * （固定中文案，画廊创建卡仍走 i18n 实时生成，市场包是可分发副本）。
 * 由 createArtifactMarketService 的 seedIfNeeded 首启物化进 cache，hash 幂等。
 */

function pack(name: string, version: string, description: string, category: string, artifacts: Record<string, string>, manifestExtra?: Partial<PackManifest>) {
  return {
    entry: { name, version, description, category },
    manifest: { name, version, description, author: { name: 'NEXUS' }, license: 'MIT', artifacts: 'artifacts', ...manifestExtra },
    files: {
      'README.md': `# ${name}\n\n${description}\n`,
      ...Object.fromEntries(Object.entries(artifacts).map(([file, text]) => [`artifacts/${file}`, text]))
    }
  }
}

export const bundledSeed: BundledSeed = {
  id: 'nexus-bundled',
  description: 'NEXUS 官方内容市场：内置与官方内容包。',
  featured: ['doc-template', 'slide-template', 'design-prototype'],
  packs: [
    pack('doc-template', '1.0.0', '空白 Markdown 文档模板，适合长文、报告与规范。', 'docs', {
      'untitled-doc.md': `---
identifier: untitled-doc
title: 未命名文档
type: text/markdown
language: markdown
---

# 未命名文档

本节：在此开始撰写。支持在画板中预览、划词提问与导出。
`
    }),
    pack('slide-template', '1.0.0', '单页幻灯片模板（HTML + Tailwind），适合演示与公告页。', 'docs', {
      'slide.html': `---
identifier: slide
title: 演示幻灯片
type: text/html
language: html
---

<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-amber-50/40 text-stone-900 flex items-center justify-center min-h-screen p-8">
  <div class="max-w-2xl w-full bg-white rounded-2xl shadow-xl p-12 border border-stone-200 text-center">
    <span class="text-xs uppercase tracking-widest text-[#d97757] font-semibold">幻灯片</span>
    <h1 class="text-4xl font-serif font-bold text-stone-900 mt-3">演示幻灯片</h1>
  </div>
</body>
</html>
`
    }),
    pack('design-prototype', '1.0.0', '移动端交互原型模板（React + Tailwind + Lucide）。', 'design', {
      'prototype.tsx': `---
identifier: prototype
title: 移动端交互原型
type: application/vnd.ant.react
language: typescript
---

import React, { useState } from 'react';
import { Smartphone, Bell, Heart, Share2, Sparkles } from 'lucide-react';

export default function MobilePrototype() {
  const [likes, setLikes] = useState(42);
  const [liked, setLiked] = useState(false);

  return (
    <div className="flex items-center justify-center min-h-screen bg-neutral-100 p-6">
      <div className="w-[340px] bg-white rounded-[40px] shadow-2xl border-[6px] border-neutral-900 overflow-hidden flex flex-col h-[640px]">
        {/* Dynamic Island */}
        <div className="pt-3 flex justify-center bg-white shrink-0">
          <div className="w-24 h-4 bg-neutral-900 rounded-full" />
        </div>
        {/* Header */}
        <div className="p-5 flex items-center justify-between border-b border-neutral-100">
          <div className="flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-purple-600" />
            <span className="font-semibold text-sm">Design Prototype</span>
          </div>
          <Bell className="w-4 h-4 text-neutral-400" />
        </div>
        {/* Body */}
        <div className="p-5 flex-1 flex flex-col justify-center items-center text-center">
          <div className="w-20 h-20 rounded-2xl bg-purple-100 flex items-center justify-center text-purple-600 mb-4 shadow-sm">
            <Smartphone className="w-10 h-10" />
          </div>
          <h2 className="text-xl font-bold text-neutral-900">交互原型体验</h2>
          <p className="text-xs text-neutral-500 mt-2 px-4 leading-relaxed">
            支持实时 React 状态渲染、Tailwind 响应式布局与 Lucide 矢量图标集成。
          </p>
          <button
            onClick={() => {
              setLiked(!liked);
              setLikes(l => liked ? l - 1 : l + 1);
            }}
            className="mt-6 flex items-center gap-2 px-5 py-2.5 rounded-full bg-neutral-900 text-white text-xs font-medium hover:bg-neutral-800 transition-transform active:scale-95"
          >
            <Heart className={\`w-4 h-4 \${liked ? 'fill-red-500 text-red-500' : ''}\`} />
            <span>点赞 ({likes})</span>
          </button>
        </div>
      </div>
    </div>
  );
}
`
    })
  ]
}
