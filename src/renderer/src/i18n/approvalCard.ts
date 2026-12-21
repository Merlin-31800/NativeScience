import { useState, useEffect } from 'react'

export type ApprovalCardLang = 'zh' | 'en' | 'zh-TW' | 'ja' | 'ko' | 'es' | 'fr' | 'de'

export interface ApprovalCardStrings {
  /** 卡片类型标签：需要权限 */
  permissionRequired: string
  /** 卡片类型标签：需要回答 */
  answerRequired: string
  /** 卡片类型标签：实施计划 */
  implementationPlan: string
  /** 计划正文折叠态的展开按钮（一比一 ZCode planTool.panel.expand/collapse） */
  planExpand?: string
  planCollapse?: string
  pendingCount: (count: number) => string
  /** 状态行：等待确认 */
  awaitingConfirmation: string
  wantsToRunCommand: string
  wantsMoreInfo: string
  wantsToExecute: (toolName: string) => string
  wantsToApprovePlan: string
  wantsToWriteFile: string
  wantsToEditFile: string
  allowOnce: string
  allowOnceDesc: string
  allowSession: string
  allowSessionDesc: string
  allowAlwaysPrefix: (prefix: string) => string
  allowAlwaysPrefixDesc: string
  fullAccess: string
  fullAccessDesc: string
  denyOnce: string
  denyOnceDesc: string
  tellModel: string
  approvePlan: string
  approvePlanDesc: string
  keyHint: string
  confirm: string
  ignore: string
  skip: string
  next: string
  submit: string
  needsInput: string
  customAnswerPlaceholder: string
  answerAllFirst: string
  pageOf: (current: number, total: number) => string
  securityFooter: string
  editParameters: string
  editingParameters: string
  editParametersHint: string
  rejectFeedbackPlaceholder: string
  invalidJson: (message: string) => string
  paramsMustBeObject: string
}

const zhStrings: ApprovalCardStrings = {
  permissionRequired: '需要权限',
  answerRequired: '需要回答',
  implementationPlan: '实施计划',
  planExpand: '展开计划',
  planCollapse: '收起计划',
  pendingCount: (count) => `+${count} 个待处理`,
  awaitingConfirmation: '等待确认',
  wantsToRunCommand: '我需要运行以下命令：',
  wantsMoreInfo: '我需要更多信息才能继续：',
  wantsToExecute: (toolName) => `我需要执行 ${toolName}：`,
  wantsToApprovePlan: '我需要你确认这份实施计划：',
  wantsToWriteFile: '我需要写入以下文件：',
  wantsToEditFile: '我需要修改以下文件：',
  allowOnce: '允许',
  allowOnceDesc: '仅允许这一次',
  allowSession: '本会话总是允许',
  allowSessionDesc: '同类命令本会话内不再确认',
  allowAlwaysPrefix: (prefix) => `总是允许「${prefix}」开头`,
  allowAlwaysPrefixDesc: '写入 .nexus/rules 持久规则，此后同类命令自动放行',
  fullAccess: '完全访问',
  fullAccessDesc: '授予本会话完全访问权限，之后不再确认',
  denyOnce: '拒绝',
  denyOnceDesc: '这次先拒绝',
  tellModel: '告诉模型接下来应该怎么做…',
  approvePlan: '批准',
  approvePlanDesc: '退出计划模式并开始实施',
  keyHint: '使用 Tab / 上下键选择，回车或空格选中',
  confirm: '确认',
  ignore: '忽略',
  skip: '跳过',
  next: '下一步',
  submit: '提交',
  needsInput: '需要您的输入',
  customAnswerPlaceholder: '输入你的回答…',
  answerAllFirst: '请先回答所有问题',
  pageOf: (current, total) => `第 ${current} 项，共 ${total} 项`,
  securityFooter: '未经授权，我不会执行任何命令或绕过安全检查。',
  editParameters: '编辑参数',
  editingParameters: '正在编辑参数…',
  editParametersHint: '编辑参数（批准后将替换模型原始参数）',
  rejectFeedbackPlaceholder: '可选反馈：接下来应该怎么做？',
  invalidJson: (message) => `无效的 JSON: ${message}`,
  paramsMustBeObject: '参数必须是 JSON 对象（例如 {"filePath": "a.ts"}）'
}

const zhTWStrings: ApprovalCardStrings = {
  permissionRequired: '需要權限',
  answerRequired: '需要回答',
  implementationPlan: '實施計劃',
  planExpand: '展開計劃',
  planCollapse: '收起計劃',
  pendingCount: (count) => `+${count} 個待處理`,
  awaitingConfirmation: '等待確認',
  wantsToRunCommand: '我需要執行以下命令：',
  wantsMoreInfo: '我需要更多資訊才能繼續：',
  wantsToExecute: (toolName) => `我需要執行 ${toolName}：`,
  wantsToApprovePlan: '我需要你確認這份實施計劃：',
  wantsToWriteFile: '我需要寫入以下檔案：',
  wantsToEditFile: '我需要修改以下檔案：',
  allowOnce: '允許',
  allowOnceDesc: '僅允許這一次',
  allowSession: '本工作階段總是允許',
  allowSessionDesc: '同類命令本工作階段內不再確認',
  allowAlwaysPrefix: (prefix) => `總是允許「${prefix}」開頭`,
  allowAlwaysPrefixDesc: '寫入 .nexus/rules 持久規則，此後同類命令自動放行',
  fullAccess: '完全存取',
  fullAccessDesc: '授予本工作階段完全存取權限，之後不再確認',
  denyOnce: '拒絕',
  denyOnceDesc: '這次先拒絕',
  tellModel: '告訴模型接下來應該怎麼做…',
  approvePlan: '批准',
  approvePlanDesc: '退出計劃模式並開始實施',
  keyHint: '使用 Tab / 上下鍵選擇，Enter 確認',
  confirm: '確認',
  ignore: '忽略',
  skip: '跳過',
  next: '下一步',
  submit: '提交',
  needsInput: '需要您的輸入',
  customAnswerPlaceholder: '輸入你的回答…',
  answerAllFirst: '請先回答所有問題',
  pageOf: (current, total) => `第 ${current} 項，共 ${total} 項`,
  securityFooter: '未經授權，我不會執行任何命令或繞過安全檢查。',
  editParameters: '編輯參數',
  editingParameters: '正在編輯參數…',
  editParametersHint: '編輯參數（批准後將取代模型原始參數）',
  rejectFeedbackPlaceholder: '選填反饋：接下來應該怎麼做？',
  invalidJson: (message) => `無效的 JSON: ${message}`,
  paramsMustBeObject: '參數必須是 JSON 物件（例如 {"filePath": "a.ts"}）'
}

const enStrings: ApprovalCardStrings = {
  permissionRequired: 'Permission required',
  answerRequired: 'Answer required',
  implementationPlan: 'Implementation plan',
  planExpand: 'Expand plan',
  planCollapse: 'Collapse plan',
  pendingCount: (count) => `+${count} pending`,
  awaitingConfirmation: 'Awaiting confirmation',
  wantsToRunCommand: 'I need to run this command:',
  wantsMoreInfo: 'I need more information to continue:',
  wantsToExecute: (toolName) => `I need to run ${toolName}:`,
  wantsToApprovePlan: 'I need your approval of this plan:',
  wantsToWriteFile: 'I need to write this file:',
  wantsToEditFile: 'I need to edit this file:',
  allowOnce: 'Allow',
  allowOnceDesc: 'Just this once',
  allowSession: 'Always allow this session',
  allowSessionDesc: 'Similar commands run without further prompts this session',
  allowAlwaysPrefix: (prefix) => `Always allow "${prefix} …"`,
  allowAlwaysPrefixDesc: 'Persist a rule in .nexus/rules; similar commands auto-approve',
  fullAccess: 'Full access',
  fullAccessDesc: 'Grant full access for this session; no further prompts',
  denyOnce: 'Deny',
  denyOnceDesc: 'Decline this request',
  tellModel: 'Tell the model what to do instead…',
  approvePlan: 'Approve',
  approvePlanDesc: 'Exit plan mode and start implementing',
  keyHint: 'Use Tab / arrow keys to choose, then Enter or Space to select',
  confirm: 'Confirm',
  ignore: 'Ignore',
  skip: 'Skip',
  next: 'Next',
  submit: 'Submit',
  needsInput: 'Input needed',
  customAnswerPlaceholder: 'Type your answer…',
  answerAllFirst: 'Answer all questions first',
  pageOf: (current, total) => `${current} / ${total}`,
  securityFooter: 'Without your approval I will not run commands or bypass safety checks.',
  editParameters: 'Edit parameters',
  editingParameters: 'Editing parameters…',
  editParametersHint: 'Edit parameters (replaces the model input upon approval)',
  rejectFeedbackPlaceholder: 'Optional: what should I do instead?',
  invalidJson: (message) => `Invalid JSON: ${message}`,
  paramsMustBeObject: 'Parameters must be a JSON object (e.g. {"filePath": "a.ts"})'
}

const jaStrings: ApprovalCardStrings = {
  permissionRequired: '権限が必要です',
  answerRequired: '回答が必要です',
  implementationPlan: '実施計画',
  pendingCount: (count) => `+${count} 件保留中`,
  awaitingConfirmation: '確認待ち',
  wantsToRunCommand: '次のコマンドを実行する必要があります:',
  wantsMoreInfo: '続行するには追加情報が必要です:',
  wantsToExecute: (toolName) => `${toolName} を実行する必要があります:`,
  wantsToApprovePlan: 'この実施計画の承認が必要です:',
  wantsToWriteFile: '次のファイルを書き込む必要があります:',
  wantsToEditFile: '次のファイルを編集する必要があります:',
  allowOnce: '許可',
  allowOnceDesc: '今回のみ許可',
  allowSession: 'このセッションでは常に許可',
  allowSessionDesc: '同種のコマンドはこのセッション中再確認なし',
  allowAlwaysPrefix: (prefix) => `「${prefix}」で始まるコマンドを常に許可`,
  allowAlwaysPrefixDesc: '.nexus/rules に永続ルールを書き込み、以後自動許可',
  fullAccess: '完全アクセス',
  fullAccessDesc: 'このセッションに完全アクセスを付与し、以後確認しない',
  denyOnce: '拒否',
  denyOnceDesc: '今回は拒否',
  tellModel: 'モデルに別の対応を指示する…',
  approvePlan: '承認',
  approvePlanDesc: '計画モードを終了して実装を開始',
  keyHint: 'Tab / ↑↓ で選択、Enter で確定',
  confirm: '確定',
  ignore: '無視',
  skip: 'スキップ',
  next: '次へ',
  submit: '送信',
  needsInput: '入力が必要です',
  customAnswerPlaceholder: '回答を入力…',
  answerAllFirst: 'すべての質問に回答してください',
  pageOf: (current, total) => `${current} / ${total}`,
  securityFooter: '承認なしに、私はコマンドを実行したり安全確認を迂回したりしません。',
  editParameters: 'パラメータを編集',
  editingParameters: 'パラメータ編集中…',
  editParametersHint: 'パラメータの編集（承認時にモデルの元の入力を置換します）',
  rejectFeedbackPlaceholder: '任意: 代わりに何をすべきですか？',
  invalidJson: (message) => `無効なJSON: ${message}`,
  paramsMustBeObject: 'パラメータはJSONオブジェクトである必要があります（例: {"filePath": "a.ts"}）'
}

const koStrings: ApprovalCardStrings = {
  permissionRequired: '권한 필요',
  answerRequired: '답변 필요',
  implementationPlan: '실행 계획',
  pendingCount: (count) => `+${count}개 대기 중`,
  awaitingConfirmation: '확인 대기 중',
  wantsToRunCommand: '다음 명령을 실행해야 합니다:',
  wantsMoreInfo: '계속하려면 추가 정보가 필요합니다:',
  wantsToExecute: (toolName) => `${toolName} 실행이 필요합니다:`,
  wantsToApprovePlan: '이 실행 계획에 대한 승인이 필요합니다:',
  wantsToWriteFile: '다음 파일을 작성해야 합니다:',
  wantsToEditFile: '다음 파일을 수정해야 합니다:',
  allowOnce: '허용',
  allowOnceDesc: '이번 한 번만 허용',
  allowSession: '이 세션에서 항상 허용',
  allowSessionDesc: '같은 종류 명령은 이 세션에서 다시 확인하지 않음',
  allowAlwaysPrefix: (prefix) => `"${prefix}"로 시작하는 명령 항상 허용`,
  allowAlwaysPrefixDesc: '.nexus/rules에 영구 규칙을 저장하여 이후 자동 승인',
  fullAccess: '전체 접근',
  fullAccessDesc: '이 세션에 전체 접근 권한을 부여하고 더 이상 확인하지 않음',
  denyOnce: '거부',
  denyOnceDesc: '이번에는 거부',
  tellModel: '모델에게 다르게 하도록 알려주기…',
  approvePlan: '승인',
  approvePlanDesc: '계획 모드를 종료하고 구현 시작',
  keyHint: 'Tab / ↑↓ 로 선택, Enter 로 확인',
  confirm: '확인',
  ignore: '무시',
  skip: '건너뛰기',
  next: '다음',
  submit: '제출',
  needsInput: '입력이 필요합니다',
  customAnswerPlaceholder: '답변을 입력하세요…',
  answerAllFirst: '모든 질문에 먼저 답변해 주세요',
  pageOf: (current, total) => `${current} / ${total}`,
  securityFooter: '승인 없이는 명령을 실행하거나 안전 검사를 우회하지 않습니다.',
  editParameters: '매개변수 편집',
  editingParameters: '매개변수 편집 중…',
  editParametersHint: '매개변수 편집 (승인 시 모델 원본 입력을 대체함)',
  rejectFeedbackPlaceholder: '선택 사항: 대신 무엇을 해야 하나요?',
  invalidJson: (message) => `유효하지 않은 JSON: ${message}`,
  paramsMustBeObject: '매개변수는 JSON 객체여야 합니다(예: {"filePath": "a.ts"})'
}

const dictionaries: Record<ApprovalCardLang, ApprovalCardStrings> = {
  zh: zhStrings,
  'zh-TW': zhTWStrings,
  en: enStrings,
  ja: jaStrings,
  ko: koStrings,
  es: enStrings,
  fr: enStrings,
  de: enStrings
}

export function normalizeApprovalLang(raw?: string | null): ApprovalCardLang {
  if (!raw) return 'en'
  const v = raw.trim().toLowerCase()
  if (/^zh[-_](tw|hk|mo|hant)/.test(v)) return 'zh-TW'
  if (v.startsWith('zh')) return 'zh'
  if (v.startsWith('ja')) return 'ja'
  if (v.startsWith('ko')) return 'ko'
  if (v.startsWith('es')) return 'es'
  if (v.startsWith('fr')) return 'fr'
  if (v.startsWith('de')) return 'de'
  return 'en'
}

export function getApprovalCardStrings(lang?: string | null): ApprovalCardStrings {
  const normalized = normalizeApprovalLang(lang)
  return dictionaries[normalized] || enStrings
}

/**
 * 响应式检测当前环境语言
 */
export function useApprovalCardI18n(langOverride?: string | null): {
  lang: ApprovalCardLang
  t: ApprovalCardStrings
} {
  const resolveCurrentLang = (): ApprovalCardLang => {
    if (langOverride) return normalizeApprovalLang(langOverride)
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('nexus_language') || localStorage.getItem('language')
        if (stored) return normalizeApprovalLang(stored)
      } catch {
        // ignore
      }
      if (navigator.language) {
        return normalizeApprovalLang(navigator.language)
      }
      if (document.documentElement.lang && document.documentElement.lang !== 'en') {
        return normalizeApprovalLang(document.documentElement.lang)
      }
    }
    return 'en'
  }

  const [currentLang, setCurrentLang] = useState<ApprovalCardLang>(resolveCurrentLang)

  useEffect(() => {
    if (langOverride) {
      setCurrentLang(normalizeApprovalLang(langOverride))
      return
    }

    // 监听 Electron 语言切换事件
    const w = window as any
    const cleanup = w.desktop?.onLanguageChanged?.((next: string) => {
      setCurrentLang(normalizeApprovalLang(next))
    })

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'nexus_language' || e.key === 'language') {
        setCurrentLang(resolveCurrentLang())
      }
    }
    window.addEventListener('storage', onStorage)

    return () => {
      if (typeof cleanup === 'function') cleanup()
      window.removeEventListener('storage', onStorage)
    }
  }, [langOverride])

  return {
    lang: currentLang,
    t: dictionaries[currentLang] || enStrings
  }
}
