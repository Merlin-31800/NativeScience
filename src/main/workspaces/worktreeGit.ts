import { execFile } from 'node:child_process'
import { realpath } from 'node:fs/promises'
import { relative, resolve } from 'node:path'
import { registerChildProcess } from '../agent/runtime/ProcessSupervisor'

const options = [
  '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
  '-c', 'core.untrackedCache=false', '-c', 'submodule.recurse=false',
  '-c', 'core.quotePath=false', '-c', 'gc.auto=0'
]

// Desktop-only commands. No repository, index, command, or credential override
// from the parent's Git environment may redirect a checkout or its deletion.
export function git(cwd: string, args: string[], allowMissing = false): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C'
  })
  return new Promise((resolve, reject) => {
    const child = execFile('git', [...options, ...args], {
      cwd, env, windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8'
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.replace(/\r?\n$/, ''))
      if (allowMissing && error.code === 1) return resolve('')
      reject(new Error(stderr.trim() || 'Git operation failed', { cause: error }))
    })
    registerChildProcess(child, { kind: 'task', taskId: 'workspace-worktree' })
  })
}

// Checkout and status can run configured external filters, even without hooks.
// Keep content as stored in Git. Never fetch LFS data on this path.
export async function filterOverrides(path: string) {
  const raw = await git(path, [
    'config', '--null', '--name-only', '--get-regexp', String.raw`^filter\..*\.(clean|smudge|process|required)$`
  ], true)
  const args: string[] = []
  for (const key of raw.split('\0').filter(Boolean)) {
    if (!/^filter\..+\.(clean|smudge|process|required)$/.test(key) || /[\x00-\x1f]/.test(key)) {
      throw new Error('Unsupported Git filter configuration')
    }
    args.push('-c', key + (key.endsWith('.required') ? '=false' : '='))
  }
  return args
}

export async function repository(path: string) {
  const fields = (await git(path, [
    'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--absolute-git-dir'
  ])).split(/\r?\n/)
  if (fields.length !== 3) throw new Error('Invalid Git checkout')
  const [root, common, admin] = await Promise.all(fields.map(file => realpath(file)))
  if (relative(root, path)) throw new Error('Select the root of a Git checkout')
  return { root, common, admin }
}

export async function worktrees(root: string) {
  const list = await git(root, ['worktree', 'list', '--porcelain', '-z'])
  return list.split('\0\0').filter(Boolean).map(record => {
    const [path, ...fields] = record.split('\0')
    if (!path.startsWith('worktree ')) throw new Error('Invalid Git worktree record')
    const branch = fields.find(field => field.startsWith('branch refs/heads/'))
    return {
      path: resolve(path.slice('worktree '.length)),
      branch: branch?.slice('branch refs/heads/'.length) ?? 'HEAD',
      locked: fields.some(field => /^locked( |$)/.test(field)),
      stale: fields.some(field => /^(bare|prunable)( |$)/.test(field))
    }
  })
}
