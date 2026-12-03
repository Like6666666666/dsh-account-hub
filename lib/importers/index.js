/**
 * 导入编排：三个来源统一成 `entries`，再合并进账户库。
 *
 * 三个来源的分工：
 *  - **csv**：浏览器/密码 App/第三方密码管理器自己导出的文件（唯一支持「手机上的密码」的通道）；
 *  - **chromium**：macOS 上 Chrome/Edge/Brave/Chromium/Vivaldi 的本地密码库（直读 + 解密）；
 *  - **keychain**：macOS 登录钥匙串里的互联网密码（Safari / iCloud 同步条目）。
 *
 * 合并规则：
 *  - 相同 host + 用户名（或相同平台 + 用户名）视为同一条，跳过而不是覆盖，
 *    避免导入把你在插件里改过的密码冲掉；
 *  - `dryRun: true` 只返回计划，不写库。
 * @module dsh-account-hub/importers
 */

import { ValidationError } from '../errors.js'
import { derivePlatform, parseCredentialCsv } from './csv.js'
import { importChromium, scanChromium } from './chromium.js'
import { importKeychainItems, listInternetPasswords } from './keychain.js'

export const IMPORT_SOURCES = [
  {
    id: 'csv',
    label: '密码文件（CSV 粘贴）',
    description: 'Chrome/Edge「导出密码」、macOS 密码 App「导出全部密码」、iPhone「设置 → 密码 → 导出」、Firefox、Bitwarden / 1Password / LastPass / KeePassXC 的 CSV 都能直接粘进来。',
    mode: 'text',
    platforms: ['darwin', 'win32', 'linux'],
    needsConfirm: false
  },
  {
    id: 'chromium',
    label: 'Chrome / Edge / Brave / Vivaldi（本机直读）',
    description: '读取这台 Mac 上浏览器的密码库：复制一份 SQLite 副本，用系统 sqlite3 读出密文，再用钥匙串里的 Safe Storage 口令解密。会弹一次系统授权窗。',
    mode: 'scan',
    platforms: ['darwin'],
    needsConfirm: true
  },
  {
    id: 'keychain',
    label: 'macOS 钥匙串 / Safari',
    description: '列出登录钥匙串里的互联网密码（含 iCloud 同步来的条目），逐条读取需要你在系统弹窗里点「允许」。条目多时建议改用密码 App 导出 CSV。',
    mode: 'scan',
    platforms: ['darwin'],
    needsConfirm: true
  }
]

export { parseCredentialCsv }

export function availableSources(platform = process.platform) {
  return IMPORT_SOURCES.filter((source) => source.platforms.includes(platform))
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return ''
  }
}

export function entryKey(entry) {
  const host = hostOf(entry.url)
  const username = String(entry.username ?? '').trim().toLowerCase()
  if (host !== '') return `host:${host}|${username}`
  return `platform:${String(entry.platform ?? '').toLowerCase()}|${username}`
}

function existingKeys(accountService) {
  const keys = new Set()
  for (const account of accountService.accounts) {
    const host = hostOf(account.url)
    const username = String(account.username ?? '').trim().toLowerCase()
    if (host !== '') keys.add(`host:${host}|${username}`)
    keys.add(`platform:${String(account.platform ?? '').toLowerCase()}|${username}`)
  }
  return keys
}

/** 只扫描元数据：告诉用户「能导入多少条」，不读密码。 */
export async function scanSource(sourceId, options = {}) {
  if (sourceId === 'chromium') {
    const result = await scanChromium(options)
    return {
      source: 'chromium',
      items: result.installations.map((item) => ({
        id: item.id,
        label: item.label,
        detail: item.profiles.length > 0 ? `profile：${item.profiles.join('、')}` : '未找到 profile',
        count: item.count,
        selectable: item.available && item.count > 0
      })),
      total: result.total,
      hint: result.total === 0 ? '浏览器里没有已保存的密码，或者还没启动过 Chrome。' : ''
    }
  }
  if (sourceId === 'keychain') {
    const result = await listInternetPasswords(options)
    return {
      source: 'keychain',
      keychain: result.keychain,
      items: result.items.map((item) => ({
        id: `${item.server}|${item.account}|${item.protocol}`,
        label: `${item.server}${item.account === '' ? '' : ` · ${item.account}`}`,
        detail: item.protocol === 'htps' ? 'https' : item.protocol || '未标注协议',
        server: item.server,
        account: item.account,
        protocol: item.protocol,
        url: item.url,
        selectable: true
      })),
      total: result.items.length,
      truncated: result.truncated,
      hint: '勾选后每条会弹一次系统授权窗；条目多建议用密码 App 导出 CSV。'
    }
  }
  throw new ValidationError(`不支持的导入来源：${sourceId}`)
}

/**
 * 从某个来源取回带明文的 entries（仍然只在内存里）。
 * @param {string} sourceId
 * @param {object} payload - csv: {text}；chromium: {browsers?}；keychain: {items}
 * @param {object} options - 透传给具体导入器（execFileImpl / homeDir / platform 等）
 */
export async function collectEntries(sourceId, payload = {}, options = {}) {
  if (sourceId === 'csv') {
    const text = typeof payload.text === 'string' ? payload.text : ''
    if (text.trim() === '') throw new ValidationError('CSV 内容为空')
    const parsed = parseCredentialCsv(text)
    return { entries: parsed.entries, failures: [], meta: { format: parsed.format, total: parsed.total, skipped: parsed.skipped } }
  }
  if (sourceId === 'chromium') {
    const browsers = Array.isArray(payload.browsers) && payload.browsers.length > 0 ? payload.browsers : null
    const result = await importChromium({ ...options, browsers })
    return { entries: result.entries, failures: result.failures, meta: { installations: result.installations } }
  }
  if (sourceId === 'keychain') {
    const result = await importKeychainItems({ items: payload.items, execFileImpl: options.execFileImpl })
    return { entries: result.entries, failures: result.failures, meta: { requested: result.requested, processed: result.processed } }
  }
  throw new ValidationError(`不支持的导入来源：${sourceId}`)
}

/**
 * 把 entries 合并进账户库。
 * @param {object} accountService
 * @param {object[]} entries
 * @param {{dryRun?:boolean, sourceLabel?:string, actor?:string}} [options]
 */
export async function mergeEntries(accountService, entries, { dryRun = false, sourceLabel = 'import', actor = 'console' } = {}) {
  const seen = existingKeys(accountService)
  const created = []
  const duplicates = []
  const invalid = []
  const failed = []

  for (const raw of entries) {
    const entry = {
      platform: String(raw.platform ?? '').trim() || derivePlatform(raw.url, ''),
      label: String(raw.label ?? '').trim(),
      url: String(raw.url ?? '').trim(),
      username: String(raw.username ?? '').trim(),
      password: typeof raw.password === 'string' ? raw.password : '',
      totp: typeof raw.totp === 'string' ? raw.totp : '',
      note: String(raw.note ?? '').trim(),
      source: typeof raw.source === 'string' && raw.source !== '' ? raw.source : sourceLabel
    }
    if (entry.password === '') {
      invalid.push({ entry: { ...entry, password: '' }, reason: '没有密码' })
      continue
    }
    if (entry.username === '' && entry.url === '') {
      invalid.push({ entry, reason: '没有用户名也没有网址' })
      continue
    }
    const key = entryKey(entry)
    if (seen.has(key)) {
      duplicates.push({ entry, reason: '已存在相同站点与用户名的账户' })
      continue
    }
    seen.add(key)
    if (dryRun) {
      created.push(entry)
      continue
    }
    try {
      const account = await accountService.save({
        platform: entry.platform,
        label: entry.label,
        url: entry.url,
        username: entry.username,
        password: entry.password,
        totp: entry.totp === '' ? undefined : entry.totp,
        note: entry.note,
        source: entry.source
      })
      created.push({ id: account.id, platform: account.platform, label: account.label, username: account.username, url: account.url })
      accountService.audit({ action: 'import', accountId: account.id, actor, sourceLabel })
    } catch (error) {
      failed.push({ entry: { ...entry, password: '' }, reason: error instanceof Error ? error.message : String(error) })
    }
  }

  return {
    dryRun,
    requested: entries.length,
    created,
    duplicates: duplicates.map((item) => ({ platform: item.entry.platform, label: item.entry.label, username: item.entry.username, url: item.entry.url, reason: item.reason })),
    invalid: invalid.map((item) => ({ reason: item.reason, label: item.entry.label, username: item.entry.username })),
    failed: failed.map((item) => ({ label: item.entry.label, username: item.entry.username, reason: item.reason })),
    summary: dryRun
      ? `将新增 ${created.length} 条（重复 ${duplicates.length} 条、无效 ${invalid.length} 条），还没有写入。`
      : `新增 ${created.length} 条，跳过重复 ${duplicates.length} 条，失败 ${failed.length} 条。`
  }
}
