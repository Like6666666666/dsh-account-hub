/**
 * 免费额度 / Token 领取引擎。
 *
 * 一个「领取任务」= 一条用户自己配置的 HTTP 请求模板 + 成功判定 + （可选）token 抽取：
 *  - 模板里可以用 `{apiKey}` `{token}` `{username}` `{url}` 占位，
 *    运行时替换成该账户已保存的凭据（从不出现在日志里）；
 *    **密码与 TOTP 不提供占位符**，避免领取请求把可登录凭据带出本机；
 *  - 判定支持「HTTP 2xx」/「某个 JSON 字段等于某值」/「响应文本包含某句」；
 *  - 抽取到的 token 直接写回该账户的 `token` 字段，密码仍然读不到。
 *
 * 边界：插件只按你配置的请求原样发送，不创建账号、不绕验证码、不伪造设备指纹、
 * 不并发刷量。任务间隔最少 1 小时，避免把别人的服务打挂或被判定为滥用。
 * @module dsh-account-hub/claims
 */

import { randomId } from './crypto.js'
import { NotFoundError, ValidationError } from './errors.js'
import { requestJson } from './net.js'
import { nextDailyRun, normalizeTimeZone, parseTimeOfDay } from './time.js'

const MIN_INTERVAL_HOURS = 1
const MAX_BODY = 4000
const TICK_MS = 30_000
/** 只替换 API Key / token 等调用凭据；密码与 TOTP 不在模板上下文中，杜绝外发。 */
const PLACEHOLDER = /\{(apiKey|token|username|url|accountId)\}/g

/** 读取 `a.b.0.c` 形式的路径；缺失返回 undefined。 */
export function readPath(value, path) {
  if (typeof path !== 'string' || path.trim() === '') return undefined
  let current = value
  for (const segment of path.trim().split('.')) {
    if (current === null || current === undefined) return undefined
    if (Array.isArray(current)) {
      const index = Number(segment)
      if (!Number.isInteger(index) || index < 0 || index >= current.length) return undefined
      current = current[index]
      continue
    }
    if (typeof current !== 'object') return undefined
    current = current[segment]
  }
  return current
}

export function renderTemplate(template, context) {
  if (typeof template !== 'string' || template === '') return template
  return template.replace(PLACEHOLDER, (match, name) => {
    const value = context[name]
    return typeof value === 'string' ? value : ''
  })
}

function clampHours(value) {
  const hours = Number(value)
  if (!Number.isFinite(hours)) return 24
  return Math.min(168, Math.max(MIN_INTERVAL_HOURS, Math.round(hours)))
}

/** 根据 schedule 计算下一次执行时间；manual 返回 null。 */
export function computeNextRun(schedule, timeZone, from = Date.now()) {
  if (schedule.mode === 'manual') return null
  if (schedule.mode === 'interval') return from + clampHours(schedule.hours) * 3_600_000
  const clock = parseTimeOfDay(schedule.time) ?? { hour: 9, minute: 0 }
  return nextDailyRun(clock, timeZone, from)
}

export function describeSchedule(schedule, timeZone) {
  if (schedule.mode === 'manual') return '仅手动'
  if (schedule.mode === 'interval') return `每 ${clampHours(schedule.hours)} 小时`
  return `每天 ${schedule.time || '09:00'}（${normalizeTimeZone(timeZone)}）`
}

export class ClaimEngine {
  /**
   * @param {object} options
   * @param {object} options.accounts - AccountService
   * @param {object} options.stateStore
   * @param {object} options.secrets - SecretStore
   * @param {object} [options.config] - {timeZone, notifications, claimEnabled}
   * @param {Function} [options.fetchImpl]
   * @param {Function} [options.notify]
   * @param {Function} [options.now]
   */
  constructor({ accounts, stateStore, secrets, config = {}, logger = null, fetchImpl = globalThis.fetch, notify = null, now = () => Date.now() }) {
    this.accounts = accounts
    this.stateStore = stateStore
    this.secrets = secrets
    this.config = config
    this.logger = logger
    this.fetchImpl = fetchImpl
    this.notify = notify
    this.now = now
    this.timeZone = normalizeTimeZone(config.timeZone)
    this.timer = null
    this.running = new Set()
    this.ticking = false
  }

  get claims() {
    return this.stateStore.get().claims
  }

  get enabled() {
    return this.config.claimEnabled !== false && this.stateStore.get().settings.claimEnabled !== false
  }

  list() {
    return this.claims.map((claim) => {
      const account = this.accounts.accounts.find((item) => item.id === claim.accountId) ?? null
      return {
        ...claim,
        accountLabel: account === null ? '(账户已删除)' : (account.label || account.platform),
        accountPlatform: account?.platform ?? '',
        scheduleText: describeSchedule(claim.schedule, this.timeZone),
        nextRunText: claim.nextRunAt === null ? '' : new Date(claim.nextRunAt).toISOString()
      }
    })
  }

  find(id) {
    const claim = this.claims.find((item) => item.id === id)
    if (claim === undefined) throw new NotFoundError(`找不到领取任务：${id}`)
    return claim
  }

  /** 新建或更新领取任务。
   * actor=agent 时强制落库为“暂停”，必须由用户在控制台确认后才能启用，
   * 防止模型（或提示注入）保存一条定时外发任务后自动反复执行。 */
  save(input = {}, { actor = 'user' } = {}) {
    const now = this.now()
    const hasId = typeof input.id === 'string' && input.id.trim() !== ''
    const existing = hasId ? this.find(input.id.trim()) : null
    const accountRef = input.accountId ?? input.account ?? existing?.accountId ?? ''
    const account = this.accounts.resolve(accountRef)

    const request = input.request ?? {}
    const url = String(request.url ?? existing?.request?.url ?? '').trim()
    if (url === '') throw new ValidationError('request.url 不能为空')
    if (!/^https?:\/\//i.test(url)) throw new ValidationError('request.url 必须是 http(s) 地址')
    const method = String(request.method ?? existing?.request?.method ?? 'POST').toUpperCase()
    if (!['GET', 'POST', 'PUT'].includes(method)) throw new ValidationError('request.method 只支持 GET/POST/PUT')
    const headers = {}
    const rawHeaders = request.headers ?? existing?.request?.headers ?? {}
    if (rawHeaders !== null && typeof rawHeaders === 'object' && !Array.isArray(rawHeaders)) {
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (typeof value !== 'string') throw new ValidationError(`请求头 ${key} 必须是字符串`)
        if (!/^[A-Za-z0-9-]+$/.test(key)) throw new ValidationError(`请求头名称不合法：${key}`)
        headers[key] = value.slice(0, 2000)
      }
    }
    const body = String(request.body ?? existing?.request?.body ?? '').slice(0, MAX_BODY)

    const templateText = `${url}\n${JSON.stringify(headers)}\n${body}`
    if (/\{(password|totp)\}/.test(templateText)) {
      throw new ValidationError('模板不再支持 {password} / {totp}：领取请求只能携带 API Key 或 token，密码与 2FA 不得外发')
    }

    const scheduleInput = input.schedule ?? {}
    const mode = ['daily', 'interval', 'manual'].includes(scheduleInput.mode)
      ? scheduleInput.mode
      : (existing?.schedule?.mode ?? 'daily')
    const time = typeof scheduleInput.time === 'string' && parseTimeOfDay(scheduleInput.time) !== null
      ? scheduleInput.time
      : (existing?.schedule?.time ?? '09:00')
    const hours = clampHours(scheduleInput.hours ?? existing?.schedule?.hours ?? 24)

    const successInput = input.success ?? {}
    const success = {
      statusField: String(successInput.statusField ?? existing?.success?.statusField ?? '').slice(0, 120),
      okValues: Array.isArray(successInput.okValues)
        ? successInput.okValues.map((value) => String(value)).slice(0, 10)
        : (existing?.success?.okValues ?? []),
      textIncludes: String(successInput.textIncludes ?? existing?.success?.textIncludes ?? '').slice(0, 200)
    }

    const extractInput = input.extract ?? {}
    const extract = {
      tokenPath: String(extractInput.tokenPath ?? existing?.extract?.tokenPath ?? '').slice(0, 200),
      target: ['token', 'apiKey'].includes(extractInput.target) ? extractInput.target : (existing?.extract?.target ?? 'token'),
      prefix: String(extractInput.prefix ?? existing?.extract?.prefix ?? '').slice(0, 40)
    }

    const claim = {
      id: existing?.id ?? randomId('clm'),
      accountId: account.id,
      name: String(input.name ?? existing?.name ?? `${account.label || account.platform} 领取`).trim().slice(0, 80) || '领取任务',
      enabled: actor === 'agent' ? false : (input.enabled === undefined ? (existing?.enabled ?? true) : input.enabled !== false),
      request: { method, url, headers, body },
      success,
      extract,
      schedule: { mode, time, hours },
      lastRunAt: existing?.lastRunAt ?? null,
      lastResult: existing?.lastResult ?? {},
      nextRunAt: null,
      createdAt: existing?.createdAt ?? now
    }
    claim.nextRunAt = claim.enabled ? computeNextRun(claim.schedule, this.timeZone, now) : null

    if (existing === null) {
      this.stateStore.update((state) => {
        state.claims.push(claim)
      })
    } else {
      this.stateStore.update((state) => {
        const target = state.claims.find((item) => item.id === claim.id)
        Object.assign(target, claim)
      })
    }
    return this.list().find((item) => item.id === claim.id)
  }

  remove(id) {
    const claim = this.find(id)
    this.stateStore.update((state) => {
      state.claims = state.claims.filter((item) => item.id !== claim.id)
    })
    return { id: claim.id, name: claim.name }
  }

  setEnabled(id, enabled) {
    const claim = this.find(id)
    const now = this.now()
    this.stateStore.update((state) => {
      const target = state.claims.find((item) => item.id === id)
      target.enabled = enabled !== false
      target.nextRunAt = target.enabled ? computeNextRun(target.schedule, this.timeZone, now) : null
    })
    return this.list().find((item) => item.id === claim.id)
  }

  /** 立即执行一次（手动或定时器触发）。 */
  async runNow(id, { actor = 'user' } = {}) {
    const claim = this.find(id)
    if (this.running.has(claim.id)) return { id: claim.id, skipped: true, message: '这个任务正在执行中' }
    this.running.add(claim.id)
    const now = this.now()
    try {
      const account = this.accounts.accounts.find((item) => item.id === claim.accountId)
      if (account === undefined) throw new NotFoundError('任务对应的账户已被删除')
      const secret = this.secrets.get(account.id) ?? {}
      const context = {
        apiKey: secret.apiKey ?? '',
        token: secret.token ?? '',
        username: account.username,
        url: account.url,
        accountId: account.id
      }
      const url = renderTemplate(claim.request.url, context)
      const headers = {}
      for (const [key, value] of Object.entries(claim.request.headers)) headers[key] = renderTemplate(value, context)
      if (headers.accept === undefined) headers.accept = 'application/json'
      const body = claim.request.body === '' ? null : renderTemplate(claim.request.body, context)

      const result = await requestJson({
        url,
        method: claim.request.method,
        headers,
        body,
        timeoutMs: 20000,
        fetchImpl: this.fetchImpl
      })

      const verdict = evaluateClaim(claim, result)
      let stored = null
      if (verdict.ok && claim.extract.tokenPath !== '') {
        const value = readPath(result.json, claim.extract.tokenPath)
        const text = typeof value === 'string' ? value : typeof value === 'number' ? String(value) : ''
        if (text !== '') {
          const withPrefix = claim.extract.prefix === '' ? text : `${claim.extract.prefix}${text}`
          await this.secrets.set(account.id, { [claim.extract.target]: withPrefix })
          stored = claim.extract.target
          this.accounts.audit({ action: 'claim_store', accountId: account.id, claimId: claim.id, target: claim.extract.target, actor })
        }
      }

      const lastResult = {
        at: now,
        ok: verdict.ok,
        message: verdict.message,
        httpStatus: result.status,
        latencyMs: result.latencyMs,
        stored
      }
      this.stateStore.update((state) => {
        const target = state.claims.find((item) => item.id === claim.id)
        if (target === undefined) return
        target.lastRunAt = now
        target.lastResult = lastResult
        target.nextRunAt = target.enabled ? computeNextRun(target.schedule, this.timeZone, this.now()) : null
      })
      this.stateStore.addLog({
        kind: 'run',
        action: 'claim',
        claimId: claim.id,
        name: claim.name,
        accountId: account.id,
        ok: verdict.ok,
        httpStatus: result.status,
        message: verdict.message,
        stored
      })
      this.stateStore.update((state) => {
        state.lastClaimSummary = { at: now, claimId: claim.id, name: claim.name, ok: verdict.ok, message: verdict.message }
      })
      if (!verdict.ok && this.notify !== null) {
        this.notify(`领取失败：${claim.name}`, verdict.message)
      }
      return { id: claim.id, name: claim.name, ...lastResult }
    } finally {
      this.running.delete(claim.id)
    }
  }

  /** 定时器入口：跑所有到点的任务。 */
  async tick() {
    if (this.ticking || !this.enabled) return { ran: 0 }
    this.ticking = true
    let ran = 0
    try {
      const now = this.now()
      const due = this.claims.filter((claim) =>
        claim.enabled &&
        claim.nextRunAt !== null &&
        claim.nextRunAt <= now &&
        !this.running.has(claim.id))
      for (const claim of due) {
        try {
          await this.runNow(claim.id, { actor: 'scheduler' })
          ran += 1
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          this.stateStore.addLog({ kind: 'run', action: 'claim', claimId: claim.id, name: claim.name, ok: false, message })
          if (this.notify !== null) this.notify(`领取失败：${claim.name}`, message)
          this.stateStore.update((state) => {
            const target = state.claims.find((item) => item.id === claim.id)
            if (target !== undefined) target.nextRunAt = computeNextRun(target.schedule, this.timeZone, this.now())
          })
        }
      }
    } finally {
      this.ticking = false
    }
    return { ran }
  }

  start() {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      void this.tick().catch((error) => {
        if (this.logger?.warn !== undefined) this.logger.warn('claim tick failed:', error)
      })
    }, TICK_MS)
    this.timer.unref?.()
  }

  stop() {
    if (this.timer !== null) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  summary() {
    const claims = this.list()
    return {
      total: claims.length,
      enabled: claims.filter((claim) => claim.enabled).length,
      nextRunAt: claims
        .filter((claim) => claim.enabled && claim.nextRunAt !== null)
        .reduce((min, claim) => (min === null || claim.nextRunAt < min ? claim.nextRunAt : min), null),
      lastClaimSummary: this.stateStore.get().lastClaimSummary
    }
  }
}

/** 判定一次领取是否成功；返回 {ok, message}。 */
export function evaluateClaim(claim, result) {
  if (result.status === 0) {
    return { ok: false, message: result.blocked === true ? result.error : `请求失败：${result.error}` }
  }
  if (!result.ok && claim.success.statusField === '' && claim.success.textIncludes === '') {
    return { ok: false, message: `HTTP ${result.status}${describeBodyHint(result)}` }
  }
  if (claim.success.statusField !== '') {
    const value = readPath(result.json, claim.success.statusField)
    if (value === undefined || value === null) {
      return { ok: false, message: `响应里没有字段 ${claim.success.statusField}（HTTP ${result.status}）${describeBodyHint(result)}` }
    }
    const text = String(value)
    if (claim.success.okValues.length > 0) {
      if (!claim.success.okValues.includes(text)) {
        return { ok: false, message: `${claim.success.statusField}=${text}，不在成功值里（${claim.success.okValues.join('/')}）${describeBodyHint(result)}` }
      }
    } else if (text === '' || text === '0' || text.toLowerCase() === 'false') {
      return { ok: false, message: `${claim.success.statusField}=${text} 看起来是失败${describeBodyHint(result)}` }
    }
  }
  if (claim.success.textIncludes !== '' && !String(result.text ?? '').includes(claim.success.textIncludes)) {
    return { ok: false, message: `响应里没有出现「${claim.success.textIncludes}」（HTTP ${result.status}）` }
  }
  return { ok: true, message: `成功（HTTP ${result.status}，${result.latencyMs} ms）` }
}

/** 外部返回的文本一律当不可信数据处理：去控制字符/标签、压成一行、限长后再展示。 */
function untrustedSnippet(value, max = 80) {
  const clean = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[`<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (clean === '') return ''
  return `（外部返回·不可信）${clean.slice(0, max)}`
}

function describeBodyHint(result) {
  const detail = result.json?.message ?? result.json?.msg ?? result.json?.error?.message ?? result.json?.error
  if (typeof detail === 'string') {
    const snippet = untrustedSnippet(detail)
    if (snippet !== '') return `：${snippet}`
  }
  const snippet = untrustedSnippet(result.text)
  return snippet === '' ? '' : `：${snippet}`
}
