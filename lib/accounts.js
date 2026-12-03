/**
 * 账户领域服务：CRUD、遮罩、状态探测、明文读取策略、审计日志。
 *
 * 明文密码的出口只有两个：
 *  1. 控制台（已通过控制台令牌认证）的 `/api/accounts/reveal`；
 *  2. 模型工具 `account_reveal`，**只在插件配置 `allowAgentReveal: true` 时**可用。
 * 其余所有路径（列表、导出、日志、通知）都只拿得到遮罩值。
 * @module dsh-account-hub/accounts
 */

import { maskSecret, passwordStrength, randomId, secretFingerprint } from './crypto.js'
import { NotFoundError, RevealDeniedError, ValidationError } from './errors.js'
import { probeProvider, listProviders } from './providers.js'

const MAX_NOTE = 2000
const MAX_LABEL = 120
const MAX_PLATFORM = 60
const SECRET_INPUT_FIELDS = ['password', 'apiKey', 'token', 'totp', 'recovery']
const REVEALABLE = ['password', 'apiKey', 'token', 'totp', 'recovery']

/** 平台名/域名 → 已知 provider id，用于自动补全探测方式。 */
const PROVIDER_HINTS = [
  [/openai|chatgpt/i, 'openai'],
  [/anthropic|claude/i, 'anthropic'],
  [/gemini|google\s*ai|aistudio|generativelanguage/i, 'google'],
  [/deepseek/i, 'deepseek'],
  [/moonshot|kimi/i, 'moonshot'],
  [/zhipu|bigmodel|glm|智谱/i, 'zhipu'],
  [/dashscope|通义|qwen|aliyun/i, 'qwen'],
  [/siliconflow|硅基/i, 'siliconflow'],
  [/openrouter/i, 'openrouter'],
  [/groq/i, 'groq'],
  [/mistral/i, 'mistral'],
  [/\bxai\b|grok/i, 'xai'],
  [/ollama|localhost:11434/i, 'ollama']
]

export function inferProvider({ platform = '', url = '' } = {}) {
  const haystack = `${platform} ${url}`
  for (const [pattern, id] of PROVIDER_HINTS) {
    if (pattern.test(haystack)) return id
  }
  return null
}

/** 解析展示用的网址信息（控制台里按域名分组、显示 favicon 占位）。 */
export function parseUrlBits(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { host: '', scheme: '', path: '' }
  try {
    const url = new URL(text)
    return { host: url.hostname.replace(/^www\./, ''), scheme: url.protocol.replace(':', ''), path: url.pathname }
  } catch {
    return { host: '', scheme: '', path: '' }
  }
}

function normalizeUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    try {
      const url = new URL(text)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad protocol')
      return url.toString()
    } catch {
      throw new ValidationError(`网址不合法：${text}`)
    }
  }
  if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(text)) return `https://${text}`
  throw new ValidationError(`网址不合法（需要 http(s):// 或域名）：${text}`)
}

function asText(value, field, max) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw new ValidationError(`${field} 必须是字符串`)
  const text = value.trim()
  if (text.length > max) throw new ValidationError(`${field} 太长（最多 ${max} 个字符）`)
  return text
}

function asTags(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new ValidationError('tags 必须是字符串数组')
  const tags = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const tag = item.trim().slice(0, 24)
    if (tag !== '' && !tags.includes(tag)) tags.push(tag)
  }
  return tags.slice(0, 20)
}

export class AccountService {
  /**
   * @param {object} options
   * @param {object} options.stateStore
   * @param {object} options.secrets - SecretStore
   * @param {{allowAgentReveal?:boolean, maxAccounts?:number}} [options.config]
   * @param {object} [options.logger]
   * @param {Function} [options.now]
   */
  constructor({ stateStore, secrets, config = {}, logger = null, now = () => Date.now() }) {
    this.stateStore = stateStore
    this.secrets = secrets
    this.config = config
    this.logger = logger
    this.now = now
    this.providerIds = new Set(listProviders().map((item) => item.id))
  }

  /** 配置里打开、或用户在控制台里打开，任一为真即允许模型读明文。 */
  get allowAgentReveal() {
    if (this.config?.allowAgentReveal === true) return true
    return this.stateStore.get().settings.allowAgentReveal === true
  }

  get accounts() {
    return this.stateStore.get().accounts
  }

  findAccount(id) {
    const account = this.accounts.find((item) => item.id === id)
    if (account === undefined) throw new NotFoundError(`找不到账户：${id}`)
    return account
  }

  /** 按 id / 标签名 / 用户名 / 平台名解析出唯一账户，供工具层使用。 */
  resolve(ref) {
    const text = String(ref ?? '').trim()
    if (text === '') throw new ValidationError('请给出账户 id、标签名或用户名')
    const byId = this.accounts.find((item) => item.id === text)
    if (byId !== undefined) return byId
    const lower = text.toLowerCase()
    const candidates = this.accounts.filter((item) =>
      item.label.toLowerCase() === lower ||
      item.username.toLowerCase() === lower ||
      item.platform.toLowerCase() === lower)
    if (candidates.length === 1) return candidates[0]
    if (candidates.length > 1) {
      throw new ValidationError(`“${text}”匹配到 ${candidates.length} 个账户，请改用 id：${candidates.map((item) => item.id).join('、')}`)
    }
    throw new NotFoundError(`找不到账户：${text}`)
  }

  /** 列表（永远遮罩）。 */
  list({ q = '', platform = '', tag = '', state = '', limit = 200 } = {}) {
    const text = String(q ?? '').trim().toLowerCase()
    const platformFilter = String(platform ?? '').trim().toLowerCase()
    const tagFilter = String(tag ?? '').trim().toLowerCase()
    const stateFilter = String(state ?? '').trim()
    let items = this.accounts.filter((account) => {
      if (platformFilter !== '' && !account.platform.toLowerCase().includes(platformFilter)) return false
      if (tagFilter !== '' && !account.tags.some((item) => item.toLowerCase() === tagFilter)) return false
      if (text !== '') {
        const haystack = `${account.label} ${account.platform} ${account.username} ${account.url} ${account.note}`.toLowerCase()
        if (!haystack.includes(text)) return false
      }
      if (stateFilter !== '' && this.loginState(account) !== stateFilter) return false
      return true
    })
    items = items.slice().sort((a, b) => b.updatedAt - a.updatedAt)
    const total = items.length
    const max = Math.max(1, Math.min(1000, Number.isFinite(limit) ? limit : 200))
    return { accounts: items.slice(0, max).map((account) => this.masked(account)), total, truncated: total > max }
  }

  /**
   * 遮罩视图：含派生字段，绝不含任何明文。
   * `hasPassword`/`passwordMask` 让控制台能显示「已保存 · ab•••xy」而不用真读密码。
   */
  masked(account) {
    const secret = this.secrets.get(account.id) ?? {}
    const masked = {
      ...account,
      parsedUrl: parseUrlBits(account.url),
      hasPassword: typeof secret.password === 'string' && secret.password !== '',
      hasApiKey: typeof secret.apiKey === 'string' && secret.apiKey !== '',
      hasToken: typeof secret.token === 'string' && secret.token !== '',
      hasTotp: typeof secret.totp === 'string' && secret.totp !== '',
      hasRecovery: typeof secret.recovery === 'string' && secret.recovery !== '',
      passwordMask: secret.password ? maskSecret(secret.password) : '',
      apiKeyMask: secret.apiKey ? maskSecret(secret.apiKey) : '',
      tokenMask: secret.token ? maskSecret(secret.token) : '',
      passwordStrength: secret.password ? passwordStrength(secret.password) : null,
      passwordFingerprint: secret.password ? secretFingerprint(secret.password) : '',
      loginState: this.loginState(account)
    }
    return masked
  }

  /** 登录/可用状态的派生值：apiKey 走探测结果，仅存密码的账户标记为 saved。 */
  loginState(account) {
    const secret = this.secrets.get(account.id) ?? {}
    const hasKey = typeof secret.apiKey === 'string' && secret.apiKey !== ''
    const hasPassword = typeof secret.password === 'string' && secret.password !== ''
    const state = account.status?.state ?? 'unknown'
    if (hasKey || (account.provider !== null && account.provider !== 'website')) {
      return state === 'unknown' ? 'unknown' : state
    }
    if (hasPassword) return 'saved'
    return 'empty'
  }

  get(id, { requireSecret = false } = {}) {
    const account = this.findAccount(id)
    const masked = this.masked(account)
    if (requireSecret && !masked.hasPassword && !masked.hasApiKey) {
      throw new ValidationError('这个账户还没有保存密码或 API Key')
    }
    return masked
  }

  /**
   * 新建或更新账户。
   *
   * 敏感字段规则：**只处理输入里出现的键**；`null` 表示删除该字段，
   * 未出现的键保持原值（避免「只改备注却把密码冲掉」）。
   */
  async save(input = {}) {
    const now = this.now()
    const hasId = typeof input.id === 'string' && input.id.trim() !== ''
    const existing = hasId ? this.findAccount(input.id.trim()) : null
    const maxAccounts = Number.isFinite(this.config?.maxAccounts) ? this.config.maxAccounts : 500
    if (existing === null && this.accounts.length >= maxAccounts) {
      throw new ValidationError(`账户数量已达上限（${maxAccounts}），请先清理或调大 maxAccounts`)
    }

    const platformRaw = input.platform === undefined ? (existing?.platform ?? '') : input.platform
    const platform = asText(platformRaw, '平台名', MAX_PLATFORM) || '未分类'
    const label = input.label === undefined ? (existing?.label ?? '') : asText(input.label, '标签名', MAX_LABEL)
    const username = input.username === undefined ? (existing?.username ?? '') : asText(input.username, '用户名', 320)
    const url = input.url === undefined ? (existing?.url ?? '') : normalizeUrl(input.url)
    const note = input.note === undefined ? (existing?.note ?? '') : asText(input.note, '备注', MAX_NOTE)
    const tags = input.tags === undefined ? (existing?.tags ?? []) : asTags(input.tags)

    let provider
    if (input.provider === undefined) {
      provider = existing?.provider ?? inferProvider({ platform, url })
    } else if (input.provider === null || input.provider === '') {
      provider = null
    } else {
      if (typeof input.provider !== 'string') throw new ValidationError('provider 必须是字符串')
      const id = input.provider.trim()
      if (!this.providerIds.has(id)) {
        throw new ValidationError(`未知的平台类型：${id}。可用值：${[...this.providerIds].join('、')}`)
      }
      provider = id
    }

    let target = existing?.target ?? null
    if (input.target !== undefined) {
      if (input.target === null) {
        target = null
      } else {
        if (typeof input.target !== 'object' || Array.isArray(input.target)) throw new ValidationError('target 必须是对象')
        const targetUrl = asText(input.target.url ?? '', 'target.url', 2048)
        if (targetUrl === '') throw new ValidationError('target.url 不能为空')
        target = {
          url: normalizeUrl(targetUrl),
          method: typeof input.target.method === 'string' ? input.target.method.toUpperCase().slice(0, 8) : 'GET',
          headers: input.target.headers !== null && typeof input.target.headers === 'object' ? { ...input.target.headers } : {}
        }
      }
    }

    if (existing === null && (platform === '未分类' && label === '' && url === '')) {
      throw new ValidationError('至少要给一个平台名、标签名或网址')
    }

    if (existing === null) {
      const duplicate = this.accounts.find((item) =>
        item.platform.toLowerCase() === platform.toLowerCase() &&
        item.username !== '' && item.username.toLowerCase() === username.toLowerCase())
      if (duplicate !== undefined) {
        throw new ValidationError(`已存在相同平台与用户名的账户（id: ${duplicate.id}，标签: ${duplicate.label || '(无)'}）`)
      }
    }

    const patch = {
      platform,
      label,
      username,
      url,
      note,
      tags,
      provider,
      target,
      updatedAt: now
    }

    let account
    if (existing === null) {
      account = {
        id: randomId('acc'),
        ...patch,
        source: typeof input.source === 'string' && input.source !== '' ? input.source : 'manual',
        status: { state: 'unknown', message: '', checkedAt: null, balance: null, quota: null, models: null },
        createdAt: now,
        lastUsedAt: null
      }
      this.stateStore.update((state) => {
        state.accounts.push(account)
      })
    } else {
      account = this.stateStore.update((state) => {
        const target = state.accounts.find((item) => item.id === existing.id)
        Object.assign(target, patch)
        return target
      })
    }

    let secretChanged = false
    for (const field of SECRET_INPUT_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(input, field)) continue
      secretChanged = true
      const value = input[field]
      if (value !== null && value !== undefined && typeof value !== 'string') {
        throw new ValidationError(`${field} 必须是字符串或 null`)
      }
      await this.secrets.set(account.id, { [field]: value === null || value === undefined ? '' : value })
    }
    if (secretChanged) {
      this.stateStore.update((state) => {
        const item = state.accounts.find((entry) => entry.id === account.id)
        if (item !== undefined) item.updatedAt = now
      })
      this.audit({ action: 'save_secret', accountId: account.id, actor: 'user' })
    }

    return this.get(account.id)
  }

  async remove(id, { actor = 'user' } = {}) {
    const account = this.findAccount(id)
    this.stateStore.update((state) => {
      state.accounts = state.accounts.filter((item) => item.id !== account.id)
      state.claims = state.claims.filter((claim) => claim.accountId !== account.id)
    })
    await this.secrets.remove(account.id)
    this.audit({ action: 'delete', accountId: account.id, label: account.label, actor })
    return { id: account.id, label: account.label }
  }

  /**
   * 读取明文。`actor` 为 'agent' 时会检查 allowAgentReveal 策略。
   * 每次读取都会写一条 audit 日志（含来源 IP，便于事后追查）。
   */
  reveal(id, field = 'password', { actor = 'console', ip = '' } = {}) {
    if (!REVEALABLE.includes(field)) throw new ValidationError(`不能读取字段：${field}`)
    if (actor === 'agent' && !this.allowAgentReveal) {
      throw new RevealDeniedError('插件配置里关闭了 allowAgentReveal，模型不能读取明文密码。请让用户在控制台里查看/复制。')
    }
    const account = this.findAccount(id)
    const value = this.secrets.field(account.id, field)
    if (value === '') throw new NotFoundError(`账户「${account.label || account.platform}」没有保存 ${field}`)
    this.audit({ action: 'reveal', accountId: account.id, field, actor, ip })
    this.touch(account.id)
    return { id: account.id, field, value, label: account.label || account.platform }
  }

  touch(id) {
    const now = this.now()
    this.stateStore.update((state) => {
      const account = state.accounts.find((item) => item.id === id)
      if (account !== undefined) account.lastUsedAt = now
    })
  }

  /** 探测某个账户的在线状态（只读请求）；结果写回 state 供列表展示。 */
  async check(id, { fetchImpl, timeoutMs, now = this.now() } = {}) {
    const account = this.findAccount(id)
    const secret = this.secrets.get(account.id) ?? {}
    const providerId = account.provider ?? (account.url !== '' ? 'website' : 'generic')
    const result = await probeProvider(providerId, {
      apiKey: secret.apiKey ?? secret.token ?? '',
      target: account.target,
      websiteUrl: account.url,
      fetchImpl,
      timeoutMs,
      now
    })
    this.stateStore.update((state) => {
      const item = state.accounts.find((entry) => entry.id === account.id)
      if (item === undefined) return
      item.status = {
        state: result.state,
        message: result.message,
        checkedAt: now,
        balance: result.balance ?? null,
        quota: result.quota ?? null,
        models: result.models ?? null
      }
      item.updatedAt = now
    })
    this.stateStore.addLog({
      kind: 'run',
      action: 'probe',
      accountId: account.id,
      label: account.label,
      providerId,
      ok: result.ok,
      state: result.state,
      message: result.message
    })
    return result
  }

  /** 批量探测：默认只探测配了 API Key / 有 provider 的账户。 */
  async checkAll({ fetchImpl, timeoutMs, limit = 50, onlyWithKey = true, now = this.now() } = {}) {
    const targets = this.accounts
      .filter((account) => {
        if (!onlyWithKey) return true
        const secret = this.secrets.get(account.id) ?? {}
        return (typeof secret.apiKey === 'string' && secret.apiKey !== '') ||
          account.provider === 'ollama' ||
          account.provider === 'website'
      })
      .slice(0, Math.max(1, Math.min(200, limit)))
    const results = []
    for (const account of targets) {
      try {
        const result = await this.check(account.id, { fetchImpl, timeoutMs, now })
        results.push({ id: account.id, label: account.label, ...result })
      } catch (error) {
        results.push({ id: account.id, label: account.label, ok: false, state: 'error', message: error instanceof Error ? error.message : String(error) })
      }
    }
    return results
  }

  stats() {
    const byState = { ok: 0, warning: 0, error: 0, unknown: 0, saved: 0, empty: 0 }
    const platformMap = new Map()
    let withPassword = 0
    let withApiKey = 0
    let withTotp = 0
    for (const account of this.accounts) {
      const masked = this.masked(account)
      byState[masked.loginState] = (byState[masked.loginState] ?? 0) + 1
      if (masked.hasPassword) withPassword += 1
      if (masked.hasApiKey) withApiKey += 1
      if (masked.hasTotp) withTotp += 1
      platformMap.set(account.platform, (platformMap.get(account.platform) ?? 0) + 1)
    }
    const platforms = [...platformMap.entries()]
      .map(([platform, count]) => ({ platform, count }))
      .sort((a, b) => b.count - a.count)
    return {
      total: this.accounts.length,
      byState,
      platforms,
      withPassword,
      withApiKey,
      withTotp,
      claims: this.stateStore.get().claims.length
    }
  }

  /** 明文导出（控制台二次确认后才走这里；模型侧需要 allowAgentReveal）。 */
  exportData({ includeSecrets = false, actor = 'console' } = {}) {
    if (includeSecrets && actor === 'agent' && !this.allowAgentReveal) {
      throw new RevealDeniedError('插件配置里关闭了 allowAgentReveal，模型不能导出明文。')
    }
    this.audit({ action: 'export', includeSecrets, actor, count: this.accounts.length })
    return this.accounts.map((account) => {
      const masked = this.masked(account)
      const base = {
        platform: account.platform,
        label: account.label,
        url: account.url,
        username: account.username,
        tags: account.tags,
        note: account.note,
        provider: account.provider,
        status: account.status
      }
      if (!includeSecrets) return { ...base, hasPassword: masked.hasPassword, hasApiKey: masked.hasApiKey }
      const secret = this.secrets.get(account.id) ?? {}
      return { ...base, password: secret.password ?? '', apiKey: secret.apiKey ?? '', token: secret.token ?? '', totp: secret.totp ?? '', recovery: secret.recovery ?? '' }
    })
  }

  /** 审计日志（audit = 敏感操作，run = 探测/领取结果）。 */
  audit(entry) {
    this.stateStore.addLog({ kind: 'audit', ...entry })
    if (this.logger?.info !== undefined && entry.action === 'reveal') {
      this.logger.info(`credential revealed: account=${entry.accountId} field=${entry.field} actor=${entry.actor}`)
    }
  }

  logs({ limit = 100, kind = '' } = {}) {
    const logs = this.stateStore.get().logs
    const filtered = kind === '' ? logs : logs.filter((item) => item.kind === kind)
    const max = Math.max(1, Math.min(400, limit))
    return filtered.slice(-max).reverse()
  }
}
