/**
 * macOS 钥匙串导入：读取系统「登录」钥匙串里的互联网密码（Safari / iOS 通过 iCloud 同步的条目也在其中）。
 *
 * 两段式设计：
 *  1. `listInternetPasswords()` 只 dump 元数据（服务器/账号/协议），**不碰密码**，
 *     所以「能导入哪些站点」可以安全地展示在控制台里；
 *  2. `readPassword()` 逐条读取明文，每次都触发一次系统钥匙串授权弹窗。
 *
 * 想一次性迁移几十上百条，请用「密码 App → 文件 → 导出全部密码」（CSV 导入），
 * 那是 Apple 官方支持的批量导出方式，插件不绕过它。
 * @module dsh-account-hub/importers/keychain
 */

import { execFile } from 'node:child_process'
import { ValidationError } from '../errors.js'
import { runCommand } from './chromium.js'
import { derivePlatform } from './csv.js'

const MAX_ITEMS = 500

function decodeBlobValue(raw) {
  const text = String(raw ?? '').trim()
  if (text === '<NULL>' || text === '') return ''
  if (/^0x[0-9a-fA-F]{2}/.test(text)) {
    const bytes = []
    for (const chunk of text.split(/\s+/)) {
      const hex = chunk.replace(/^0x/, '')
      if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2 !== 0) return ''
      bytes.push(Buffer.from(hex, 'hex'))
    }
    return Buffer.concat(bytes).toString('utf8').replace(/\0+$/, '')
  }
  if (text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return text
}

const ATTR_LINE = /^\s+"([A-Za-z0-9]+)"<[^>]+>=(.*)$/

/**
 * 解析 `security dump-keychain` 的文本输出（纯函数，方便测试）。
 * 只保留 class = inet 的条目。
 */
export function parseDumpKeychain(text) {
  const items = []
  let current = null
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    const classMatch = /^class:\s*"([^"]+)"/.exec(line)
    if (classMatch !== null) {
      if (current !== null && current.class === 'inet') items.push(current)
      current = { class: classMatch[1], attributes: {} }
      continue
    }
    if (current === null) continue
    if (/^attributes:\s*$/.test(line)) continue
    const attr = ATTR_LINE.exec(line)
    if (attr === null) continue
    current.attributes[attr[1]] = decodeBlobValue(attr[2])
  }
  if (current !== null && current.class === 'inet') items.push(current)
  return items.map((item) => ({
    server: item.attributes.srvr ?? '',
    account: item.attributes.acct ?? '',
    protocol: item.attributes.ptcl ?? '',
    path: item.attributes.path ?? '',
    port: item.attributes.port ?? ''
  })).filter((item) => item.server !== '')
}

export async function defaultKeychainPath({ execFileImpl = execFile } = {}) {
  try {
    const { stdout } = await runCommand('security', ['default-keychain', '-d', 'user'], { execFileImpl, timeoutMs: 15000 })
    const match = /"([^"]+)"/.exec(stdout)
    if (match !== null) return match[1]
    const trimmed = stdout.trim()
    return trimmed !== '' ? trimmed : null
  } catch {
    return null
  }
}

function requireDarwin(platform) {
  if (platform !== 'darwin') {
    throw new ValidationError('钥匙串导入只在 macOS 上可用。iPhone/Android 上的密码请用系统「导出密码」得到 CSV 后再导入。')
  }
}

/**
 * 列出登录钥匙串里可导入的互联网密码条目（只读元数据）。
 * @returns {Promise<{keychain:string|null, items:object[], truncated:boolean}>}
 */
export async function listInternetPasswords({
  execFileImpl = execFile,
  platform = process.platform,
  keychainPath = null,
  limit = MAX_ITEMS
} = {}) {
  requireDarwin(platform)
  const path = keychainPath ?? await defaultKeychainPath({ execFileImpl })
  const args = ['dump-keychain']
  if (path !== null && path !== '') args.push(path)
  let stdout
  try {
    const result = await runCommand('security', args, { timeoutMs: 60000, execFileImpl, maxBuffer: 32 * 1024 * 1024 })
    stdout = result.stdout
  } catch (error) {
    throw new ValidationError(
      `读取钥匙串元数据失败：${error instanceof Error ? error.message : String(error)}。` +
      '如果系统弹窗要求授权，请选择「允许」。'
    )
  }
  const all = parseDumpKeychain(stdout)
  const seen = new Set()
  const items = []
  for (const item of all) {
    const key = `${item.server}|${item.account}`
    if (seen.has(key)) continue
    seen.add(key)
    const scheme = item.protocol === 'htps' ? 'https' : item.protocol === 'http' ? 'http' : ''
    items.push({
      ...item,
      url: scheme === '' ? `https://${item.server}` : `${scheme}://${item.server}`,
      platform: derivePlatform(item.server),
      label: item.server
    })
  }
  items.sort((a, b) => a.server.localeCompare(b.server))
  return {
    keychain: path,
    items: items.slice(0, Math.max(1, Math.min(MAX_ITEMS, limit))),
    truncated: items.length > limit
  }
}

/**
 * 读取单条互联网密码的明文。会触发一次系统授权弹窗。
 * 注意：只删除行尾换行符，保留密码里的尾随空格。
 */
export async function readPassword({ server, account = '', protocol = '', execFileImpl = execFile, timeoutMs = 120000 } = {}) {
  const host = String(server ?? '').trim()
  if (host === '') throw new ValidationError('缺少服务器地址')
  const base = ['find-internet-password', '-w', '-s', host]
  const protolFlag = protocol === 'http' || protocol === 'htps' || protocol === 'http' ? ['-r', protocol] : []
  const attempts = []
  if (account !== '') attempts.push([...base, '-a', account, ...protolFlag])
  attempts.push([...base, ...protolFlag])
  attempts.push(base)
  let lastError = null
  for (const args of attempts) {
    try {
      const { stdout } = await runCommand('security', args, { execFileImpl, timeoutMs })
      const value = stdout.replace(/\r?\n$/, '')
      if (value !== '') return value
    } catch (error) {
      lastError = error
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError)
  throw new ValidationError(`读取「${host}」的密码失败：${detail}。请确认在系统弹窗里点了「允许」。`)
}

/**
 * 从网址找钥匙串里的密码（登录时临时取用，不落库）。
 * 先按 https 精确匹配，再退到不区分协议。
 */
export async function readPasswordForUrl({ url, account = '', execFileImpl = execFile } = {}) {
  let host = ''
  try {
    host = new URL(String(url)).hostname
  } catch {
    throw new ValidationError(`网址不合法：${url}`)
  }
  try {
    return await readPassword({ server: host, account, protocol: 'htps', execFileImpl })
  } catch (error) {
    if (account !== '') return readPassword({ server: host, execFileImpl })
    throw error
  }
}

/**
 * 把选中的条目读成可导入的 entries（逐条触发授权）。
 * @param {object[]} items - listInternetPasswords() 返回的条目子集
 */
export async function importKeychainItems({ items, execFileImpl = execFile, maxItems = 50 } = {}) {
  if (!Array.isArray(items) || items.length === 0) throw new ValidationError('没有选中要导入的条目')
  const limited = items.slice(0, maxItems)
  const entries = []
  const failures = []
  for (const item of limited) {
    if (typeof item?.server !== 'string' || item.server === '') {
      failures.push({ server: '', reason: '条目缺少服务器地址' })
      continue
    }
    try {
      const password = await readPassword({
        server: item.server,
        account: typeof item.account === 'string' ? item.account : '',
        protocol: typeof item.protocol === 'string' ? item.protocol : '',
        execFileImpl
      })
      entries.push({
        platform: derivePlatform(item.server),
        label: item.server,
        url: typeof item.url === 'string' && item.url !== '' ? item.url : `https://${item.server}`,
        username: typeof item.account === 'string' ? item.account : '',
        password,
        note: '来自 macOS 钥匙串',
        totp: '',
        source: 'keychain'
      })
    } catch (error) {
      failures.push({ server: item.server, account: item.account ?? '', reason: error instanceof Error ? error.message : String(error) })
    }
  }
  return { entries, failures, requested: items.length, processed: limited.length }
}
