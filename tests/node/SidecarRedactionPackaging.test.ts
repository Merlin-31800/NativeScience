import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = fileURLToPath(new URL('../../', import.meta.url))
const readRepo = (rel: string): string => readFileSync(path.join(repoRoot, rel), 'utf8')

describe('F05 sidecar secret_redaction packaging contract', () => {
  it('package.json PyInstaller build:sidecar explicitly collects secret_redaction and keeps the entry', () => {
    const pkg = JSON.parse(readRepo('package.json')) as { scripts?: Record<string, string> }
    const cmd = pkg.scripts?.['build:sidecar'] ?? ''
    expect(cmd).toContain('--hidden-import nexus_browser_service.secret_redaction')
    expect(cmd).toContain('--paths src')
    expect(cmd).toContain('--onedir')
    expect(cmd.trim().endsWith('src/nexus_browser_service/__main__.py')).toBe(true)
  })

  it('canonical module exists and is statically reachable from the sidecar entry import chain', () => {
    const canonical = 'sidecar/src/nexus_browser_service/secret_redaction.py'
    expect(existsSync(path.join(repoRoot, canonical))).toBe(true)
    const secretRedaction = readRepo(canonical)
    expect(secretRedaction).toMatch(/^def redact_secrets\(/m)

    const main = readRepo('sidecar/src/nexus_browser_service/__main__.py')
    expect(main).toContain('from nexus_browser_service.server import serve_stdio')

    const server = readRepo('sidecar/src/nexus_browser_service/server.py')
    expect(server).toContain('from .redaction import redact')

    const redaction = readRepo('sidecar/src/nexus_browser_service/redaction.py')
    expect(redaction).toContain('from .secret_redaction import redact_secrets')
  })

  it('cats_host.py delegates to canonical secret_redaction via both staged-source import paths', () => {
    const catsHost = readRepo('sidecar/cats_host.py')
    expect(catsHost).toContain('def _load_canonical_redact_secrets()')
    expect(catsHost).toContain('from src.nexus_browser_service.secret_redaction import redact_secrets')
    expect(catsHost).toContain('from nexus_browser_service.secret_redaction import redact_secrets')
    expect(catsHost).toContain('_canonical_redact_secrets = _load_canonical_redact_secrets()')
  })

  it('stage-sidecar-runtime.mjs copies sidecar/src with a filter that keeps secret_redaction.py', () => {
    const script = readRepo('scripts/stage-sidecar-runtime.mjs')
    expect(script).toContain(
      "fs.cpSync(path.join(root, 'src'), path.join(out, 'src'), { recursive: true, filter: skip })"
    )

    const skipBlock = /const skip = \(source\) =>([\s\S]*?)\n\n/.exec(script)
    expect(skipBlock).not.toBeNull()
    // Evaluate the actual filter expression from the staging script with a POSIX-like separator.
    const skip = new Function('path', `return (source) => ${skipBlock![1]}`)({ sep: '/' }) as (
      source: string
    ) => boolean
    const sourceFile = '/repo/sidecar/src/nexus_browser_service/secret_redaction.py'
    expect(skip(sourceFile)).toBe(true)
    expect(skip('/repo/sidecar/src/nexus_browser_service/__pycache__/secret_redaction.cpython-312.pyc')).toBe(
      false
    )
    expect(skip('/repo/sidecar/src/nexus_browser_service/secret_redaction.pyc')).toBe(false)
    expect(script).not.toMatch(/secret_redaction/)
  })
})