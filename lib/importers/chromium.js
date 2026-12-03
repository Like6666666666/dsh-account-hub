/**
 * 桌面 Chromium 系浏览器密码库导入（Chrome / Edge / Brave / Chromium / Vivaldi，macOS）。
 *
 * 工作方式（全部离线、只读）：
 *  1. 把 `Login Data`（SQLite）连同 -wal/-shm 复制到临时目录，避免锁住浏览器；
 *  2. 用系统自带 `sqlite3` 读出 origin / 用户名 / 加密后的密码（hex）；
 *  3. 用钥匙串里的 `<Browser> Safe Storage` 口令做 PBKDF2-SHA1 派生，
 *     AES-128-CBC 解出明文；
 *  4. 临时目录在 finally 里删除。
 *
 * 这一步会触发一次系统钥匙串授权弹窗（「security 想要访问密钥」），
 * 必须在图形界面里由用户本人点「允许」。插件不会、也不能绕过这个授权。
 *
 * Windows 上的 Chromium 用 DPAPI + App-Bound 加密，本插件不做解密，
 * 请改用浏览器自带的「导出密码 CSV」。Linux 同理（libsecret/kwallet）。
 * @module dsh-account-hub/importers/chromium
 */

import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { chromiumSafeStorageKey, decryptChromiumValue } from '../crypto.js'
import { ValidationError } from '../errors.js'
import { derivePlatform } from './csv.js'

const SQLITE_TIMEOUT_MS = 20000

export const CHROMIUM_BROWSERS = [
  {
    id: 'chrome',
    label: 'Google Chrome',
    roots: {
      darwin: 'Library/Application Support/Google/Chrome',
      win32: 'Google/Chrome/User Data',
      linux: '.config/google-chrome'
    },
    safeStorageService: 'Chrome Safe Storage',
    safeStorageAccount: 'Chrome'
  },
  {
    id: 'edge',
    label: 'Microsoft Edge',
    roots: {
      darwin: 'Library/Application Support/Microsoft Edge',
      win32: 'Microsoft/Edge/User Data',
      linux: '.config/microsoft-edge'
    },
    safeStorageService: 'Microsoft Edge Safe Storage',
    safeStorageAccount: 'Microsoft Edge'
  },
  {
    id: 'brave',
    label: 'Brave',
    roots: {
      darwin: 'Library/Application Support/BraveSoftware/Brave-Browser',
      win32: 'BraveSoftware/Brave-Browser/User Data',
      linux: '.config/BraveSoftware/Brave-Browser'
    },
    safeStorageService: 'Brave Safe Storage',
    safeStorageAccount: 'Brave'
  },
  {
    id: 'chromium',
    label: 'Chromium',
    roots: {
      darwin: 'Library/Application Support/Chromium',
      win32: 'Chromium/User Data',
      linux: '.config/chromium'
    },
    safeStorageService: 'Chromium Safe Storage',
    safeStorageAccount: 'Chromium'
  },
  {
    id: 'vivaldi',
    label: 'Vivaldi',
    roots: {
      darwin: 'Library/Application Support/Vivaldi',
      win32: 'Vivaldi/User Data',
      linux: '.config/vivaldi'
    },
    safeStorageService: 'Vivaldi Safe Storage',
    safeStorageAccount: 'Vivaldi'
  }
]

/** 在 node 里执行外部命令，返回 { stdout, stderr }；失败抛带中文说明的错误。 */
export function runCommand(file, args, { timeoutMs = 20000, execFileImpl = execFile, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    execFileImpl(file, args, { timeout: timeoutMs, maxBuffer, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error !== null && error !== undefined) {
        const wrapped = new Error(String(stderr ?? '').trim() || error.message)
        wrapped.code = error.code
        wrapped.stdout = String(stdout ?? '')
        reject(wrapped)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

function rootFor(browser, { homeDir, platform, localAppData }) {
  const relative = browser.roots[platform]
  if (relative === undefined) return null
  if (platform === 'win32') {
    const base = localAppData !== undefined && localAppData !== null && localAppData !== '' ? localAppData : join(homeDir, 'AppData', 'Local')
    return join(base, relative)
  }
  return join(homeDir, relative)
}

/**
 * 扫描本机所有 Chromium 系浏览器的所有 profile。
 * 只读元数据（网址/用户名/密文），不解密。
 */
export function findInstallations({ homeDir = homedir(), platform = process.platform, localAppData = process.env.LOCALAPPDATA, browsers = null } = {}) {
  const wanted = browsers === null || browsers === undefined ? null : new Set(browsers)
  const installations = []
  for (const browser of CHROMIUM_BROWSERS) {
    if (wanted !== null && !wanted.has(browser.id)) continue
    const root = rootFor(browser, { homeDir, platform, localAppData })
    if (root === null) continue
    if (!existsSync(root)) {
      installations.push({ id: browser.id, label: browser.label, root, available: false, profiles: [] })
      continue
    }
    const profiles = []
    let entries = []
    try {
      entries = readdirSync(root, { withFileTypes: true })
    } catch {
      entries = []
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (!/^(Default|Profile \d+|Profile\d+)$/.test(entry.name)) continue
      const dir = join(root, entry.name)
      const loginDb = join(dir, 'Login Data')
      if (!existsSync(loginDb)) continue
      profiles.push({ name: entry.name, dir, loginDb })
    }
    installations.push({
      id: browser.id,
      label: browser.label,
      root,
      available: profiles.length > 0,
      profiles,
      safeStorageService: browser.safeStorageService,
      safeStorageAccount: browser.safeStorageAccount
    })
  }
  return installations
}

function copyDatabase(dbPath, workDir) {
  const target = join(workDir, 'LoginData.db')
  copyFileSync(dbPath, target)
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`
    if (!existsSync(sidecar)) continue
    try {
      copyFileSync(sidecar, `${target}${suffix}`)
    } catch {
      /* 浏览器的 -shm 有时不可读，忽略即可 */
    }
  }
  return target
}

const LOGIN_QUERY = [
  'SELECT origin_url, username_value, hex(encrypted_value) AS enc_hex, signon_realm',
  'FROM logins WHERE blacklisted_by_user = 0 AND length(encrypted_value) > 0'
].join(' ')

/** 用 sqlite3 CLI 读一个 Login Data 文件（读的是临时副本）。 */
export async function readLoginRows({ dbPath, execFileImpl = execFile, sqliteBinary = 'sqlite3' } = {}) {
  const workDir = mkdtempSync(join(tmpdir(), 'dsh-hub-chromium-'))
  try {
    const copy = copyDatabase(dbPath, workDir)
    let stdout
    try {
      const result = await runCommand(sqliteBinary, ['-json', copy, LOGIN_QUERY], {
        timeoutMs: SQLITE_TIMEOUT_MS,
        execFileImpl
      })
      stdout = result.stdout
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new ValidationError('系统里找不到 sqlite3 命令，无法读取浏览器密码库。请改用浏览器「导出密码 CSV」再走 CSV 导入。')
      }
      throw new ValidationError(`读取浏览器密码库失败：${error instanceof Error ? error.message : String(error)}`)
    }
    const text = stdout.trim()
    if (text === '') return []
    let rows
    try {
      rows = JSON.parse(text)
    } catch {
      throw new ValidationError('sqlite3 返回的内容不是 JSON，可能是数据库版本/权限问题')
    }
    if (!Array.isArray(rows)) return []
    return rows.map((row) => ({
      origin: typeof row.origin_url === 'string' ? row.origin_url : '',
      username: typeof row.username_value === 'string' ? row.username_value : '',
      encHex: typeof row.enc_hex === 'string' ? row.enc_hex : '',
      realm: typeof row.signon_realm === 'string' ? row.signon_realm : ''
    })).filter((row) => row.encHex !== '')
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      /* best effort */
    }
  }
}

/**
 * 从 macOS 钥匙串读取浏览器的 Safe Storage 口令。
 * 这一步会弹系统授权窗；用户拒绝时返回明确错误。
 */
export async function readSafeStoragePassword({
  installation,
  execFileImpl = execFile,
  platform = process.platform
} = {}) {
  if (platform !== 'darwin') {
    throw new ValidationError('当前系统不是 macOS：Chromium 密码库用 DPAPI（Windows）或 libsecret（Linux）加密，本插件不解密，请改用「导出密码 CSV」。')
  }
  const service = installation.safeStorageService
  const account = installation.safeStorageAccount
  const attempts = [
    ['find-generic-password', '-w', '-s', service, '-a', account],
    ['find-generic-password', '-w', '-s', service]
  ]
  let lastError = null
  for (const args of attempts) {
    try {
      const { stdout } = await runCommand('security', args, { timeoutMs: 120000, execFileImpl })
      const password = stdout.replace(/\r?\n$/, '')
      if (password !== '') return password
    } catch (error) {
      lastError = error
    }
  }
  const detail = lastError instanceof Error ? lastError.message : String(lastError)
  throw new ValidationError(
    `读取钥匙串里的「${service}」失败：${detail}。` +
    '通常是你在弹窗里点了「拒绝」。请重试，并在系统弹窗里选择「允许」（想少点几次可以选「始终允许」）。'
  )
}

/**
 * 扫描 + 解密一条龙；返回带明文的条目（调用方负责不外传）。
 * @returns {Promise<{entries:object[], failures:object[], installations:object[]}>}
 */
export async function importChromium({
  homeDir = homedir(),
  platform = process.platform,
  localAppData = process.env.LOCALAPPDATA,
  browsers = null,
  execFileImpl = execFile,
  sqliteBinary = 'sqlite3',
  limit = 2000
} = {}) {
  if (platform !== 'darwin') {
    throw new ValidationError(
      '当前系统不是 macOS：Windows 上的 Chromium 密码用 DPAPI + App-Bound 加密、Linux 用 libsecret/kwallet，' +
      '本插件不解密这些格式。请在浏览器里用「设置 → 密码 → 导出密码」得到 CSV，再走 CSV 导入。'
    )
  }
  const installations = findInstallations({ homeDir, platform, localAppData, browsers })
  const available = installations.filter((item) => item.available)
  if (available.length === 0) {
    throw new ValidationError('没在这台电脑上找到可读取的 Chromium 系密码库（Chrome/Edge/Brave/Chromium/Vivaldi 的 Login Data）。')
  }
  const keyCache = new Map()
  const entries = []
  const failures = []

  for (const installation of available) {
    let key = keyCache.get(installation.id)
    if (key === undefined) {
      const password = await readSafeStoragePassword({ installation, execFileImpl, platform })
      key = chromiumSafeStorageKey(password)
      keyCache.set(installation.id, key)
    }
    for (const profile of installation.profiles) {
      let rows = []
      try {
        rows = await readLoginRows({ dbPath: profile.loginDb, execFileImpl, sqliteBinary })
      } catch (error) {
        failures.push({ browser: installation.label, profile: profile.name, reason: error instanceof Error ? error.message : String(error) })
        continue
      }
      for (const row of rows) {
        if (entries.length >= limit) break
        const origin = row.origin
        if (!/^https?:\/\//i.test(origin)) continue
        const decrypted = decryptChromiumValue(Buffer.from(row.encHex, 'hex'), key, { origin })
        if (!decrypted.ok) {
          failures.push({
            browser: installation.label,
            profile: profile.name,
            origin,
            username: row.username,
            reason: decrypted.reason === 'app_bound_unsupported'
              ? '这条记录是最新的 App-Bound 加密（v20），本插件不支持'
              : '解密失败（可能该条记录不属于这个钥匙串口令）'
          })
          continue
        }
        let host = ''
        try {
          host = new URL(origin).hostname.replace(/^www\./, '')
        } catch {
          host = ''
        }
        entries.push({
          platform: derivePlatform(origin),
          label: host !== '' ? host : derivePlatform(origin),
          url: origin,
          username: row.username,
          password: decrypted.value,
          note: `来自 ${installation.label} · ${profile.name}`,
          totp: '',
          source: `chromium:${installation.id}`
        })
      }
    }
  }
  return { entries, failures, installations: available.map((item) => ({ id: item.id, label: item.label, profiles: item.profiles.map((profile) => profile.name) })) }
}

/** 只扫描、不解密：给控制台显示「能导入哪些浏览器/多少个条目」。 */
export async function scanChromium({ homeDir = homedir(), platform = process.platform, localAppData = process.env.LOCALAPPDATA, browsers = null, execFileImpl = execFile, sqliteBinary = 'sqlite3' } = {}) {
  const installations = findInstallations({ homeDir, platform, localAppData, browsers })
  const details = []
  let total = 0
  for (const installation of installations) {
    if (!installation.available) {
      details.push({ id: installation.id, label: installation.label, available: false, profiles: [], count: 0 })
      continue
    }
    let count = 0
    for (const profile of installation.profiles) {
      try {
        const rows = await readLoginRows({ dbPath: profile.loginDb, execFileImpl, sqliteBinary })
        count += rows.length
      } catch {
        /* 单个 profile 读失败不影响整体扫描 */
      }
    }
    total += count
    details.push({ id: installation.id, label: installation.label, available: true, profiles: installation.profiles.map((profile) => profile.name), count })
  }
  return { installations: details, total }
}
