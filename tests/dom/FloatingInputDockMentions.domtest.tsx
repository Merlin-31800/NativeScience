// @vitest-environment happy-dom
import React from 'react'
import { describe, it, expect, afterEach } from 'vitest'
import { render, fireEvent, cleanup } from '@testing-library/react'
import { FloatingInputDock } from '../../src/renderer/src/components/FloatingInputDock'
import { I18nProvider } from '../../src/renderer/src/i18n'

describe('FloatingInputDock · mention insertion spacing (migrated from deleted legacy panel test)', () => {
  afterEach(() => {
    cleanup()
  })

  function renderDock(initial: string) {
    function Harness() {
      const [value, setValue] = React.useState(initial)
      return (
        <FloatingInputDock
          promptInput={value}
          onChange={(e) => setValue((e.target as HTMLTextAreaElement).value)}
          onKeyDown={() => {}}
          onSend={() => {}}
          onScrollToBottom={() => {}}
          currentModelId="m1"
          status="idle"
          mentionCandidates={[{ type: 'session', id: 'cat-beta', name: 'CatBeta' }]}
        />
      )
    }
    return render(
      <I18nProvider>
        <Harness />
      </I18nProvider>
    )
  }

  it.each([
    { name: 'glued word prefix', initial: 'respond@', expected: 'respond @CatBeta ' },
    { name: 'existing space preserved', initial: 'respond @', expected: 'respond @CatBeta ' },
    { name: 'newline prefix preserved', initial: 'respond\n@', expected: 'respond\n@CatBeta ' },
    { name: 'line start unchanged', initial: '@', expected: '@CatBeta ' },
  ])('inserts a single clean mention token: $name', ({ initial, expected }) => {
    const view = renderDock(initial)
    const textarea = view.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.click(view.getByTestId('mention-session'))
    expect(textarea.value).toBe(expected)
  })
})