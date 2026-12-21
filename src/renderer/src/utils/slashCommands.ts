// composer 斜杠命令：/slides /design /doc 生成产物，/artifacts 打开产物列表
// 模板钉死 antArtifact 输出格式（成对闭合标签 + 合法 identifier），由既有流式管线解析入库

export const SLASH_COMMAND_NAMES = ['slides', 'design', 'doc', 'artifacts'] as const
export type SlashCommandName = (typeof SLASH_COMMAND_NAMES)[number]

export const TEMPLATE_COMMANDS: SlashCommandName[] = ['slides', 'design', 'doc']

interface TemplateSpec {
  type: string
  language: string
  kindLabel: string
  requirement: string
}

const TEMPLATES: Record<'slides' | 'design' | 'doc', TemplateSpec> = {
  slides: {
    type: 'text/html',
    language: 'html',
    kindLabel: '演示文稿（HTML 幻灯片）',
    requirement:
      '单个自包含 HTML 文件：所有 CSS/JS 全部内联，不引用任何外部 CDN、字体或网络资源；页面按 16:9 比例分页（每页一个 section，支持左右方向键翻页）；每页信息密度克制、有大标题'
  },
  design: {
    type: 'application/vnd.ant.react',
    language: 'tsx',
    kindLabel: '可交互设计画布（React 组件）',
    requirement:
      '单个文件默认导出的 React 函数组件；用 Tailwind className 写样式；强调可交互（含状态与事件处理），不依赖外部图片或网络资源'
  },
  doc: {
    type: 'text/markdown',
    language: 'markdown',
    kindLabel: 'Markdown 文档',
    requirement: '单个 Markdown 文档：结构化标题层级、列表与表格，长文完整成稿'
  }
}

function buildTemplate(command: 'slides' | 'design' | 'doc', description: string): string {
  const spec = TEMPLATES[command]
  return [
    `请创建一份${spec.kindLabel}。需求如下：`,
    '',
    description,
    '',
    '【输出格式硬性要求】',
    '1. 产物必须完整放在一对成对的 antArtifact 标签内，标签格式：',
    '<antArtifact identifier="kebab-case-id" title="产物标题" type="' + spec.type + '" language="' + spec.language + '">',
    '（完整产物内容）',
    '</antArtifact>',
    '2. identifier 只用小写字母、数字和连字符（a-z、0-9、-），语义化命名，本次生成内保持不变',
    '3. 开始标签与结束标签必须成对且完整闭合，type 必须是 "' + spec.type + '"',
    '4. ' + spec.requirement,
    '5. antArtifact 标签之外只写一句简短说明，不要重复产物内容'
  ].join('\n')
}

/** 输入是否处于「正在输入斜杠命令」状态：以 / 开头且该 token 内无空白（含纯 '/'） */
export function parseSlashQuery(input: string): string | null {
  const m = /^\s*\/([a-zA-Z]*)$/.exec(input)
  return m ? m[1].toLowerCase() : null
}

/** 按已输入前缀过滤命令名（保持定义顺序） */
export function filterSlashCommands(query: string): SlashCommandName[] {
  return SLASH_COMMAND_NAMES.filter((name) => name.startsWith(query))
}

/** 原始输入是否为 /artifacts（打开列表，不发送消息） */
export function isArtifactsCommand(rawPrompt: string): boolean {
  return rawPrompt.trim().toLowerCase() === '/artifacts'
}

// 命令名容错单复数（用户常漏/多打 s）：漏容错时原文漏给模型，会被当成技能调用而完全偏离 artifacts 流程
const COMMAND_ALIASES: Record<string, 'slides' | 'design' | 'doc'> = {
  slides: 'slides',
  slide: 'slides',
  design: 'design',
  designs: 'design',
  doc: 'doc',
  docs: 'doc'
}

/** 模板命令展开为引擎提示词；缺简述用通用兜底；非命令返回 null */
export function expandSlashCommand(rawPrompt: string): string | null {
  const m = /^\s*\/(slides?|designs?|docs?)\s*([\s\S]*)$/.exec(rawPrompt)
  if (!m) return null
  return buildTemplate(COMMAND_ALIASES[m[1]], m[2].trim() || '主题自拟，内容充实完整')
}
