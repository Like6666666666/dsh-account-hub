/**
 * 密码学小工具：随机 id、常量时间比较、遮罩、Chromium 密码库解密、AES-GCM 封装。
 *
 * 说明：这里所有秘密都只在宿主进程内存里处理，网络层永远拿不到明文密码
 * （测试用 `encryptChromiumValue` 构造自己的夹具，不会读取任何真实浏览器数据）。
 * @module dsh-account-hub/crypto
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  pbkdf2Sync,
  randomBytes,
  scryptSync,
  timingSafeEqual
} from 'node:crypto'

/** Chromium 在 macOS 上传给钥匙串的 Safe Storage 口令，派生密钥时使用的固定盐。 */
export const CHROMIUM_SALT = 'saltysalt'
/** macOS 上 Chrome/Edge/Brave 的 PBKDF2 迭代次数（Linux 老版本是 1）。 */
export const CHROMIUM_ITERATIONS = [1003, 1]

export function randomToken(bytes = 24) {
  return randomBytes(bytes).toString('hex')
}

/** 账户/规则 id：与内容无关、可安全暴露给模型和 URL。 */
export function randomId(prefix = '') {
  const body = randomBytes(8).toString('hex')
  return prefix === '' ? body : `${prefix}_${body}`
}

export function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex')
}

export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''))
  const right = Buffer.from(String(b ?? ''))
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/**
 * 展示用遮罩：保留首尾少量字符，其余打码。
 * 短于 8 位的值只显示长度，避免泄露太多。
 */
export function maskSecret(value) {
  const text = String(value ?? '')
  if (text === '') return ''
  if (text.length < 8) return '•'.repeat(Math.max(3, text.length))
  const head = text.slice(0, 3)
  const tail = text.slice(-2)
  return `${head}${'•'.repeat(Math.min(12, Math.max(3, text.length - 5)))}${tail}`
}

/** 不泄露内容的一致性指纹，用于判断“这条记录是否还是同一个密码”。 */
export function secretFingerprint(value) {
  const text = String(value ?? '')
  if (text === '') return ''
  return `sha256:${sha256Hex(text).slice(0, 12)}`
}

/** 密码强度粗评：0-4，只用于控制台提示，不参与任何安全判定。 */
export function passwordStrength(value) {
  const text = String(value ?? '')
  if (text === '') return { score: 0, label: '空' }
  let score = 0
  if (text.length >= 8) score += 1
  if (text.length >= 12) score += 1
  if (text.length >= 16) score += 1
  if (/[a-z]/.test(text) && /[A-Z]/.test(text)) score += 1
  if (/\d/.test(text) && /[^A-Za-z0-9]/.test(text)) score += 1
  if (/^[a-z]+$/i.test(text) && text.length < 10) score = Math.min(score, 1)
  const labels = ['很弱', '弱', '一般', '较强', '很强']
  return { score: Math.min(4, score), label: labels[Math.min(4, score)] }
}

/**
 * 由钥匙串里的 Safe Storage 口令派生 Chromium 的 AES-128-CBC 密钥。
 * @param {string} password - `security find-generic-password -w -s "Chrome Safe Storage"` 读到的口令
 * @param {number} [iterations]
 */
export function chromiumSafeStorageKey(password, iterations = 1003) {
  return pbkdf2Sync(Buffer.from(String(password), 'utf8'), Buffer.from(CHROMIUM_SALT), iterations, 16, 'sha1')
}

function stripDomainBinding(plain, origin) {
  if (typeof origin !== 'string' || origin === '' || plain.length <= 32) return plain
  const hash = createHash('sha256').update(origin, 'utf8').digest()
  if (plain.subarray(0, 32).equals(hash)) return plain.subarray(32)
  return plain
}

/**
 * 解密 Chromium 的 `encrypted_value`（v10/v11）。
 *
 * 返回 `{ ok: true, value }` 或 `{ ok: false, reason }`：
 *  - `unknown_version`：前缀不是 v10/v11，通常是平台不同；
 *  - `app_bound_unsupported`：v20（Windows 上的 App-Bound 加密），本插件不处理；
 *  - `decrypt_failed`：密钥不对（Common: 用户拒绝了钥匙串授权）或数据损坏。
 */
export function decryptChromiumValue(encrypted, key, { origin = '', iterations = 1003 } = {}) {
  const buffer = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted ?? [])
  if (buffer.length <= 3) return { ok: false, reason: 'too_short' }
  const version = buffer.subarray(0, 3).toString('latin1')
  if (version === 'v20') return { ok: false, reason: 'app_bound_unsupported' }
  if (version !== 'v10' && version !== 'v11') return { ok: false, reason: 'unknown_version' }
  if (key === undefined || key === null) return { ok: false, reason: 'no_key' }
  const iv = Buffer.alloc(16, 0x20)
  const payload = buffer.subarray(3)
  const candidateKeys = []
  if (Buffer.isBuffer(key)) {
    candidateKeys.push(key)
  } else {
    for (const round of Array.isArray(iterations) ? iterations : [iterations]) {
      candidateKeys.push(chromiumSafeStorageKey(key, round))
    }
  }
  for (const candidate of candidateKeys) {
    try {
      const decipher = createDecipheriv('aes-128-cbc', candidate, iv)
      const plain = Buffer.concat([decipher.update(payload), decipher.final()])
      const value = stripDomainBinding(plain, origin).toString('utf8')
      if (value === '' || value.includes('\uFFFD')) continue
      return { ok: true, value }
    } catch {
      /* 换下一个候选密钥 */
    }
  }
  return { ok: false, reason: 'decrypt_failed' }
}

/** 仅供测试/自测：按 Chromium 的格式加密一段明文。 */
export function encryptChromiumValue(value, key, { origin = '', version = 'v10' } = {}) {
  const iv = Buffer.alloc(16, 0x20)
  const cipher = createCipheriv('aes-128-cbc', key, iv)
  const prefix = typeof origin === 'string' && origin !== ''
    ? createHash('sha256').update(origin, 'utf8').digest()
    : Buffer.alloc(0)
  const body = Buffer.concat([prefix, Buffer.from(String(value), 'utf8')])
  return Buffer.concat([Buffer.from(version, 'latin1'), cipher.update(body), cipher.final()])
}

/** 本地加密文件用的 scrypt 派生（仅在 DSH credentials 不可用时作为回退）。 */
export function deriveFileKey(passphrase, salt, { length = 32, cost = 16384 } = {}) {
  return scryptSync(Buffer.from(String(passphrase), 'utf8'), Buffer.from(String(salt), 'utf8'), length, {
    N: cost,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  })
}

/** AES-256-GCM 封装 JSON：`v1.<iv>.<tag>.<ciphertext>`（全部 base64url）。 */
export function sealJson(value, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const plain = Buffer.from(JSON.stringify(value), 'utf8')
  const body = Buffer.concat([cipher.update(plain), cipher.final()])
  const tag = cipher.getAuthTag()
  return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${body.toString('base64url')}`
}

/** 解开 `sealJson` 的输出；密钥不对或数据被改动时抛错。 */
export function openJson(sealed, key) {
  const parts = String(sealed ?? '').split('.')
  if (parts.length !== 4 || parts[0] !== 'v1') throw new Error('加密数据格式不正确')
  const [, ivPart, tagPart, bodyPart] = parts
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64url'))
  decipher.setAuthTag(Buffer.from(tagPart, 'base64url'))
  const plain = Buffer.concat([decipher.update(Buffer.from(bodyPart, 'base64url')), decipher.final()])
  return JSON.parse(plain.toString('utf8'))
}
