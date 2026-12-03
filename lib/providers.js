/**
 * 模型平台注册表 + 账户状态探测。
 *
 * 「状态」只回答一个问题：**这把 API Key 现在还能不能用、额度还剩多少**。
 * 所有探测都是只读的 GET（`/models`、`/user/balance` 之类公开接口），
 * 不会创建资源、不会跑推理、不会把 Key 发到除该平台官方域名以外的地方。
 * @module dsh-account-hub/providers
 */

import { requestJson } from './net.js'

const bearer = (key) => ({ authorization: `Bearer ${key}` })

function countModels(body) {
  if (Array.isArray(body?.data)) return body.data.length
  if (Array.isArray(body?.models)) return body.models.length
  if (Array.isArray(body)) return body.length
  return null
}

function num(value) {
  const parsed = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
  return Number.isFinite(parsed) ? parsed : null
}

/** 各平台的探测定义：build(key) 返回请求，parse(json) 从响应里抽取结构化信息。 */
const REGISTRY = {
  openai: {
    label: 'OpenAI',
    homepage: 'https://platform.openai.com',
    keysUrl: 'https://platform.openai.com/api-keys',
    note: '官方 API（/v1/models 只读探测）',
    build: (key) => ({ url: 'https://api.openai.com/v1/models', headers: bearer(key) }),
    parse: (json) => ({ models: countModels(json) })
  },
  anthropic: {
    label: 'Anthropic Claude',
    homepage: 'https://console.anthropic.com',
    keysUrl: 'https://console.anthropic.com/settings/keys',
    note: 'x-api-key + anthropic-version 头',
    build: (key) => ({
      url: 'https://api.anthropic.com/v1/models',
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    }),
    parse: (json) => ({ models: countModels(json) })
  },
  google: {
    label: 'Google Gemini',
    homepage: 'https://ai.google.dev',
    keysUrl: 'https://aistudio.google.com/apikey',
    note: 'Key 走 x-goog-api-key 请求头，避免落进 URL 与网关日志',
    build: (key) => ({ url: 'https://generativelanguage.googleapis.com/v1beta/models', headers: { 'x-goog-api-key': key } }),
    parse: (json) => ({ models: countModels(json) })
  },
  deepseek: {
    label: 'DeepSeek',
    homepage: 'https://platform.deepseek.com',
    keysUrl: 'https://platform.deepseek.com/api_keys',
    note: '/user/balance 可读余额',
    build: (key) => ({ url: 'https://api.deepseek.com/user/balance', headers: bearer(key) }),
    parse: (json) => {
      const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : []
      const first = infos[0] ?? null
      const amount = first === null ? null : num(first.total_balance)
      return {
        balance: amount === null ? null : { amount, currency: String(first.currency ?? 'CNY').toUpperCase(), label: '总余额' },
        available: json?.is_available !== false,
        summary: json?.is_available === false ? '账户不可用（余额可能已耗尽）' : null
      }
    }
  },
  moonshot: {
    label: 'Moonshot Kimi',
    homepage: 'https://platform.moonshot.cn',
    keysUrl: 'https://platform.moonshot.cn/console/api-keys',
    note: '/v1/users/me/balance 可读余额',
    build: (key) => ({ url: 'https://api.moonshot.cn/v1/users/me/balance', headers: bearer(key) }),
    parse: (json) => {
      const amount = num(json?.data?.available_balance)
      return { balance: amount === null ? null : { amount, currency: 'CNY', label: '可用余额' } }
    }
  },
  zhipu: {
    label: '智谱 GLM',
    homepage: 'https://open.bigmodel.cn',
    keysUrl: 'https://open.bigmodel.cn/usercenter/apikeys',
    note: '只读模型列表',
    build: (key) => ({ url: 'https://open.bigmodel.cn/api/paas/v4/models', headers: bearer(key) }),
    parse: (json) => ({ models: countModels(json) })
  },
  qwen: {
    label: '通义千问 / DashScope',
    homepage: 'https://dashscope.console.aliyun.com',
    keysUrl: 'https://dashscope.console.aliyun.com/apiKey',
    note: 'OpenAI 兼容端点只读探测',
    build: (key) => ({ url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/models', headers: bearer(key) }),
    parse: (json) => ({ models: countModels(json) })
  },
  siliconflow: {
    label: '硅基流动 SiliconFlow',
    homepage: 'https://cloud.siliconflow.cn',
    keysUrl: 'https://cloud.siliconflow.cn/account/ak',
    note: '/v1/user/info 可读余额',
    build: (key) => ({ url: 'https://api.siliconflow.cn/v1/user/info', headers: bearer(key) }),
    parse: (json) => {
      const data = json?.data ?? {}
      const amount = num(data.totalBalance ?? data.balance ?? data.chargeBalance)
      return {
        balance: amount === null ? null : { amount, currency: 'CNY', label: '余额' },
        summary: data.status === 'normal' ? null : `账户状态：${String(data.status ?? '未知')}`
      }
    }
  },
  openrouter: {
    label: 'OpenRouter',
    homepage: 'https://openrouter.ai',
    keysUrl: 'https://openrouter.ai/settings/keys',
    note: '/api/v1/key 可读额度与用量',
    build: (key) => ({ url: 'https://openrouter.ai/api/v1/key', headers: bearer(key) }),
    parse: (json) => {
      const data = json?.data ?? {}
      const limit = num(data.limit)
      const usage = num(data.usage)
      const remaining = num(data.limit_remaining ?? (limit !== null && usage !== null ? limit - usage : null))
      const parts = []
      if (usage !== null) parts.push(`已用 $${usage.toFixed(2)}`)
      if (limit !== null) parts.push(`上限 $${limit.toFixed(2)}`)
      if (data.is_free_tier === true) parts.push('免费层')
      return {
        balance: remaining === null ? null : { amount: remaining, currency: 'USD', label: '剩余额度' },
        quota: { usage, limit },
        summary: parts.length > 0 ? parts.join(' · ') : null
      }
    }
  },
  groq: {
    label: 'Groq',
    homepage: 'https://console.groq.com',
    keysUrl: 'https://console.groq.com/keys',
    note: 'OpenAI 兼容 /models',
    build: (key) => ({ url: 'https://api.groq.com/openai/v1/models', headers: bearer(key) }),
    parse: (json) => ({ models: countModels(json) })
  },
  mistral: {
    label: 'Mistral',
    homepage: 'https://console.mistral.ai',
    keysUrl: 'https://console.mistral.ai/api-keys',
    note: '/v1/models 只读探测',
    build: (key) => ({ url: 'https://api.mistral.ai/v1/models', headers: bearer(key) }),
    parse: (json) => ({ models: countModels(json) })
  },
  xai: {
    label: 'xAI Grok',
    homepage: 'https://console.x.ai',
    keysUrl: 'https://console.x.ai',
    note: 'OpenAI 兼容 /models',
    build: (key) => ({ url: 'https://api.x.ai/v1/models', headers: bearer(key) }),
    parse: (json) => ({ models: countModels(json) })
  },
  ollama: {
    label: '本地 Ollama',
    homepage: 'http://127.0.0.1:11434',
    keysUrl: '',
    note: '本机服务，不需要 Key',
    needsKey: false,
    build: () => ({ url: 'http://127.0.0.1:11434/api/tags', headers: {} }),
    parse: (json) => ({ models: countModels(json) })
  },
  website: {
    label: '网站登录（无 API Key）',
    homepage: '',
    keysUrl: '',
    note: '只探测站点是否可达，不代表登录态',
    needsKey: false,
    build: null,
    parse: () => ({})
  }
}

export const DEFAULT_PROVIDER = 'generic'

/** 给控制台/模型看的平台清单。 */
export function listProviders() {
  return Object.entries(REGISTRY).map(([id, entry]) => ({
    id,
    label: entry.label,
    homepage: entry.homepage ?? '',
    keysUrl: entry.keysUrl ?? '',
    note: entry.note ?? '',
    needsKey: entry.needsKey !== false
  })).concat([
    { id: DEFAULT_PROVIDER, label: '自定义端点', homepage: '', keysUrl: '', note: '自己填探测 URL 与认证头', needsKey: true }
  ])
}

function describeHttpFailure(status) {
  if (status === 401) return '密钥无效或已被撤销（HTTP 401）'
  if (status === 402) return '余额不足（HTTP 402）'
  if (status === 403) return '密钥无权限或被封禁（HTTP 403）'
  if (status === 404) return '探测端点不存在（HTTP 404），可能是自定义地址写错了'
  if (status === 429) return '触发限流（HTTP 429）——密钥有效，但此刻被限速'
  if (status >= 500) return `平台服务端错误（HTTP ${status}）`
  return `请求失败（HTTP ${status}）`
}

export function stateFromResult(result) {
  if (result.ok) return 'ok'
  if (result.httpStatus === 429 || result.httpStatus === 402) return 'warning'
  return 'error'
}

/**
 * 探测一个账户的状态。
 *
 * @param {string} providerId - 注册表 id，或 'generic'
 * @param {object} options
 * @param {string} [options.apiKey] - API Key / token
 * @param {{url?:string, headers?:object, method?:string}} [options.target] - 自定义端点（generic 用）
 * @param {string} [options.websiteUrl] - providerId=website 时探测的网址
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {number} [options.now]
 */
export async function probeProvider(providerId, {
  apiKey = '',
  target = null,
  websiteUrl = '',
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
  now = Date.now()
} = {}) {
  const id = typeof providerId === 'string' && providerId !== '' ? providerId : DEFAULT_PROVIDER
  const entry = REGISTRY[id] ?? null
  const checkedAt = now
  const base = { providerId: id, label: entry?.label ?? id, checkedAt }

  let request = null
  if (id === DEFAULT_PROVIDER) {
    if (target === null || typeof target.url !== 'string' || target.url === '') {
      return { ...base, ok: false, state: 'error', message: '自定义端点还没填探测 URL', httpStatus: 0, latencyMs: 0, balance: null, models: null, quota: null, summary: '' }
    }
    request = {
      url: target.url,
      method: typeof target.method === 'string' ? target.method.toUpperCase() : 'GET',
      headers: { ...(target.headers ?? {}) }
    }
  } else if (id === 'website') {
    const url = String(websiteUrl ?? '').trim()
    if (url === '') {
      return { ...base, ok: false, state: 'unknown', message: '这个账户没有填网址', httpStatus: 0, latencyMs: 0, balance: null, models: null, quota: null, summary: '' }
    }
    request = { url, method: 'GET', headers: {} }
  } else if (entry !== null) {
    if (entry.build === null) {
      return { ...base, ok: false, state: 'unknown', message: '该平台不支持状态探测', httpStatus: 0, latencyMs: 0, balance: null, models: null, quota: null, summary: '' }
    }
    if (entry.needsKey !== false && String(apiKey ?? '').trim() === '') {
      return { ...base, ok: false, state: 'error', message: '还没有填 API Key', httpStatus: 0, latencyMs: 0, balance: null, models: null, quota: null, summary: '' }
    }
    request = entry.build(String(apiKey ?? '').trim())
  } else {
    return { ...base, ok: false, state: 'unknown', message: `未知平台：${id}`, httpStatus: 0, latencyMs: 0, balance: null, models: null, quota: null, summary: '' }
  }

  const result = await requestJson({
    url: request.url,
    method: request.method ?? 'GET',
    headers: { accept: 'application/json', 'user-agent': 'dsh-account-hub/0.1', ...request.headers },
    timeoutMs,
    fetchImpl
  })

  if (result.status === 0) {
    return {
      ...base,
      ok: false,
      state: 'error',
      message: result.blocked === true ? result.error : `连不上平台：${result.error}`,
      httpStatus: 0,
      latencyMs: result.latencyMs,
      balance: null,
      models: null,
      quota: null,
      summary: ''
    }
  }

  if (!result.ok) {
    const failure = {
      ...base,
      ok: false,
      state: stateFromResult({ ok: false, httpStatus: result.status }),
      message: describeHttpFailure(result.status),
      httpStatus: result.status,
      latencyMs: result.latencyMs,
      balance: null,
      models: null,
      quota: null,
      summary: ''
    }
    const detail = result.json?.error?.message ?? result.json?.message ?? result.text
    if (typeof detail === 'string' && detail.trim() !== '') {
      const clean = detail.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[`<>]/g, '').replace(/\s+/g, ' ').trim()
      if (clean !== '') failure.detail = `（外部返回·不可信）${clean.slice(0, 100)}`
    }
    return failure
  }

  let parsed = {}
  try {
    parsed = entry?.parse ? entry.parse(result.json) : {}
  } catch {
    parsed = {}
  }
  const summaryBits = []
  if (parsed.summary) summaryBits.push(parsed.summary)
  if (parsed.balance) summaryBits.push(`${parsed.balance.label} ${parsed.balance.amount} ${parsed.balance.currency}`)
  if (parsed.models !== null && parsed.models !== undefined) summaryBits.push(`可用模型 ${parsed.models} 个`)
  const summary = summaryBits
    .map((bit) => String(bit).replace(/[\u0000-\u001f\u007f`<>]/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' · ')
    .slice(0, 140)
  const message = id === 'website'
    ? `站点可达（HTTP ${result.status}）`
    : `密钥有效${summary !== '' ? `：${summary}` : ''}`

  return {
    ...base,
    ok: true,
    state: 'ok',
    message,
    httpStatus: result.status,
    latencyMs: result.latencyMs,
    balance: parsed.balance ?? null,
    models: parsed.models ?? null,
    quota: parsed.quota ?? null,
    summary: summary
  }
}

/** 一次探测多个账户（串行，避免同时打太多墙）。 */
export async function probeAll(accounts, options = {}) {
  const results = []
  for (const account of accounts) {
    results.push(await probeProvider(account.provider ?? DEFAULT_PROVIDER, {
      apiKey: account.apiKey ?? '',
      target: account.target ?? null,
      websiteUrl: account.url ?? '',
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      now: options.now
    }))
  }
  return results
}
