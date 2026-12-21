import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// Match scp-like, SSH and HTTPS spellings without storing userinfo, query
// parameters, or the raw remote. Never contact the server.
function normalizeRemote(raw: string): string | undefined {
  const scp = /^(?:[^@/\s]+@)?([\w.-]+):([^/].*)$/.exec(raw)
  try {
    const url = new URL(scp ? 'ssh://' + scp[1] + '/' + scp[2] : raw)
    if (!['ssh:', 'https:', 'http:', 'git:'].includes(url.protocol) || !url.hostname) return
    const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
    if (path) return url.host + path
  } catch {
    // Unsupported or malformed local remote. Fall back to the project root.
  }
}

const git = promisify(execFile)

export async function deriveProjectKey(root: string): Promise<string> {
  try {
    const { stdout } = await git('git', [
      '--no-optional-locks', '-C', root, 'config', '--local', '--no-includes', '--get', 'remote.origin.url'
    ], {
      encoding: 'utf8', timeout: 2000, windowsHide: true, maxBuffer: 8192,
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^git_/i.test(key)))
    })
    return normalizeRemote(stdout.trim()) ?? root
  } catch {
    return root
  }
}
