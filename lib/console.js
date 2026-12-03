/**
 * 本机控制台：一个小型 HTTP 服务 + 单页界面，用来管理账户、导入密码、配置领取任务。
 *
 * 安全模型（比普通面板更严，因为这里有密码）：
 *  - 默认只监听 127.0.0.1；只有配置里显式写 `host: 0.0.0.0` 才会开放局域网；
 *  - 访问令牌 48 位十六进制，`/t/<token>/` 换成 HttpOnly + SameSite=Strict 的 Cookie；
 *  - 所有写操作要求 JSON + `x-ah-console: 1` 头（CSRF 防护）；
 *  - 读取明文密码必须 `confirm: true`，并写入 audit 日志（带来源 IP）；
 *  - 同一 IP 连续 10 次令牌错误锁 60 秒；
 *  - 响应带 CSP / nosniff / no-referrer / frame-ancestors none。
 * @module dsh-account-hub/console
 */

import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ConfirmationRequiredError, NotFoundError, RevealDeniedError, ValidationError } from './errors.js'
import { consoleUrls } from './net.js'
import { listProviders } from './providers.js'
import { qrSvg } from './qr.js'
import * as defaultImporters from './importers/index.js'
import { safeEqual } from './crypto.js'

const WEB_ROOT = new URL('./web/', import.meta.url)
const MAX_BODY_BYTES = 4 * 1024 * 1024
const COOKIE_NAME = 'ah_console'
const CSRF_HEADER = 'x-ah-console'
const MAX_FAILURES = 10
const LOCKOUT_MS = 60_000

function readAsset(name) {
  return readFileSync(fileURLToPath(new URL(name, WEB_ROOT)))
}

function parseCookies(header) {
  const out = {}
  if (typeof header !== 'string' || header === '') return out
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index <= 0) continue
    out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return out
}

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(data)
  })
  res.end(data)
}

function sendText(res, status, text, headers = {}) {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers })
  res.end(text)
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(html)
  })
  res.end(html)
}

function securityHeaders() {
  return {
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY'
  }
}

async function readJsonBody(req) {
  const type = String(req.headers['content-type'] ?? '')
  if (!type.includes('application/json')) throw new ValidationError('请求必须是 application/json')
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ValidationError('请求体过大')
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  try {
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new ValidationError('请求体必须是 JSON 对象')
    return value
  } catch (error) {
    if (error instanceof ValidationError) throw error
    throw new ValidationError('请求体不是合法 JSON')
  }
}

function errorResponse(error) {
  if (error instanceof ValidationError) {
    return { status: 400, body: { ok: false, code: 'invalid_input', message: error.message } }
  }
  if (error instanceof NotFoundError) {
    return { status: 404, body: { ok: false, code: 'not_found', message: error.message } }
  }
  if (error instanceof RevealDeniedError) {
    return { status: 403, body: { ok: false, code: 'reveal_denied', message: error.message } }
  }
  if (error instanceof ConfirmationRequiredError) {
    return { status: 409, body: { ok: false, code: 'confirm_required', message: error.message } }
  }
  return {
    status: 500,
    body: { ok: false, code: 'internal_error', message: error instanceof Error ? error.message : String(error) }
  }
}

export class ConsoleServer {
  constructor({
    host,
    port,
    stateStore,
    accounts,
    claims,
    secrets,
    config,
    logger,
    version,
    importers = defaultImporters,
    platform = process.platform
  }) {
    this.requestedHost = host
    this.requestedPort = port
    this.stateStore = stateStore
    this.accounts = accounts
    this.claims = claims
    this.secrets = secrets
    this.config = config
    this.logger = logger
    this.version = version
    this.importers = importers
    this.platform = platform
    this.server = null
    this.port = null
    this.startError = null
    this.startPromise = null
    this.assets = {}
    this.failures = new Map()
  }

  loadAssets() {
    if (this.assets.index !== undefined) return
    this.assets.index = readAsset('index.html')
    this.assets.css = readAsset('app.css')
    this.assets.js = readAsset('app.js')
    try {
      this.assets.icon = readFileSync(new URL('../icon.svg', import.meta.url))
    } catch {
      this.assets.icon = Buffer.from('')
    }
  }

  token() {
    return this.stateStore.get().console.token
  }

  urls() {
    if (this.port === null) return null
    return consoleUrls(this.port, this.token(), { host: this.requestedHost })
  }

  info() {
    const urls = this.urls()
    return {
      running: this.server !== null,
      port: this.port,
      host: this.requestedHost,
      lanEnabled: urls?.lanEnabled === true,
      urls,
      error: this.startError
    }
  }

  async start() {
    if (this.startPromise !== null) return this.startPromise
    this.startPromise = this.startInternal()
    return this.startPromise
  }

  async startInternal() {
    this.loadAssets()
    const base = Number(this.requestedPort)
    const attempts = base === 0 ? [0] : Array.from({ length: 10 }, (_, index) => base + index)
    let lastError = null
    for (const port of attempts) {
      const server = createServer((req, res) => {
        void this.handle(req, res)
      })
      try {
        await new Promise((resolve, reject) => {
          const onError = (error) => {
            server.off('listening', onListening)
            reject(error)
          }
          const onListening = () => {
            server.off('error', onError)
            resolve()
          }
          server.once('error', onError)
          server.once('listening', onListening)
          server.listen(port, this.requestedHost)
        })
        server.on('error', (error) => {
          if (this.logger?.warn !== undefined) this.logger.warn('console server error:', error)
        })
        this.server = server
        this.port = server.address().port
        this.startError = null
        if (this.logger?.info !== undefined) {
          this.logger.info(`account hub console listening on http://${this.requestedHost}:${this.port}`)
        }
        return this.info()
      } catch (error) {
        lastError = error
        try {
          server.close()
        } catch {
          /* ignore */
        }
        if (error?.code !== 'EADDRINUSE') break
      }
    }
    this.startError = lastError instanceof Error ? lastError.message : String(lastError)
    if (this.logger?.warn !== undefined) this.logger.warn('console server failed to start:', this.startError)
    return this.info()
  }

  async stop() {
    const server = this.server
    this.server = null
    this.port = null
    if (server === null) return
    await new Promise((resolve) => {
      try {
        server.closeAllConnections?.()
        server.close(() => resolve())
      } catch {
        resolve()
      }
    })
  }

  clientIp(req) {
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded !== '') return forwarded.split(',')[0].trim()
    return req.socket?.remoteAddress ?? ''
  }

  isAuthorized(req) {
    const expected = this.token()
    const url = new URL(req.url ?? '/', 'http://localhost')
    const queryToken = url.searchParams.get('t')
    const cookies = parseCookies(req.headers.cookie)
    const authorization = String(req.headers.authorization ?? '')
    const bearer = authorization.toLowerCase().startsWith('bearer ') ? authorization.slice(7).trim() : ''
    for (const candidate of [queryToken, cookies[COOKIE_NAME], bearer]) {
      if (typeof candidate === 'string' && candidate !== '' && safeEqual(candidate, expected)) return true
    }
    return false
  }

  isLockedOut(ip) {
    const record = this.failures.get(ip)
    if (record === undefined) return false
    if (record.until > Date.now()) return true
    if (record.until !== 0) this.failures.delete(ip)
    return false
  }

  recordFailure(ip) {
    const record = this.failures.get(ip) ?? { count: 0, until: 0 }
    record.count += 1
    if (record.count >= MAX_FAILURES) {
      record.until = Date.now() + LOCKOUT_MS
      record.count = 0
    }
    this.failures.set(ip, record)
  }

  unauthorizedPage() {
    return `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>需要访问令牌</title>
<body style="font:15px/1.6 -apple-system,system-ui,sans-serif;padding:48px;max-width:640px;margin:auto;color:#1d1d1f">
<h2>需要控制台访问令牌</h2>
<p>请使用插件启动时输出的完整链接（形如 <code>http://127.0.0.1:37521/t/&lt;令牌&gt;/</code>）打开控制台。</p>
<p>令牌只保存在本机状态文件里（0600 权限）。在对话里说「打开账户中枢控制台」也可以拿到链接和二维码。</p>
</body></html>`
  }

  async handle(req, res) {
    for (const [key, value] of Object.entries(securityHeaders())) res.setHeader(key, value)
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const method = String(req.method ?? 'GET').toUpperCase()
    const ip = this.clientIp(req)

    try {
      if (path === '/health') {
        sendJson(res, 200, { ok: true, name: 'dsh-account-hub', version: this.version })
        return
      }

      if (path.startsWith('/t/')) {
        const token = path.slice(3).replace(/\/+$/, '')
        if (this.isLockedOut(ip)) {
          sendHtml(res, 429, this.unauthorizedPage())
          return
        }
        if (!safeEqual(token, this.token())) {
          this.recordFailure(ip)
          sendHtml(res, 401, this.unauthorizedPage())
          return
        }
        res.setHeader('set-cookie', `${COOKIE_NAME}=${this.token()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800`)
        res.writeHead(302, { location: '/', 'cache-control': 'no-store' })
        res.end()
        return
      }

      if (path === '/api/session') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, code: 'method_not_allowed' })
          return
        }
        if (this.isLockedOut(ip)) {
          sendJson(res, 429, { ok: false, code: 'locked', message: '尝试次数过多，请等 1 分钟' })
          return
        }
        const body = await readJsonBody(req)
        if (!safeEqual(String(body.token ?? ''), this.token())) {
          this.recordFailure(ip)
          sendJson(res, 401, { ok: false, code: 'invalid_token', message: '令牌不正确' })
          return
        }
        res.setHeader('set-cookie', `${COOKIE_NAME}=${this.token()}; Path=/; HttpOnly; SameSite=Strict; Max-Age=28800`)
        sendJson(res, 200, { ok: true })
        return
      }

      if (path === '/' || path === '/index.html') {
        if (!this.isAuthorized(req)) {
          sendHtml(res, 401, this.unauthorizedPage())
          return
        }
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': this.assets.index.length
        })
        res.end(this.assets.index)
        return
      }

      if (path === '/app.css' || path === '/app.js' || path === '/icon.svg') {
        if (!this.isAuthorized(req)) {
          sendText(res, 401, 'unauthorized')
          return
        }
        const body = path === '/app.css' ? this.assets.css : path === '/app.js' ? this.assets.js : this.assets.icon
        const type = path === '/app.css' ? 'text/css; charset=utf-8' : path === '/app.js' ? 'text/javascript; charset=utf-8' : 'image/svg+xml'
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': body.length })
        res.end(body)
        return
      }

      if (path.startsWith('/api/')) {
        if (!this.isAuthorized(req)) {
          sendJson(res, 401, { ok: false, code: 'unauthorized', message: '需要控制台令牌' })
          return
        }
        if (method !== 'GET' && String(req.headers[CSRF_HEADER] ?? '') !== '1') {
          sendJson(res, 403, { ok: false, code: 'csrf', message: `写操作需要 ${CSRF_HEADER}: 1 请求头` })
          return
        }
        await this.handleApi(req, res, path, method, url, ip)
        return
      }

      sendJson(res, 404, { ok: false, code: 'not_found', message: `没有这个路径：${path}` })
    } catch (error) {
      const mapped = errorResponse(error)
      try {
        sendJson(res, mapped.status, mapped.body)
      } catch {
        /* 响应已经发出 */
      }
    }
  }

  async handleApi(req, res, path, method, url, ip) {
    // GET
    if (method === 'GET') {
      if (path === '/api/overview') {
        sendJson(res, 200, this.overview())
        return
      }
      if (path === '/api/logs') {
        const kind = url.searchParams.get('kind') ?? ''
        const limit = Number(url.searchParams.get('limit') ?? 100)
        sendJson(res, 200, { ok: true, logs: this.accounts.logs({ kind, limit }) })
        return
      }
      if (path === '/api/console') {
        sendJson(res, 200, { ok: true, ...this.consoleInfo() })
        return
      }
      if (path === '/api/providers') {
        sendJson(res, 200, { ok: true, providers: listProviders() })
        return
      }
      sendJson(res, 404, { ok: false, code: 'not_found', message: `没有这个接口：${path}` })
      return
    }

    // POST
    const body = await readJsonBody(req)

    if (path === '/api/accounts') {
      const action = String(body.action ?? 'save')
      if (action === 'save') {
        const account = await this.accounts.save(body.account ?? {})
        sendJson(res, 200, { ok: true, account })
        return
      }
      if (action === 'delete') {
        if (body.confirm !== true) throw new ConfirmationRequiredError('删除账户需要 confirm: true')
        const id = String(body.id ?? '')
        const removed = await this.accounts.remove(id, { actor: 'console' })
        sendJson(res, 200, { ok: true, removed })
        return
      }
      throw new ValidationError(`未知 action：${action}`)
    }

    const revealMatch = /^\/api\/accounts\/([^/]+)\/reveal$/.exec(path)
    if (revealMatch !== null && method === 'POST') {
      if (body.confirm !== true) throw new ConfirmationRequiredError('读取明文密码需要 confirm: true（这是防止误触的一道闸）')
      const id = decodeURIComponent(revealMatch[1])
      const field = String(body.field ?? 'password')
      const revealed = this.accounts.reveal(id, field, { actor: 'console', ip })
      sendJson(res, 200, { ok: true, ...revealed })
      return
    }

    if (path === '/api/probe') {
      if (body.all === true) {
        const results = await this.accounts.checkAll({ limit: Number(body.limit ?? 50), onlyWithKey: body.onlyWithKey !== false })
        sendJson(res, 200, { ok: true, results })
        return
      }
      const id = String(body.id ?? '')
      if (id === '') throw new ValidationError('请给出账户 id，或传 all: true')
      const result = await this.accounts.check(id)
      sendJson(res, 200, { ok: true, result })
      return
    }

    if (path === '/api/import/sources') {
      sendJson(res, 200, { ok: true, sources: this.importers.availableSources(this.platform) })
      return
    }

    if (path === '/api/import/scan') {
      const source = String(body.source ?? '')
      const result = await this.importers.scanSource(source, { platform: this.platform })
      sendJson(res, 200, { ok: true, ...result })
      return
    }

    if (path === '/api/import/csv/preview') {
      const text = String(body.text ?? '')
      if (text.trim() === '') throw new ValidationError('先把 CSV 内容粘进来')
      const parsed = this.importers.parseCredentialCsv(text)
      sendJson(res, 200, {
        ok: true,
        format: parsed.format,
        total: parsed.total,
        entries: parsed.entries.map((entry) => ({ ...entry, password: entry.password === '' ? '' : '已读取' })),
        skipped: parsed.skipped
      })
      return
    }

    if (path === '/api/import/run') {
      const source = String(body.source ?? '')
      const payload = body.payload ?? {}
      const dryRun = body.dryRun === true
      if (body.confirm !== true && dryRun !== true) {
        throw new ConfirmationRequiredError('导入会把密码写入本机凭据仓库，需要 confirm: true')
      }
      const collected = await this.importers.collectEntries(source, payload, { platform: this.platform })
      const merged = await this.importers.mergeEntries(this.accounts, collected.entries, {
        dryRun,
        sourceLabel: source,
        actor: 'console'
      })
      this.accounts.audit({ action: dryRun ? 'import_preview' : 'import', source, created: merged.created.length, ip })
      sendJson(res, 200, { ok: true, ...merged, failures: collected.failures, meta: collected.meta })
      return
    }

    if (path === '/api/claims') {
      const action = String(body.action ?? 'list')
      if (action === 'list') {
        sendJson(res, 200, { ok: true, claims: this.claims.list(), summary: this.claims.summary() })
        return
      }
      if (action === 'save') {
        const claim = this.claims.save(body.claim ?? {})
        sendJson(res, 200, { ok: true, claim })
        return
      }
      if (action === 'delete') {
        if (body.confirm !== true) throw new ConfirmationRequiredError('删除领取任务需要 confirm: true')
        sendJson(res, 200, { ok: true, removed: this.claims.remove(String(body.id ?? '')) })
        return
      }
      if (action === 'toggle') {
        sendJson(res, 200, { ok: true, claim: this.claims.setEnabled(String(body.id ?? ''), body.enabled !== false) })
        return
      }
      if (action === 'run') {
        const result = await this.claims.runNow(String(body.id ?? ''), { actor: 'console' })
        sendJson(res, 200, { ok: true, result })
        return
      }
      throw new ValidationError(`未知 action：${action}`)
    }

    if (path === '/api/settings') {
      const patch = body.settings ?? {}
      const settings = this.stateStore.update((state) => {
        if (typeof patch.allowAgentReveal === 'boolean') state.settings.allowAgentReveal = patch.allowAgentReveal
        if (typeof patch.claimEnabled === 'boolean') state.settings.claimEnabled = patch.claimEnabled
        if (typeof patch.notifications === 'boolean') state.settings.notifications = patch.notifications
        if (Number.isFinite(patch.autoLockMinutes) && patch.autoLockMinutes >= 0) {
          state.settings.autoLockMinutes = Math.min(240, Math.round(patch.autoLockMinutes))
        }
        return { ...state.settings }
      })
      this.accounts.audit({ action: 'settings', actor: 'console', ip, keys: Object.keys(patch) })
      sendJson(res, 200, { ok: true, settings })
      return
    }

    if (path === '/api/export') {
      const includeSecrets = body.includeSecrets === true
      if (includeSecrets && body.confirm !== true) throw new ConfirmationRequiredError('导出明文需要 confirm: true')
      const data = this.accounts.exportData({ includeSecrets, actor: 'console' })
      sendJson(res, 200, { ok: true, includeSecrets, exportedAt: Date.now(), accounts: data })
      return
    }

    if (path === '/api/console/rotate-token') {
      if (body.confirm !== true) throw new ConfirmationRequiredError('轮换令牌需要 confirm: true')
      this.stateStore.rotateConsoleToken()
      this.accounts.audit({ action: 'rotate_token', actor: 'console', ip })
      sendJson(res, 200, { ok: true, ...this.consoleInfo() })
      return
    }

    sendJson(res, 404, { ok: false, code: 'not_found', message: `没有这个接口：${path}` })
  }

  consoleInfo() {
    const urls = this.urls()
    if (urls === null) return { running: false }
    return {
      running: true,
      port: this.port,
      host: this.requestedHost,
      urls,
      qrSvg: qrSvg(urls.lan[0] ?? urls.loopback)
    }
  }

  overview() {
    const state = this.stateStore.get()
    const stats = this.accounts.stats()
    return {
      ok: true,
      version: this.version,
      generatedAt: Date.now(),
      stats,
      accounts: this.accounts.accounts
        .slice()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((account) => this.accounts.masked(account)),
      claims: this.claims.list(),
      claimSummary: this.claims.summary(),
      providers: listProviders(),
      importSources: this.importers.availableSources(this.platform),
      settings: { ...state.settings, consoleTokenRotatedAt: state.console.rotatedAt },
      policy: {
        allowAgentReveal: state.settings.allowAgentReveal,
        vaultMode: this.secrets?.mode ?? 'unknown',
        host: this.requestedHost,
        lanEnabled: this.urls()?.lanEnabled === true
      },
      console: { port: this.port, host: this.requestedHost },
      logs: this.accounts.logs({ limit: 40 })
    }
  }
}
