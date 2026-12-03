/**
 * 测试用替身：内存状态存储、假的 fetch、假的命令执行器。
 */

import { defaultState, normalize } from '../../lib/state.js'

export class MemoryStateStore {
  constructor(seed = {}) {
    this.state = normalize({ ...defaultState(), ...seed })
    this.loaded = true
  }

  get() {
    return this.state
  }

  save() {}

  update(mutate) {
    return mutate(this.state)
  }

  addLog(entry) {
    this.state.logs.push({ at: Date.now(), ...entry })
    if (this.state.logs.length > 400) this.state.logs.splice(0, this.state.logs.length - 400)
  }

  rotateConsoleToken() {
    this.state.console.token = 'f'.repeat(48)
    this.state.console.rotatedAt = Date.now()
    return this.state.console.token
  }
}

/** 生成一个假 fetch：按顺序返回预设响应。 */
export function fakeFetch(responses) {
  const list = Array.isArray(responses) ? responses.slice() : [responses]
  const calls = []
  const impl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', headers: options.headers ?? {}, body: options.body ?? null })
    const next = list.length > 1 ? list.shift() : list[0]
    if (next instanceof Error) throw next
    const status = next.status ?? 200
    const body = next.body
    const text = typeof next.text === 'string' ? next.text : body === undefined ? '' : JSON.stringify(body)
    return {
      ok: status >= 200 && status < 300,
      status,
      url: next.finalUrl ?? String(url),
      headers: new Headers(next.headers ?? {}),
      text: async () => text
    }
  }
  impl.calls = calls
  return impl
}

/**
 * 假的 execFile：按 `file + args` 的匹配表返回内容。
 * stubs 形如 [{ match: (file, args) => boolean, stdout, stderr, error }]
 */
export function fakeExecFile(stubs) {
  const calls = []
  const impl = (file, args, options, callback) => {
    const cb = typeof options === 'function' ? options : callback
    calls.push({ file, args: Array.isArray(args) ? args.slice() : [] })
    const stub = stubs.find((item) => item.match === undefined || item.match(file, args))
    if (stub === undefined || stub.error !== undefined) {
      const error = stub?.error ?? Object.assign(new Error(`unexpected command: ${file} ${(args ?? []).join(' ')}`), { code: 'ENOENT' })
      process.nextTick(() => cb(error, '', stub?.stderr ?? ''))
      return
    }
    process.nextTick(() => cb(null, stub.stdout ?? '', stub.stderr ?? ''))
  }
  impl.calls = calls
  return impl
}
