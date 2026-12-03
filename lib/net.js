/**
 * 网络与地址工具：HTTP 请求（带超时和 SSRF 守卫）+ 控制台访问地址。
 *
 * 安全边界：
 *  - 只允许 http/https；
 *  - 拒绝云厂商元数据地址（169.254.169.254 / 100.100.100.200 / metadata.*），
 *    因为「领取任务/状态探测」的 URL 可以是用户或模型填的，绝不能让它们读到实例凭据；
 *  - 重定向到被拒地址时同样返回错误，而不是把响应体带回来。
 * @module dsh-account-hub/net
 */

import { networkInterfaces } from 'node:os'

const BLOCKED_HOSTNAMES = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'metadata',
  'metadata.tencentyun.com'
])

/** 返回拒绝原因（字符串）或 null 表示放行。 */
export function blockedReason(rawUrl) {
  let url
  try {
    url = new URL(String(rawUrl))
  } catch {
    return 'URL 格式不正确'
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return `不支持的协议：${url.protocol}`
  const host = url.hostname.toLowerCase()
  if (BLOCKED_HOSTNAMES.has(host)) return `拒绝访问云元数据地址：${host}`
  if (/^169\.254\./.test(host)) return '拒绝访问链路本地地址（可能泄露云实例凭据）'
  if (host === '100.100.100.200' || host === 'fd00:ec2::254') return '拒绝访问云元数据地址'
  if (host.startsWith('fd00:ec2:')) return '拒绝访问云元数据地址'
  return null
}

export function assertSafeUrl(rawUrl) {
  const reason = blockedReason(rawUrl)
  if (reason !== null) {
    const error = new Error(reason)
    error.code = 'unsafe_url'
    throw error
  }
  return String(rawUrl)
}

export function describeNetworkError(error) {
  const code = error?.code ?? error?.cause?.code ?? ''
  const map = {
    ENOTFOUND: '域名解析失败（检查网址或网络）',
    ECONNREFUSED: '连接被拒绝（服务没启动或端口不通）',
    ECONNRESET: '连接被重置',
    ETIMEDOUT: '连接超时',
    EAI_AGAIN: 'DNS 暂时失败',
    CERT_HAS_EXPIRED: '证书已过期',
    DEPTH_ZERO_SELF_SIGNED_CERT: '自签名证书不被信任'
  }
  if (code !== '') return map[code] ?? `网络错误（${code}）`
  const name = error?.name ?? ''
  if (name === 'TimeoutError' || name === 'AbortError') return '请求超时'
  return error instanceof Error ? error.message : String(error)
}

/**
 * 发起一次 JSON 请求，永远返回对象，不抛网络异常（调用方直接拿结果做状态判断）。
 * @param {object} options
 * @param {string} options.url
 * @param {string} [options.method]
 * @param {object} [options.headers]
 * @param {string|null} [options.body]
 * @param {number} [options.timeoutMs]
 * @param {Function} [options.fetchImpl]
 * @param {boolean} [options.parseText] - 同时返回截断的原始文本
 */
export async function requestJson({
  url,
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 15000,
  fetchImpl = globalThis.fetch,
  parseText = true
}) {
  const started = Date.now()
  try {
    assertSafeUrl(url)
  } catch (error) {
    return { ok: false, status: 0, latencyMs: 0, json: null, text: '', error: error.message, blocked: true }
  }
  try {
    const response = await fetchImpl(url, {
      method,
      headers,
      body: body === null || body === undefined || body === '' ? undefined : body,
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs)
    })
    const finalUrl = typeof response.url === 'string' && response.url !== '' ? response.url : url
    const redirectBlocked = blockedReason(finalUrl)
    if (redirectBlocked !== null) {
      return { ok: false, status: response.status, latencyMs: Date.now() - started, json: null, text: '', error: redirectBlocked, blocked: true }
    }
    const raw = await response.text()
    let json = null
    if (raw.trim() !== '') {
      try {
        json = JSON.parse(raw)
      } catch {
        json = null
      }
    }
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - started,
      json,
      text: parseText ? raw.slice(0, 4000) : '',
      headers: response.headers
    }
  } catch (error) {
    return {
      ok: false,
      status: 0,
      latencyMs: Date.now() - started,
      json: null,
      text: '',
      error: describeNetworkError(error)
    }
  }
}

function isPrivateIPv4(address) {
  if (/^10\./.test(address)) return true
  if (/^192\.168\./.test(address)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(address)) return true
  return false
}

/** 所有可用的局域网 IPv4（排除回环、链路本地）。 */
export function lanAddresses() {
  const result = []
  for (const [name, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue
      if (entry.address.startsWith('169.254.')) continue
      result.push({ name, address: entry.address, private: isPrivateIPv4(entry.address) })
    }
  }
  result.sort((a, b) => {
    if (a.private !== b.private) return a.private ? -1 : 1
    if (a.name.startsWith('en') !== b.name.startsWith('en')) return a.name.startsWith('en') ? -1 : 1
    return a.name.localeCompare(b.name)
  })
  return result
}

export function preferredLanAddress() {
  const list = lanAddresses()
  return list.find((entry) => entry.private)?.address ?? list[0]?.address ?? '127.0.0.1'
}

/**
 * 控制台链接。默认只给回环地址；只有显式监听 0.0.0.0 时才提供局域网地址。
 * @param {number} port
 * @param {string} token
 * @param {{host?: string}} [options]
 */
export function consoleUrls(port, token, { host = '127.0.0.1' } = {}) {
  const path = `/t/${token}/`
  const loopback = `http://127.0.0.1:${port}${path}`
  const exposeLan = host === '0.0.0.0' || host === '::' || host === '0:0:0:0:0:0:0:0'
  const lan = exposeLan
    ? lanAddresses().filter((entry) => entry.private).map((entry) => `http://${entry.address}:${port}${path}`)
    : []
  return { loopback, lan, addresses: lanAddresses(), lanEnabled: exposeLan }
}
