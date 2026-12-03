/**
 * 插件持久状态（明文，0600）：控制台令牌、账户索引、领取任务、运行日志、设置。
 *
 * 密码/API Key/2FA 密钥**不在这里**，它们由 `secrets.js` 放进 DSH credentials 记录。
 * 这样即使 state.json 被同步、备份或误传，也不会泄露凭据。
 * @module dsh-account-hub/state
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomToken } from './crypto.js'

const VERSION = 1
const MAX_LOGS = 400

export function newConsoleToken() {
  return randomToken(24)
}

export function defaultState() {
  return {
    version: VERSION,
    createdAt: Date.now(),
    console: { token: newConsoleToken(), rotatedAt: Date.now() },
    settings: {
      /** 是否允许模型工具读取明文密码；默认关闭，密码只在控制台里复制。 */
      allowAgentReveal: false,
      /** 领取任务总开关。 */
      claimEnabled: true,
      /** 本机桌面通知。 */
      notifications: true,
      /** 控制台无操作多少分钟后自动锁屏（0 = 不锁）。 */
      autoLockMinutes: 10
    },
    accounts: [],
    claims: [],
    logs: [],
    lastClaimSummary: null
  }
}

function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

function normalizeAccount(raw) {
  const account = asObject(raw)
  const status = asObject(account.status)
  return {
    id: typeof account.id === 'string' && account.id !== '' ? account.id : `acc_${Math.random().toString(16).slice(2, 10)}`,
    platform: typeof account.platform === 'string' ? account.platform : '未分类',
    label: typeof account.label === 'string' ? account.label : '',
    url: typeof account.url === 'string' ? account.url : '',
    username: typeof account.username === 'string' ? account.username : '',
    provider: typeof account.provider === 'string' && account.provider !== '' ? account.provider : null,
    tags: Array.isArray(account.tags)
      ? [...new Set(account.tags.filter((tag) => typeof tag === 'string' && tag.trim() !== ''))].slice(0, 20)
      : [],
    note: typeof account.note === 'string' ? account.note.slice(0, 2000) : '',
    source: typeof account.source === 'string' ? account.source : 'manual',
    /** 自定义探测端点（非机密）：{ url, method, headers }。 */
    target: typeof asObject(account.target).url === 'string' && asObject(account.target).url !== ''
      ? {
          url: asObject(account.target).url,
          method: typeof asObject(account.target).method === 'string' ? asObject(account.target).method.toUpperCase() : 'GET',
          headers: asObject(asObject(account.target).headers)
        }
      : null,
    status: {
      state: ['ok', 'warning', 'error', 'unknown'].includes(status.state) ? status.state : 'unknown',
      message: typeof status.message === 'string' ? status.message : '',
      checkedAt: Number.isFinite(status.checkedAt) ? status.checkedAt : null,
      balance: status.balance ?? null,
      quota: status.quota ?? null,
      models: Number.isFinite(status.models) ? status.models : null
    },
    createdAt: Number.isFinite(account.createdAt) ? account.createdAt : Date.now(),
    updatedAt: Number.isFinite(account.updatedAt) ? account.updatedAt : Date.now(),
    lastUsedAt: Number.isFinite(account.lastUsedAt) ? account.lastUsedAt : null
  }
}

function normalizeClaim(raw) {
  const claim = asObject(raw)
  const request = asObject(claim.request)
  const schedule = asObject(claim.schedule)
  return {
    id: typeof claim.id === 'string' && claim.id !== '' ? claim.id : `clm_${Math.random().toString(16).slice(2, 10)}`,
    accountId: typeof claim.accountId === 'string' ? claim.accountId : '',
    name: typeof claim.name === 'string' && claim.name !== '' ? claim.name : '领取任务',
    enabled: claim.enabled !== false,
    request: {
      method: typeof request.method === 'string' ? request.method.toUpperCase() : 'POST',
      url: typeof request.url === 'string' ? request.url : '',
      headers: asObject(request.headers),
      body: typeof request.body === 'string' ? request.body : ''
    },
    success: {
      statusField: typeof asObject(claim.success).statusField === 'string' ? asObject(claim.success).statusField : '',
      okValues: Array.isArray(asObject(claim.success).okValues) ? asObject(claim.success).okValues.map(String) : [],
      textIncludes: typeof asObject(claim.success).textIncludes === 'string' ? asObject(claim.success).textIncludes : ''
    },
    extract: {
      tokenPath: typeof asObject(claim.extract).tokenPath === 'string' ? asObject(claim.extract).tokenPath : '',
      target: ['token', 'apiKey'].includes(asObject(claim.extract).target) ? asObject(claim.extract).target : 'token',
      prefix: typeof asObject(claim.extract).prefix === 'string' ? asObject(claim.extract).prefix : ''
    },
    schedule: {
      mode: ['daily', 'interval', 'manual'].includes(schedule.mode) ? schedule.mode : 'daily',
      time: typeof schedule.time === 'string' ? schedule.time : '09:00',
      hours: Number.isFinite(schedule.hours) ? Math.min(168, Math.max(1, schedule.hours)) : 24
    },
    lastRunAt: Number.isFinite(claim.lastRunAt) ? claim.lastRunAt : null,
    lastResult: asObject(claim.lastResult),
    nextRunAt: Number.isFinite(claim.nextRunAt) ? claim.nextRunAt : null,
    createdAt: Number.isFinite(claim.createdAt) ? claim.createdAt : Date.now()
  }
}

export function normalize(raw) {
  const base = defaultState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return base
  const state = {
    ...base,
    ...raw,
    console: { ...base.console, ...asObject(raw.console) },
    settings: { ...base.settings, ...asObject(raw.settings) },
    accounts: Array.isArray(raw.accounts) ? raw.accounts.map(normalizeAccount) : [],
    claims: Array.isArray(raw.claims) ? raw.claims.map(normalizeClaim) : [],
    logs: Array.isArray(raw.logs) ? raw.logs.slice(-MAX_LOGS) : [],
    lastClaimSummary: asObject(raw.lastClaimSummary).at === undefined ? null : raw.lastClaimSummary
  }
  if (typeof state.console.token !== 'string' || !/^[a-f0-9]{32,128}$/.test(state.console.token)) {
    state.console.token = newConsoleToken()
  }
  for (const key of ['allowAgentReveal', 'claimEnabled', 'notifications']) {
    if (typeof state.settings[key] !== 'boolean') state.settings[key] = base.settings[key]
  }
  if (!Number.isFinite(state.settings.autoLockMinutes) || state.settings.autoLockMinutes < 0) {
    state.settings.autoLockMinutes = base.settings.autoLockMinutes
  }
  if (typeof state.version !== 'number') state.version = VERSION
  return state
}

/** 轻量 JSON 状态存储：同步读写 + 原子替换，够小且不阻塞事件循环。 */
export class StateStore {
  constructor(file) {
    this.file = file
    this.state = defaultState()
    this.loaded = false
  }

  load() {
    try {
      if (existsSync(this.file)) {
        this.state = normalize(JSON.parse(readFileSync(this.file, 'utf8')))
      } else {
        this.state = defaultState()
      }
    } catch (error) {
      try {
        if (existsSync(this.file)) renameSync(this.file, `${this.file}.corrupt-${Date.now()}`)
      } catch {
        /* best effort */
      }
      console.warn('[dsh-account-hub] state file unreadable, starting fresh:', error instanceof Error ? error.message : error)
      this.state = defaultState()
    }
    this.loaded = true
    this.save()
    return this.state
  }

  get() {
    return this.state
  }

  save() {
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const tmp = `${this.file}.tmp-${process.pid}`
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
      renameSync(tmp, this.file)
      try {
        chmodSync(this.file, 0o600)
      } catch {
        /* Windows / exotic FS */
      }
    } catch (error) {
      console.warn('[dsh-account-hub] failed to persist state:', error instanceof Error ? error.message : error)
    }
  }

  update(mutate) {
    const result = mutate(this.state)
    this.save()
    return result
  }

  /** 追加一条日志（audit = 敏感操作留痕，run = 领取/探测结果）。 */
  addLog(entry) {
    this.state.logs.push({ at: Date.now(), ...entry })
    if (this.state.logs.length > MAX_LOGS) this.state.logs.splice(0, this.state.logs.length - MAX_LOGS)
    this.save()
  }

  rotateConsoleToken() {
    this.state.console.token = newConsoleToken()
    this.state.console.rotatedAt = Date.now()
    this.save()
    return this.state.console.token
  }
}

export const STATE_VERSION = VERSION
export const LOG_LIMIT = MAX_LOGS
