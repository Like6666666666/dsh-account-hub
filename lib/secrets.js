/**
 * 凭据仓库：账户密码 / API Key / 2FA 密钥 / 领取到的 token 的唯一存放处。
 *
 * 两种后端，按优先级自动选择：
 *  1. **DSH credentials 记录**（正常情况）：调用宿主提供的加密凭据服务，
 *     记录 key 为 `dsh-account-hub/vault`，payload 形如 `{ map: { [accountId]: {...} } }`；
 *  2. **回退加密文件**（没有 credentials 服务时，例如单测或独立运行）：
 *     `secrets.enc` 是 AES-256-GCM 密文，密钥在 `secrets.key`（0600，32 字节随机）。
 *
 * 无论哪种后端，明文只存在于宿主进程内存，不写进 state.json、不进模型上下文。
 * @module dsh-account-hub/secrets
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { openJson, sealJson } from './crypto.js'

export const VAULT_RECORD_KEY = 'dsh-account-hub/vault'
/** 允许写进仓库的字段，避免插件被当成任意数据仓库。 */
export const SECRET_FIELDS = ['password', 'apiKey', 'token', 'totp', 'recovery', 'note']
const MAX_FIELD_LENGTH = 8192

function sanitizeEntry(value) {
  const out = {}
  if (value === null || typeof value !== 'object') return out
  for (const field of SECRET_FIELDS) {
    const raw = value[field]
    if (typeof raw === 'string' && raw !== '') out[field] = raw.slice(0, MAX_FIELD_LENGTH)
  }
  return out
}

function isEmpty(entry) {
  return entry === undefined || entry === null || Object.keys(entry).length === 0
}

export class SecretStore {
  /**
   * @param {object} options
   * @param {object} [options.credentials] - ctx.credentials；有则优先使用
   * @param {string} [options.file] - 回退加密文件路径（secrets.enc 的位置）
   * @param {object} [options.logger]
   * @param {string} [options.recordKey]
   */
  constructor({ credentials = null, file = null, logger = null, recordKey = VAULT_RECORD_KEY } = {}) {
    this.credentials = credentials ?? null
    this.file = file
    this.logger = logger
    this.recordKey = recordKey
    this.map = {}
    this.loaded = false
    this.pending = Promise.resolve()
    this.error = null
    this.lastWriteAt = null
  }

  get mode() {
    return this.credentials !== null ? 'credentials' : 'file'
  }

  keyPath() {
    return this.file === null ? null : `${this.file}.key`
  }

  readKey() {
    const path = this.keyPath()
    if (path === null) throw new Error('未配置文件模式的密钥路径')
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, randomBytes(32).toString('hex'), { mode: 0o600 })
      try {
        chmodSync(path, 0o600)
      } catch {
        /* Windows */
      }
    }
    const hex = readFileSync(path, 'utf8').trim()
    if (!/^[a-f0-9]{64}$/.test(hex)) throw new Error('凭据密钥文件损坏（secrets.key 不是 64 位十六进制）')
    return Buffer.from(hex, 'hex')
  }

  async load() {
    if (this.loaded) return this.map
    this.error = null
    try {
      if (this.credentials !== null) {
        const record = await this.credentials.readRecord(this.recordKey)
        this.map = sanitizeMap(record?.payload?.map)
      } else if (this.file !== null && existsSync(this.file)) {
        this.map = sanitizeMap(openJson(readFileSync(this.file, 'utf8'), this.readKey()).map)
      } else {
        this.map = {}
      }
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error)
      this.map = {}
      if (this.logger?.warn !== undefined) this.logger.warn('failed to load credential vault:', this.error)
    }
    this.loaded = true
    return this.map
  }

  size() {
    return Object.keys(this.map).length
  }

  ids() {
    return Object.keys(this.map)
  }

  has(id) {
    return !isEmpty(this.map[id])
  }

  fields(id) {
    return Object.keys(this.map[id] ?? {})
  }

  /** 取一条记录（副本）；没有返回 null。 */
  get(id) {
    const entry = this.map[id]
    if (isEmpty(entry)) return null
    return { ...entry }
  }

  /** 只取某个字段的明文；没有返回 ''。 */
  field(id, field) {
    return this.map[id]?.[field] ?? ''
  }

  /** 合并写入（空字符串 = 删除该字段）。 */
  async set(id, patch) {
    if (typeof id !== 'string' || id === '') throw new Error('缺少账户 id')
    const next = { ...(this.map[id] ?? {}) }
    for (const field of SECRET_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(patch ?? {}, field)) continue
      const value = patch[field]
      if (value === null || value === undefined || value === '') {
        delete next[field]
      } else if (typeof value === 'string') {
        next[field] = value.slice(0, MAX_FIELD_LENGTH)
      } else {
        throw new Error(`字段 ${field} 必须是字符串`)
      }
    }
    if (isEmpty(next)) delete this.map[id]
    else this.map[id] = next
    await this.flush()
    return this.get(id)
  }

  async remove(id) {
    if (this.map[id] === undefined) return false
    delete this.map[id]
    await this.flush()
    return true
  }

  async clear() {
    this.map = {}
    await this.flush()
  }

  /** 整表导出（调用方必须自己保证不外传；控制台导出功能会二次确认）。 */
  snapshot() {
    const out = {}
    for (const [id, entry] of Object.entries(this.map)) out[id] = { ...entry }
    return out
  }

  /** 写回后端。串行执行，避免并发写互相覆盖。 */
  async flush() {
    this.pending = this.pending.then(async () => {
      const snapshot = { map: this.map, updatedAt: Date.now() }
      if (this.credentials !== null) {
        await this.credentials.modifyRecord(this.recordKey, async () => ({ kind: 'grant', payload: snapshot }))
      } else if (this.file !== null) {
        const key = this.readKey()
        mkdirSync(dirname(this.file), { recursive: true })
        const tmp = `${this.file}.tmp-${process.pid}`
        writeFileSync(tmp, sealJson(snapshot, key), { mode: 0o600 })
        renameSync(tmp, this.file)
        try {
          chmodSync(this.file, 0o600)
        } catch {
          /* Windows */
        }
      }
      this.lastWriteAt = snapshot.updatedAt
    })
    return this.pending
  }
}

function sanitizeMap(value) {
  const out = {}
  if (value === null || typeof value !== 'object') return out
  for (const [id, entry] of Object.entries(value)) {
    if (typeof id !== 'string' || id === '') continue
    const clean = sanitizeEntry(entry)
    if (!isEmpty(clean)) out[id] = clean
  }
  return out
}

/** 测试/独立运行用：不落盘的纯内存仓库。 */
export class MemorySecretStore extends SecretStore {
  constructor(seed = {}) {
    super({ credentials: null, file: null })
    this.map = sanitizeMap(seed)
    this.loaded = true
  }

  async flush() {
    return undefined
  }
}

export function secretsFilePath(dataDir) {
  return join(dataDir, 'secrets.enc')
}
