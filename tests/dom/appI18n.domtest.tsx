// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { render, fireEvent, screen, act } from '@testing-library/react'
import {
  APP_DICTIONARIES,
  SUPPORTED_LANGUAGES,
  normalizeAppLang,
  getStoredLang,
  setStoredLang,
  I18nProvider,
  useI18n,
  type AppLang
} from '../../src/renderer/src/i18n'

describe('App i18n 完整性与多语言测试', () => {
  beforeEach(() => {
    localStorage.clear()
    localStorage.setItem('nexus_language', 'zh')
    document.documentElement.lang = 'zh-CN'
  })

  afterEach(() => {
    localStorage.clear()
  })

  it('全量支持 8 种语言且字典键集合 100% 严格对齐', () => {
    const expectedLanguages: AppLang[] = ['zh', 'en', 'zh-TW', 'ja', 'ko', 'es', 'fr', 'de']
    expect(SUPPORTED_LANGUAGES.map((l) => l.id)).toEqual(expectedLanguages)

    const zhKeys = Object.keys(APP_DICTIONARIES.zh).sort()
    expect(zhKeys.length).toBeGreaterThan(50)

    for (const lang of expectedLanguages) {
      const dict = APP_DICTIONARIES[lang]
      expect(dict, `语言 ${lang} 字典应存在`).toBeDefined()
      const keys = Object.keys(dict).sort()
      expect(keys, `语言 ${lang} 键集合应与 zh 严格一致`).toEqual(zhKeys)

      // 验证没有 undefined 或 null
      for (const k of keys) {
        expect((dict as any)[k], `语言 ${lang} 键 ${k} 不应为空`).toBeDefined()
      }

      // 验证动态函数工作正常
      expect(dict.versionDisplay(1, 3)).toBeTruthy()
      expect(dict.editedHoursAgo(2)).toBeTruthy()
      expect(dict.editedDaysAgo(5)).toBeTruthy()
      expect(dict.deepThoughtCompletedWithTime(12)).toBeTruthy()
      expect(dict.thinkingWithSeconds(4)).toBeTruthy()
    }
  })

  it('normalizeAppLang 兼容各种 BCP-47 及变体格式', () => {
    expect(normalizeAppLang('zh')).toBe('zh')
    expect(normalizeAppLang('zh-CN')).toBe('zh')
    expect(normalizeAppLang('zh-Hans')).toBe('zh')
    expect(normalizeAppLang('zh-TW')).toBe('zh-TW')
    expect(normalizeAppLang('zh-HK')).toBe('zh-TW')
    expect(normalizeAppLang('traditional')).toBe('zh-TW')
    expect(normalizeAppLang('en')).toBe('en')
    expect(normalizeAppLang('en-US')).toBe('en')
    expect(normalizeAppLang('en-GB')).toBe('en')
    expect(normalizeAppLang('ja')).toBe('ja')
    expect(normalizeAppLang('ja-JP')).toBe('ja')
    expect(normalizeAppLang('ko')).toBe('ko')
    expect(normalizeAppLang('ko-KR')).toBe('ko')
    expect(normalizeAppLang('es')).toBe('es')
    expect(normalizeAppLang('es-ES')).toBe('es')
    expect(normalizeAppLang('fr')).toBe('fr')
    expect(normalizeAppLang('fr-FR')).toBe('fr')
    expect(normalizeAppLang('de')).toBe('de')
    expect(normalizeAppLang('de-DE')).toBe('de')
    expect(normalizeAppLang('unknown-lang')).toBe('zh')
    expect(normalizeAppLang('')).toBe('zh')
    expect(normalizeAppLang(null)).toBe('zh')
  })

  it('I18nProvider 响应式切换语言并同步 DOM 与 localStorage', () => {
    const TestConsumer: React.FC = () => {
      const { t, lang, setLang } = useI18n()
      return (
        <div>
          <span data-testid="current-lang">{lang}</span>
          <span data-testid="slogan">{t.slogan}</span>
          <span data-testid="new-chat">{t.newChat}</span>
          <span data-testid="artifacts-title">{t.artifactsTitle}</span>
          <span data-testid="settings">{t.settings}</span>
          <span data-testid="deep-thought">{t.deepThoughtCompleted}</span>
          <button data-testid="btn-en" onClick={() => setLang('en')}>
            Switch to EN
          </button>
          <button data-testid="btn-ja" onClick={() => setLang('ja')}>
            Switch to JA
          </button>
          <button data-testid="btn-zh-tw" onClick={() => setLang('zh-TW')}>
            Switch to ZH-TW
          </button>
        </div>
      )
    }

    render(
      <I18nProvider>
        <TestConsumer />
      </I18nProvider>
    )

    // 默认初始为 zh
    expect(screen.getByTestId('current-lang').textContent).toBe('zh')
    expect(screen.getByTestId('new-chat').textContent).toBe('新建')
    expect(screen.getByTestId('settings').textContent).toBe('设置')
    expect(screen.getByTestId('deep-thought').textContent).toBe('已深度思考')

    // 切换至 English
    act(() => {
      fireEvent.click(screen.getByTestId('btn-en'))
    })
    expect(screen.getByTestId('current-lang').textContent).toBe('en')
    expect(screen.getByTestId('new-chat').textContent).toBe('New')
    expect(screen.getByTestId('settings').textContent).toBe('Settings')
    expect(screen.getByTestId('deep-thought').textContent).toBe('Thought deeply')
    expect(localStorage.getItem('nexus_language')).toBe('en')
    expect(document.documentElement.lang).toBe('en-US')

    // 切换至 日本語
    act(() => {
      fireEvent.click(screen.getByTestId('btn-ja'))
    })
    expect(screen.getByTestId('current-lang').textContent).toBe('ja')
    expect(screen.getByTestId('new-chat').textContent).toBe('新規作成')
    expect(screen.getByTestId('settings').textContent).toBe('設定')
    expect(screen.getByTestId('deep-thought').textContent).toBe('深く思考しました')
    expect(localStorage.getItem('nexus_language')).toBe('ja')
    expect(document.documentElement.lang).toBe('ja-JP')

    // 切换至 繁體中文
    act(() => {
      fireEvent.click(screen.getByTestId('btn-zh-tw'))
    })
    expect(screen.getByTestId('current-lang').textContent).toBe('zh-TW')
    expect(screen.getByTestId('new-chat').textContent).toBe('新建')
    expect(screen.getByTestId('settings').textContent).toBe('設定')
    expect(localStorage.getItem('nexus_language')).toBe('zh-TW')
    expect(document.documentElement.lang).toBe('zh-TW')
  })

  it('监听 nexus-language-changed 事件实现跨组件/跨模块即时联动', () => {
    const TestConsumer: React.FC = () => {
      const { lang, t } = useI18n()
      return (
        <div>
          <span data-testid="lang-val">{lang}</span>
          <span data-testid="save-btn">{t.save}</span>
        </div>
      )
    }

    render(
      <I18nProvider>
        <TestConsumer />
      </I18nProvider>
    )

    expect(screen.getByTestId('lang-val').textContent).toBe('zh')
    expect(screen.getByTestId('save-btn').textContent).toBe('保存')

    // 外部调用 setStoredLang 发射事件
    act(() => {
      setStoredLang('de')
    })

    expect(screen.getByTestId('lang-val').textContent).toBe('de')
    expect(screen.getByTestId('save-btn').textContent).toBe('Speichern')
    expect(document.documentElement.lang).toBe('de-DE')
  })
})
