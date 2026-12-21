import type { ProjectDetail } from './ProjectDetailDrawer'

function thumbnail(title: string, background: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop stop-color="${background}"/><stop offset="1" stop-color="#111827"/></linearGradient></defs><rect width="640" height="360" rx="28" fill="url(#g)"/><circle cx="520" cy="70" r="90" fill="${accent}" opacity=".35"/><rect x="54" y="56" width="532" height="248" rx="18" fill="#0b1020" opacity=".72"/><rect x="78" y="82" width="484" height="18" rx="9" fill="${accent}" opacity=".8"/><rect x="78" y="124" width="330" height="12" rx="6" fill="#e5e7eb" opacity=".82"/><rect x="78" y="152" width="420" height="12" rx="6" fill="#94a3b8" opacity=".55"/><rect x="78" y="202" width="180" height="44" rx="12" fill="${accent}" opacity=".82"/><text x="78" y="286" fill="#f8fafc" font-family="Arial,sans-serif" font-size="24" font-weight="700">${title}</text></svg>`
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
}

export const DEFAULT_PROJECTS: readonly ProjectDetail[] = [
  {
    id: 'atlas-browser',
    title: 'ATLAS Browser',
    thumbnailUrl: thumbnail('ATLAS Browser', '#2563eb', '#38bdf8'),
    badge: '优先研究',
    tags: ['Electron', 'TypeScript'],
    repositoryUrl: 'https://github.com/atlas-browser/atlas',
    summary: '项目化的 AI 浏览器工作区。',
    features: [
      '网页、任务、笔记和书签整合',
      'Agent 可以操作网页和管理项目资料',
      '支持多种 Agent 后端'
    ],
    sections: [
      {
        heading: 'AI Agent 是核心',
        paragraphs: [
          'ATLAS Browser 把地址栏、搜索框和 Agent 命令入口放进同一个项目化工作区。输入自然语言要求后，Agent 可以生成可复用的网页任务并继续执行。'
        ]
      },
      {
        heading: '浏览器体验',
        paragraphs: [
          '它保留了常规浏览器的多标签页、独立导航和网页上下文，同时把任务、笔记和书签放到同一条工作流中。'
        ]
      },
      {
        heading: '与普通 AI 浏览器的区别',
        paragraphs: [
          '项目资料和浏览上下文可以持续复用，Agent 的每次操作都围绕当前工作区展开，适合连续研究和自动化任务。'
        ]
      },
      {
        heading: '项目状态',
        paragraphs: ['适合作为完整 AI 浏览器架构的研究起点。']
      }
    ]
  },
  {
    id: 'luma-browser',
    title: 'LumaBrowser',
    thumbnailUrl: thumbnail('LumaBrowser', '#7c3aed', '#f472b6'),
    badge: '优先研究',
    tags: ['Electron', 'JavaScript', 'Chromium'],
    repositoryUrl: 'https://github.com/lumalabs/lumabrowser',
    summary: '面向桌面端的本地 AI 浏览器。',
    features: ['llama.cpp 推理', 'AI Chat、Agent、MCP', '支持 Windows、macOS 和 Linux']
  },
  {
    id: 'nebula',
    title: 'Nebula',
    thumbnailUrl: thumbnail('Nebula', '#0f766e', '#2dd4bf'),
    badge: '优先研究',
    tags: ['Electron'],
    repositoryUrl: 'https://github.com/nebula-browser/nebula',
    summary: '多标签 AI 浏览器。',
    features: ['AI Agent 命令入口', '可以生成 Web App 并在新标签页运行']
  },
  {
    id: 'sting-ai-browser',
    title: 'Sting AI Browser',
    thumbnailUrl: thumbnail('Sting AI Browser', '#be123c', '#fb7185'),
    badge: '优先研究',
    tags: ['Electron', 'TypeScript'],
    repositoryUrl: 'https://github.com/sting-ai/browser',
    summary: '带有 Agent 工作流的传统浏览器。',
    features: ['保留常规浏览器能力', '支持任务自动化和页面操作']
  },
  {
    id: 'browser-use',
    title: 'Browser Use',
    thumbnailUrl: thumbnail('Browser Use', '#92400e', '#f59e0b'),
    tags: ['Python', 'Playwright'],
    repositoryUrl: 'https://github.com/browser-use/browser-use',
    summary: '让 AI Agent 能够可靠地操作网页。',
    features: ['页面导航和点击', '数据提取与任务执行', '适合构建浏览器 Agent']
  },
  {
    id: 'browsergym',
    title: 'BrowserGym',
    thumbnailUrl: thumbnail('BrowserGym', '#166534', '#4ade80'),
    tags: ['Python', 'Benchmark'],
    repositoryUrl: 'https://github.com/ServiceNow/BrowserGym',
    summary: '浏览器 Agent 的训练与评测环境。',
    features: ['多种浏览器任务环境', '统一的 Agent 评测接口']
  },
  {
    id: 'open-browser',
    title: 'Open Browser',
    thumbnailUrl: thumbnail('Open Browser', '#334155', '#a5b4fc'),
    tags: ['TypeScript', 'Playwright'],
    repositoryUrl: 'https://github.com/open-browser/open-browser',
    summary: '面向 Agent 的浏览器自动化工具包。',
    features: ['多模型接入', '网页导航、点击和数据提取']
  },
  {
    id: 'browser-agent',
    title: 'Browser Agent',
    thumbnailUrl: thumbnail('Browser Agent', '#581c87', '#c084fc'),
    tags: ['Chrome MV3', 'Agent Runtime'],
    repositoryUrl: 'https://github.com/browser-agent/browser-agent',
    summary: '把网页能力封装成可审计的 Agent Tools。',
    features: ['Typed Tools', 'DOM 执行与结果验证', '权限分级和审计日志']
  }
]
