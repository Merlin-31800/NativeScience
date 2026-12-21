import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'bun:test'
import { executeActionPlan } from '../../src/main/browser/planExecutor'

class FakeMirror {
  inputs: any[] = []
  selects: Array<{ selector: string; value: string }> = []
  uploads: Array<{ selector: string; files: string[] }> = []
  passwordSelectors = new Set<string>()

  async resolveSelector(selector: string) {
    if (selector === '#missing') return null
    return { x: 10, y: 20, tag: 'INPUT', text: '' }
  }

  async assertSafeToType(selector: string) {
    if (this.passwordSelectors.has(selector)) throw new Error('refusing to fill credentials')
  }

  async dispatchInput(input: any) {
    this.inputs.push(input)
  }

  async selectOption(selector: string, value: string) {
    this.selects.push({ selector, value })
  }

  async setFileInputFiles(selector: string, files: string[]) {
    this.uploads.push({ selector, files })
  }
}

describe('executeActionPlan', () => {
  it('executes typed/select/click steps and the explicit submit', async () => {
    const mirror = new FakeMirror()
    const result = await executeActionPlan(
      mirror as any,
      {
        steps: [
          { action: 'type', target: { selector: '#email' }, value: 'user@example.com' },
          { action: 'select', target: { selector: '#country' }, value: 'CN' },
          { action: 'click', target: { selector: '#next' } },
        ],
        submit: { action: 'submit', target: { selector: '#submit' } },
      },
      { approved: true }
    )

    expect(result).toEqual({ executed: 3, submitExecuted: true, warnings: [] })
    expect(mirror.inputs.filter((input) => input.type === 'click')).toHaveLength(3)
    expect(mirror.inputs.some((input) => input.type === 'text' && input.text === 'user@example.com')).toBe(true)
    expect(mirror.selects).toEqual([{ selector: '#country', value: 'CN' }])
  })

  it('rejects execution without approval', async () => {
    const mirror = new FakeMirror()
    await expect(
      executeActionPlan(mirror as any, { steps: [], submit: null }, { approved: false })
    ).rejects.toThrow('requires approval')
  })

  it('rejects submit hidden inside ordinary steps', async () => {
    const mirror = new FakeMirror()
    await expect(
      executeActionPlan(
        mirror as any,
        { steps: [{ action: 'submit', target: { selector: '#submit' } }] },
        { approved: true }
      )
    ).rejects.toThrow('explicit plan.submit')
  })

  it('reports a missing target instead of clicking blindly', async () => {
    const mirror = new FakeMirror()
    await expect(
      executeActionPlan(
        mirror as any,
        { steps: [{ action: 'click', target: { selector: '#missing' } }] },
        { approved: true }
      )
    ).rejects.toThrow('target not found')
  })

  it('uploads a file through a file input step', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'nexus-upload-'))
    const file = path.join(dir, 'demo.txt')
    writeFileSync(file, 'hello')
    try {
      const mirror = new FakeMirror()
      const result = await executeActionPlan(
        mirror as any,
        { steps: [{ action: 'upload', target: { selector: '#file' }, value: file }], submit: null },
        { approved: true }
      )
      expect(result).toMatchObject({ executed: 1, submitExecuted: false })
      expect(mirror.uploads).toEqual([{ selector: '#file', files: [file] }])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('refuses to type into a credential field', async () => {
    const mirror = new FakeMirror()
    mirror.passwordSelectors.add('#password')
    await expect(
      executeActionPlan(
        mirror as any,
        { steps: [{ action: 'type', target: { selector: '#password' }, value: 'secret' }], submit: null },
        { approved: true }
      )
    ).rejects.toThrow('credentials')
    expect(mirror.inputs).toHaveLength(0)
  })

  it('rejects a role/name-only target instead of guessing a selector', async () => {
    const mirror = new FakeMirror()
    await expect(
      executeActionPlan(
        mirror as any,
        { steps: [{ action: 'click', target: { role: 'button', name: 'Submit' } }], submit: null },
        { approved: true }
      )
    ).rejects.toThrow('stable CSS selector')
  })

  it('stops a plan that exceeds its deadline before the submit step', async () => {
    const mirror = new FakeMirror()
    await expect(
      executeActionPlan(
        mirror as any,
        {
          steps: [{ action: 'click', target: { selector: '#x' } }],
          submit: { action: 'submit', target: { selector: '#submit' } },
        },
        { approved: true, deadline: Date.now() - 1 }
      )
    ).rejects.toThrow('deadline exceeded')
    expect(mirror.inputs).toHaveLength(0)
  })
})
