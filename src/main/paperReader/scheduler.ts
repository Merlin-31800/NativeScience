import { fork, type ChildProcess } from 'node:child_process'
import type { PaperError } from '../../shared/paperReader'
import { check, fail, Fault, layout } from './common'
import type { Work, Opened } from './worker'

interface Job {
  controller: AbortController
  users: number
  result: Promise<unknown>
}
export class Queue {
  private jobs = new Map<string, Job>()
  private running = new Set<string>()
  private waiting: { lane: string; go: () => void }[] = []
  started = 0
  get stats() {
    return {
      waiting: this.waiting.length,
      active: this.running.size,
      started: this.started,
    }
  }
  private pump() {
    while (this.running.size < 2) {
      const i = this.waiting.findIndex((w) => !this.running.has(w.lane))
      if (i < 0) return
      const [w] = this.waiting.splice(i, 1)
      this.running.add(w.lane)
      w.go()
    }
  }
  async run<T>(
    lane: string,
    key: string,
    signal: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    check(signal)
    const name = lane + ':' + key
    let job = this.jobs.get(name)
    if (!job || job.controller.signal.aborted) {
      if (this.waiting.length >= 64) fail('BUSY')
      const controller = new AbortController()
      const result = new Promise<T>((resolve, reject) => {
        const drop = () => {
          const i = this.waiting.indexOf(slot)
          if (i >= 0) {
            this.waiting.splice(i, 1)
            reject(controller.signal.reason)
          }
        }
        const slot = {
          lane,
          go: () => {
            controller.signal.removeEventListener('abort', drop)
            this.started++
            work(controller.signal)
              .then(resolve, reject)
              .finally(() => {
                this.running.delete(lane)
                this.pump()
              })
          },
        }
        controller.signal.addEventListener('abort', drop, { once: true })
        this.waiting.push(slot)
        this.pump()
      })
      job = { controller, users: 0, result }
      this.jobs.set(name, job)
      const clear = () => {
        if (this.jobs.get(name) === job) this.jobs.delete(name)
      }
      result.then(clear, clear)
    }
    const current = job
    current.users++
    return new Promise<T>((resolve, reject) => {
      const cancel = () => {
        if (--current.users === 0) current.controller.abort(signal.reason)
        reject(signal.reason)
      }
      signal.addEventListener('abort', cancel, { once: true })
      current.result
        .then((value) => resolve(value as T), reject)
        .finally(() => signal.removeEventListener('abort', cancel))
    })
  }
}
export class Parser {
  private child?: ChildProcess
  private digest?: string
  constructor(
    private worker: string,
    private input: Extract<Work, { kind: 'open' }>,
  ) {}
  private async send<T>(message: Work, signal: AbortSignal): Promise<T> {
    check(signal)
    if (!this.child) {
      const child = fork(this.worker, [], {
        serialization: 'advanced',
        silent: true,
        execArgv: ['--max-old-space-size=256'],
        env: {
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          ELECTRON_RUN_AS_NODE: '1',
          NODE_NO_WARNINGS: '1',
        },
      })
      child.stdout?.resume()
      child.stderr?.resume()
      child.once('exit', () => {
        if (child === this.child) this.child = undefined
      })
      this.child = child
    }
    const child = this.child
    return new Promise<T>((resolve, reject) => {
      const clean = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
        child.off('message', receive)
        child.off('exit', died)
        child.off('error', died)
      }
      const stop = (reason: unknown) => {
        clean()
        this.stop()
        reject(reason)
      }
      const cancel = () => stop(signal.reason)
      const died = () => stop(new Fault('LIMIT'))
      const receive = (msg: { value: T; code?: PaperError }) => {
        clean()
        if (msg.code) {
          if (msg.code === 'LIMIT' || message.kind === 'open') this.stop()
          reject(new Fault(msg.code))
        } else resolve(msg.value)
      }
      const timer = setTimeout(() => stop(new Fault('TIMEOUT')), 20000)
      child.once('exit', died)
      child.once('error', died)
      child.once('message', receive)
      signal.addEventListener('abort', cancel, { once: true })
      child.send(message, (e) => {
        if (e && child === this.child) died()
      })
    })
  }
  async open(signal: AbortSignal) {
    const meta = await this.send<Opened>(this.input, signal)
    if (meta.layout !== layout) {
      this.stop()
      fail('UNSUPPORTED')
    }
    if (this.digest && this.digest !== meta.sha256) {
      this.stop()
      fail('CHANGED')
    }
    this.digest = meta.sha256
    return meta
  }
  async page(request: Extract<Work, { kind: 'page' }>, signal: AbortSignal) {
    if (!this.child) await this.open(signal)
    return this.send<import('./selection').ParsedPage>(request, signal)
  }
  private stop() {
    this.child?.kill()
    this.child = undefined
  }
  close() {
    this.stop()
    delete this.input.password
  }
}
