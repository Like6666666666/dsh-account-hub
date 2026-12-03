/**
 * CSV 导入：Chrome / Edge / Safari（密码 App）/ Firefox / Bitwarden / 1Password /
 * LastPass / KeePassXC 导出的 CSV，自动识别列名。
 *
 * 这是「从浏览器或手机密码本迁移」最稳妥的通道：CSV 是各家自己导出的、
 * 用户在自己的设备上主动生成的文件；插件只解析你贴进来/选中的文本，不做任何下载。
 * @module dsh-account-hub/importers/csv
 */

import { ValidationError } from '../errors.js'

const CANONICAL = ['name', 'url', 'username', 'password', 'note', 'totp']

const ALIASES = {
  name: ['name', 'title', '名称', '名字', 'entry', 'item'],
  url: ['url', 'loginuri', 'origin', 'uri', 'website', 'websiteurl', 'webaddress', 'loginurl', '网址', '链接', '地址'],
  username: ['username', 'user', 'login', 'loginusername', 'email', 'loginname', 'usernameoremail', '用户名', '账号', '账户', '帐号', '登录名'],
  password: ['password', 'pass', 'loginpassword', 'pwd', 'secret', '密码'],
  note: ['note', 'notes', 'extra', 'comments', 'comment', '备注', '说明'],
  totp: ['totp', 'otp', 'otpauth', 'loginTotp', 'onetimepassword', '二次验证', '验证码密钥', '两步验证']
}

/** 常见站点域名 → 更好看的平台名。 */
const HOST_PLATFORMS = {
  'github.com': 'GitHub',
  'gitlab.com': 'GitLab',
  'google.com': 'Google',
  'accounts.google.com': 'Google',
  'apple.com': 'Apple',
  'icloud.com': 'Apple',
  'microsoft.com': 'Microsoft',
  'login.microsoftonline.com': 'Microsoft',
  'openai.com': 'OpenAI',
  'chatgpt.com': 'OpenAI',
  'platform.openai.com': 'OpenAI',
  'anthropic.com': 'Anthropic',
  'claude.ai': 'Anthropic',
  'deepseek.com': 'DeepSeek',
  'platform.deepseek.com': 'DeepSeek',
  'siliconflow.cn': '硅基流动',
  'cloud.siliconflow.cn': '硅基流动',
  'openrouter.ai': 'OpenRouter',
  'moonshot.cn': 'Moonshot',
  'bigmodel.cn': '智谱 GLM',
  'aliyun.com': '阿里云',
  'dashscope.aliyuncs.com': '通义千问',
  'volces.com': '火山方舟',
  'aws.amazon.com': 'AWS',
  'console.aws.amazon.com': 'AWS',
  'cloudflare.com': 'Cloudflare',
  'dash.cloudflare.com': 'Cloudflare',
  'vercel.com': 'Vercel',
  'netlify.com': 'Netlify',
  'npmjs.com': 'npm',
  'x.com': 'X',
  'twitter.com': 'X',
  'discord.com': 'Discord',
  'telegram.org': 'Telegram',
  'notion.so': 'Notion',
  'figma.com': 'Figma',
  'dropbox.com': 'Dropbox',
  'baidu.com': '百度',
  'qq.com': '腾讯',
  'aliyun.com.cn': '阿里云',
  'jd.com': '京东',
  'taobao.com': '淘宝',
  'zhihu.com': '知乎',
  'bilibili.com': '哔哩哔哩'
}

/**
 * RFC 4180 CSV 解析：支持双引号包裹、字段内逗号/换行、`""` 转义、BOM、CRLF。
 * @param {string} text
 * @returns {string[][]}
 */
export function parseCsv(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let field = ''
  let inQuotes = false
  let index = 0
  while (index < source.length) {
    const char = source[index]
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"'
          index += 2
          continue
        }
        inQuotes = false
        index += 1
        continue
      }
      field += char
      index += 1
      continue
    }
    if (char === '"') {
      inQuotes = true
      index += 1
      continue
    }
    if (char === ',') {
      row.push(field)
      field = ''
      index += 1
      continue
    }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && source[index + 1] === '\n') index += 1
      row.push(field)
      rows.push(row)
      row = []
      field = ''
      index += 1
      continue
    }
    field += char
    index += 1
  }
  if (field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows.filter((item) => item.length > 1 || String(item[0] ?? '').trim() !== '')
}

/** 把二维数组写回 CSV（导出用）。 */
export function toCsv(rows) {
  return rows.map((row) => row.map((cell) => {
    const text = String(cell ?? '')
    if (/[",\r\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`
    return text
  }).join(',')).join('\r\n')
}

export function normalizeHeader(value) {
  return String(value ?? '').trim().toLowerCase().replace(/[\s_\-]/g, '')
}

function buildMapping(headerRow) {
  const normalized = headerRow.map(normalizeHeader)
  const mapping = {}
  for (const field of CANONICAL) {
    const aliases = ALIASES[field].map(normalizeHeader)
    const index = normalized.findIndex((header) => aliases.includes(header))
    if (index >= 0) mapping[field] = index
  }
  return mapping
}

/** 从表头猜测导出格式，仅用于界面展示。 */
export function detectFormat(headerRow) {
  const normalized = new Set(headerRow.map(normalizeHeader))
  const has = (...names) => names.every((name) => normalized.has(normalizeHeader(name)))
  if (has('login_uri', 'login_password')) return 'Bitwarden'
  if (has('grouping', 'extra')) return 'LastPass'
  if (has('formActionOrigin')) return 'Firefox'
  if (has('reprompt')) return 'Bitwarden'
  if (has('OTPAuth') && has('Title', 'URL')) return 'Safari / 密码 App'
  if (has('Group', 'Title', 'URL')) return 'KeePassXC'
  if (has('name', 'url', 'username', 'password')) return 'Chrome / Edge'
  if (has('url', 'username', 'password')) return '通用 CSV'
  return '未知格式'
}

/** 取「可注册域名」级别：sub.example.org → example.org，www.bbc.co.uk → bbc.co.uk。 */
export function registrableDomain(host) {
  const bare = String(host ?? '').toLowerCase().replace(/^www\./, '')
  const parts = bare.split('.')
  if (parts.length <= 2) return bare
  const tld = parts.at(-1)
  const second = parts.at(-2)
  const isSecondLevel = ['co', 'com', 'net', 'org', 'ac', 'gov', 'edu', 'or', 'ne', 'go'].includes(second)
  if (tld.length <= 3 && isSecondLevel) return parts.slice(-3).join('.')
  return parts.slice(-2).join('.')
}

/** 由网址推出平台名；推不出来就用域名，再不行用“其他”。 */
export function derivePlatform(url, fallbackName = '') {
  const text = String(url ?? '').trim()
  if (text !== '') {
    let host = ''
    try {
      host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase()
    } catch {
      host = ''
    }
    if (host !== '') {
      const bare = host.replace(/^www\./, '')
      if (HOST_PLATFORMS[bare] !== undefined) return HOST_PLATFORMS[bare]
      const registrable = registrableDomain(bare)
      if (HOST_PLATFORMS[registrable] !== undefined) return HOST_PLATFORMS[registrable]
      return registrable
    }
  }
  const name = String(fallbackName ?? '').trim()
  return name !== '' ? name : '其他'
}

function safeUrl(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return ''
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      if (url.protocol === 'http:' || url.protocol === 'https:') return url.toString()
    } catch {
      return ''
    }
    return ''
  }
  if (/^[\w-]+(\.[\w-]+)+(\/.*)?$/.test(raw)) return `https://${raw}`
  return ''
}

/**
 * 解析 CSV 文本，返回可导入的条目（含明文密码，调用方负责不外传）。
 * @param {string} text
 * @returns {{format:string, entries:object[], skipped:object[], total:number}}
 */
export function parseCredentialCsv(text) {
  const rows = parseCsv(text)
  if (rows.length === 0) throw new ValidationError('CSV 是空的')
  const headerRow = rows[0].map((cell) => String(cell ?? ''))
  const mapping = buildMapping(headerRow)
  if (mapping.password === undefined || mapping.username === undefined) {
    throw new ValidationError(`认不出这些列：${headerRow.join(' | ')}。至少需要 username 与 password 两列。`)
  }
  const format = detectFormat(headerRow)
  const entries = []
  const skipped = []
  const seen = new Set()
  for (let i = 1; i < rows.length; i += 1) {
    const row = rows[i]
    const pick = (field) => (mapping[field] === undefined ? '' : String(row[mapping[field]] ?? '').trim())
    const username = pick('username')
    const password = pick('password')
    const url = safeUrl(pick('url'))
    const name = pick('name')
    if (password === '') {
      skipped.push({ line: i + 1, reason: '没有密码' })
      continue
    }
    if (username === '' && url === '') {
      skipped.push({ line: i + 1, reason: '没有用户名也没有网址' })
      continue
    }
    const key = `${url.toLowerCase()}|${username.toLowerCase()}`
    if (seen.has(key)) {
      skipped.push({ line: i + 1, reason: '文件内重复' })
      continue
    }
    seen.add(key)
    entries.push({
      platform: derivePlatform(url, name),
      label: name !== '' ? name : derivePlatform(url, ''),
      url,
      username,
      password,
      note: pick('note'),
      totp: pick('totp'),
      source: 'csv'
    })
  }
  return { format, entries, skipped, total: rows.length - 1 }
}
