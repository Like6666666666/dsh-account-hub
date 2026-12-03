/**
 * 注册给模型使用的 12 个工具，统一以 `account_` 开头。
 *
 * 安全约定：
 *  - 所有列表/详情返回的都是遮罩值，明文只有 `account_reveal` 能取，且受
 *    插件配置 `allowAgentReveal` 控制（默认 false）；
 *  - 删除、导入、导出明文都需要 `confirm: true`；
 *  - 工具只描述"做什么"，不把密码写进 description，避免训练/日志侧泄露。
 * @module dsh-account-hub/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { ConfirmationRequiredError, NotFoundError, RevealDeniedError, ValidationError } from './errors.js'
import { availableSources, collectEntries, mergeEntries, scanSource } from './importers/index.js'
import { listProviders } from './providers.js'

const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [
    {
      type: 'text',
      text: typeof value?.text === 'string' ? value.text : JSON.stringify(value, null, 2)
    }
  ]
}

function ok(text, data = {}) {
  return { ok: true, text, ...data }
}

function fail(code, text, extra = {}) {
  return { ok: false, code, text, ...extra }
}

function guard(run) {
  return async (args) => {
    try {
      return await run(args ?? {})
    } catch (error) {
      if (error instanceof RevealDeniedError) return fail('reveal_denied', `${error.message}\n提示：请让用户在控制台里点「复制密码」。`)
      if (error instanceof ConfirmationRequiredError) return fail('confirm_required', `${error.message}\n提示：这是危险操作，需要用户明确同意后带 confirm=true 再调用。`)
      if (error instanceof ValidationError) return fail('invalid_input', error.message)
      if (error instanceof NotFoundError) return fail('not_found', error.message)
      return fail('error', error instanceof Error ? error.message : String(error))
    }
  }
}

function accountLine(account, index) {
  const status = account.loginState === 'ok' ? '✅' : account.loginState === 'error' ? '❌' : account.loginState === 'warning' ? '⚠️' : account.loginState === 'saved' ? '🔒' : '·'
  const bits = [`${status} ${account.platform}`, account.label || '(无标签)', account.username || '(无用户名)']
  if (account.hasPassword) bits.push(`密码 ${account.passwordMask}`)
  if (account.hasApiKey) bits.push(`Key ${account.apiKeyMask}`)
  if (account.hasTotp) bits.push('2FA')
  if (account.status?.message) bits.push(account.status.message)
  return `${index === undefined ? '-' : `${index}.`} ${bits.filter(Boolean).join(' · ')}\n   id: ${account.id}`
}

const PROVIDER_VALUES = () => listProviders().map((item) => item.id)

/**
 * 工具工厂。
 * @param {object} deps
 * @param {object} deps.accounts - AccountService
 * @param {object} deps.claims - ClaimEngine
 * @param {object} deps.stateStore
 * @param {{allowAgentReveal?:boolean, importEnabled?:boolean}} deps.config
 * @param {Function} deps.getConsole - 返回 ConsoleServer.info()
 * @param {Function} deps.openExternal - 打开本机浏览器
 * @param {Function} [deps.notify]
 */
export function createAccountTools({ accounts, claims, stateStore, config, getConsole, openExternal, notify }) {
  const tools = []

  /* ---------------------------------------------------------------- 1 状态总览 */

  tools.push(defineTool({
    name: 'account_status',
    description:
      'Inspect the account hub: how many accounts are stored, how many have passwords / API keys, per-account login state counts, claim tasks and their next run, the console URL, and whether the agent is allowed to read plaintext passwords. Call this first when the user asks about their accounts, model accounts, or free-token claiming.',
    parameters: {},
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '查看账户中枢状态', kind: 'other' }),
    execute: guard(async () => {
      const stats = accounts.stats()
      const lines = []
      lines.push(`账户 ${stats.total} 个：密码 ${stats.withPassword} · API Key ${stats.withApiKey} · 2FA ${stats.withTotp}`)
      lines.push(`状态：正常 ${stats.byState.ok ?? 0} · 告警 ${stats.byState.warning ?? 0} · 异常 ${stats.byState.error ?? 0} · 仅存密码 ${stats.byState.saved ?? 0} · 未探测 ${stats.byState.unknown ?? 0}`)
      if (stats.platforms.length > 0) {
        lines.push(`平台分布：${stats.platforms.slice(0, 12).map((item) => `${item.platform}×${item.count}`).join('、')}`)
      }
      const claimSummary = claims.summary()
      lines.push(`领取任务：${claimSummary.total} 条（启用 ${claimSummary.enabled} 条）${config.claimEnabled === false ? ' · 定时领取已被配置关闭' : ''}`)
      if (claimSummary.nextRunAt !== null) lines.push(`下次领取：${new Date(claimSummary.nextRunAt).toISOString()}`)
      if (claimSummary.lastClaimSummary !== null) {
        const last = claimSummary.lastClaimSummary
        lines.push(`最近一次领取：${last.name} → ${last.ok ? '成功' : '失败'}（${last.message}）`)
      }
      lines.push(`明文策略：${accounts.allowAgentReveal ? '允许模型读取（allowAgentReveal = true）' : '禁止模型读取，只有控制台能复制'}`)
      const console = getConsole()
      if (console.running) {
        lines.push(`控制台：${console.urls?.loopback ?? ''}${console.urls?.lanEnabled === true && console.urls?.lan?.[0] ? `（局域网 ${console.urls.lan[0]}）` : ''}`)
      } else {
        lines.push(`控制台未启动${console.error ? `：${console.error}` : ''}`)
      }
      return ok(lines.join('\n'), {
        stats,
        claims: claimSummary,
        console,
        policy: { allowAgentReveal: accounts.allowAgentReveal },
        providers: listProviders().map((item) => item.id)
      })
    })
  }))

  /* ---------------------------------------------------------------- 2 账户列表 */

  tools.push(defineTool({
    name: 'account_list',
    description:
      'List stored accounts (masked: never returns passwords). Filter by free-text query, platform, tag, or login state (ok / warning / error / saved / empty / unknown). Use this to find an account id before calling other account_* tools.',
    parameters: {
      query: { type: 'string', description: '搜索平台/标签/用户名/网址/备注' },
      platform: { type: 'string', description: '只看某个平台（模糊匹配）' },
      tag: { type: 'string', description: '只看带某个标签的账户' },
      state: { type: 'string', enum: ['ok', 'warning', 'error', 'saved', 'empty', 'unknown'], description: '登录/可用状态' },
      limit: { type: 'number', description: '最多返回多少条（默认 50，最大 200）' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '查看账户列表', kind: 'other' }),
    execute: guard(async (args) => {
      const result = accounts.list({
        q: args.query ?? '',
        platform: args.platform ?? '',
        tag: args.tag ?? '',
        state: args.state ?? '',
        limit: args.limit ?? 50
      })
      if (result.total === 0) return ok('没有匹配的账户。', { accounts: [], total: 0 })
      const lines = result.accounts.map((account, index) => accountLine(account, index + 1))
      lines.push('', `共 ${result.total} 个${result.truncated ? `，这里只列前 ${result.accounts.length} 个` : ''}。`)
      return ok(lines.join('\n'), { accounts: result.accounts, total: result.total, truncated: result.truncated })
    })
  }))

  /* ---------------------------------------------------------------- 3 账户详情 */

  tools.push(defineTool({
    name: 'account_get',
    description:
      'Read one account by id, label, username or platform: masked password/API key preview is included, plaintext is not. Also returns its last probe result and login state.',
    parameters: {
      account: { type: 'string', required: true, description: '账户 id，或标签名/用户名/平台名' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '查看账户详情', kind: 'other' }),
    execute: guard(async (args) => {
      const account = accounts.resolve(args.account)
      const detail = accounts.get(account.id)
      const lines = [
        `${detail.label || detail.platform}（${detail.platform}）`,
        `用户名：${detail.username || '(空)'}`,
        `网址：${detail.url || '(空)'}`,
        `密码：${detail.hasPassword ? `${detail.passwordMask}（强度 ${detail.passwordStrength?.label ?? '?'}）` : '未保存'}`,
        `API Key：${detail.hasApiKey ? detail.apiKeyMask : '未保存'}`,
        `2FA：${detail.hasTotp ? '已保存密钥' : '无'}`,
        `状态：${detail.loginState}${detail.status?.message ? ` · ${detail.status.message}` : ''}`,
        `最后探测：${detail.status?.checkedAt === null ? '从未' : new Date(detail.status.checkedAt).toISOString()}`,
        `标签：${detail.tags.join('、') || '(无)'}`,
        detail.note ? `备注：${detail.note}` : '',
        `id: ${detail.id}`
      ].filter(Boolean)
      return ok(lines.join('\n'), { account: detail })
    })
  }))

  /* ---------------------------------------------------------------- 4 保存账户 */

  tools.push(defineTool({
    name: 'account_save',
    description:
      'Create or update an account (platform, URL, username, password, API key, 2FA secret, tags, note, probe provider). Omit a secret field to keep it unchanged; pass an empty string to clear it. When creating, the same platform + username pair is rejected as a duplicate.',
    parameters: {
      id: { type: 'string', description: '要更新的账户 id；省略则新建' },
      platform: { type: 'string', description: '平台，例如 OpenAI / GitHub / 阿里云' },
      label: { type: 'string', description: '标签，例如 主账号 / 工作' },
      url: { type: 'string', description: '登录网址' },
      username: { type: 'string', description: '用户名或邮箱' },
      password: { type: 'string', description: '密码；不传表示不改，传空字符串表示清空' },
      apiKey: { type: 'string', description: 'API Key；不传表示不改，传空字符串表示清空' },
      totp: { type: 'string', description: '2FA/TOTP 密钥；不传表示不改' },
      tags: { type: 'string', description: '标签，逗号分隔' },
      note: { type: 'string', description: '备注' },
      provider: { type: 'string', description: `状态探测方式：${PROVIDER_VALUES().join(' / ')}；不传则按平台自动判断` }
    },
    output: OUTPUT,
    presentCall: (args) => ({ card: 'generic', title: args.id ? '更新账户' : '新增账户', kind: 'other' }),
    execute: guard(async (args) => {
      const input = {}
      if (typeof args.id === 'string' && args.id.trim() !== '') input.id = args.id.trim()
      for (const key of ['platform', 'label', 'url', 'username', 'note', 'provider']) {
        if (typeof args[key] === 'string') input[key] = args[key]
      }
      if (typeof args.tags === 'string') input.tags = args.tags.split(',').map((tag) => tag.trim()).filter(Boolean)
      for (const key of ['password', 'apiKey', 'totp']) {
        if (args[key] !== undefined) input[key] = args[key] === '' ? null : args[key]
      }
      const account = await accounts.save(input)
      const verb = input.id === undefined ? '已新增' : '已更新'
      return ok(`${verb}：${account.label || account.platform}（${account.username || '无用户名'}）\nid: ${account.id}`, { account })
    })
  }))

  /* ---------------------------------------------------------------- 5 删除账户 */

  tools.push(defineTool({
    name: 'account_delete',
    description:
      'Permanently delete one account together with its stored password / API key. Requires confirm=true and should only be called after the user explicitly agrees.',
    parameters: {
      account: { type: 'string', required: true, description: '账户 id，或标签名/用户名' },
      confirm: { type: 'boolean', description: '必须为 true；用户明确同意后才传' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '删除账户', kind: 'other' }),
    execute: guard(async (args) => {
      if (args.confirm !== true) throw new ConfirmationRequiredError('删除账户需要 confirm: true')
      const account = accounts.resolve(args.account)
      const removed = await accounts.remove(account.id, { actor: 'agent' })
      return ok(`已删除：${removed.label || removed.id}`, { removed })
    })
  }))

  /* ---------------------------------------------------------------- 6 读取明文 */

  tools.push(defineTool({
    name: 'account_reveal',
    description:
      'Return the plaintext of one stored secret field (password / apiKey / token / totp) for a named account. Only works when the plugin config allowAgentReveal is true and the user asked for it; every call is audit-logged. When it is disabled, tell the user to copy the value from the console instead.',
    parameters: {
      account: { type: 'string', required: true, description: '账户 id，或标签名/用户名' },
      field: { type: 'string', enum: ['password', 'apiKey', 'token', 'totp', 'recovery'], description: '要读取的字段，默认 password' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '读取明文凭据', kind: 'other' }),
    execute: guard(async (args) => {
      const account = accounts.resolve(args.account)
      const field = args.field ?? 'password'
      const revealed = accounts.reveal(account.id, field, { actor: 'agent', ip: 'agent' })
      return ok(`${revealed.label} 的 ${field}：\n${revealed.value}\n\n（这次读取已写入审计日志）`, { field: revealed.field, value: revealed.value, id: revealed.id })
    })
  }))

  /* ---------------------------------------------------------------- 7 状态探测 */

  tools.push(defineTool({
    name: 'account_check',
    description:
      'Probe one account (or all key-bearing accounts) with a read-only request to its provider (model list / balance endpoint) and record the result. Reports key validity, rate limit, balance and available model count. Never sends anything but the stored key to the provider official domain.',
    parameters: {
      account: { type: 'string', description: '账户 id 或标签名；省略并设 all=true 则批量探测' },
      all: { type: 'boolean', description: '批量探测所有带 Key 的账户' },
      limit: { type: 'number', description: '批量探测上限（默认 20）' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '探测账户状态', kind: 'other' }),
    execute: guard(async (args) => {
      if (args.all === true) {
        const results = await accounts.checkAll({ limit: args.limit ?? 20 })
        if (results.length === 0) return ok('没有可探测的账户（需要先保存 API Key）。', { results: [] })
        const lines = results.map((item) => `${item.ok ? '✅' : item.state === 'warning' ? '⚠️' : '❌'} ${item.label || item.id} · ${item.message}`)
        return ok(lines.join('\n'), { results })
      }
      if (typeof args.account !== 'string' || args.account.trim() === '') {
        throw new ValidationError('请给出 account，或传 all: true')
      }
      const account = accounts.resolve(args.account)
      const result = await accounts.check(account.id)
      return ok(`${result.ok ? '✅' : result.state === 'warning' ? '⚠️' : '❌'} ${account.label || account.platform}：${result.message}`, { result })
    })
  }))

  /* ---------------------------------------------------------------- 8 导入 */

  tools.push(defineTool({
    name: 'account_import',
    description:
      'Import credentials from a local source. action=scan lists what is available without reading secrets (chromium: installed browsers + entry counts; keychain: stored internet password entries). action=run reads and stores them, which needs confirm=true. source=csv accepts CSV text exported by Chrome/Safari/iOS/Firefox/Bitwarden (the only path that works for phone password stores). Data never leaves this machine.',
    parameters: {
      action: { type: 'string', required: true, enum: ['scan', 'run'], description: 'scan = 只看有什么；run = 真正导入' },
      source: { type: 'string', required: true, enum: ['csv', 'chromium', 'keychain'], description: '导入来源' },
      text: { type: 'string', description: 'source=csv 时必填：CSV 全文' },
      browsers: { type: 'string', description: 'source=chromium 时可选：浏览器 id，逗号分隔（chrome,edge,brave,chromium,vivaldi）' },
      items: { type: 'string', description: 'source=keychain 时必填：scan 返回条目的 id，逗号分隔' },
      dryRun: { type: 'boolean', description: '只预览会新增多少条，不写库' },
      confirm: { type: 'boolean', description: 'run 且非 dryRun 时必须为 true' }
    },
    output: OUTPUT,
    presentCall: (args) => ({ card: 'generic', title: args.action === 'scan' ? '扫描可导入密码' : '导入密码', kind: 'other' }),
    execute: guard(async (args) => {
      const source = String(args.source ?? '')
      if (!availableSources().some((item) => item.id === source)) {
        throw new ValidationError(`当前系统支持的来源：${availableSources().map((item) => item.id).join('、')}`)
      }
      if (args.action === 'scan') {
        const scanned = await scanSource(source)
        const lines = [scanned.source === 'chromium'
          ? `本机浏览器密码库：共 ${scanned.total} 条`
          : `钥匙串互联网密码：共 ${scanned.total} 条${scanned.truncated ? '（已截断）' : ''}`]
        for (const item of scanned.items.slice(0, 20)) {
          lines.push(`- ${item.label}${item.count === undefined ? '' : ` · ${item.count} 条`}${item.selectable === false ? '（不可用）' : ''}`)
        }
        if (scanned.hint) lines.push(scanned.hint)
        return ok(lines.join('\n'), { scanned })
      }
      if (args.confirm !== true && args.dryRun !== true) {
        throw new ConfirmationRequiredError('导入会把密码写入本机凭据仓库，需要 confirm=true')
      }
      const payload = {}
      if (source === 'csv') {
        if (typeof args.text !== 'string' || args.text.trim() === '') throw new ValidationError('source=csv 需要 text（CSV 全文）')
        payload.text = args.text
      }
      if (source === 'chromium' && typeof args.browsers === 'string' && args.browsers.trim() !== '') {
        payload.browsers = args.browsers.split(',').map((item) => item.trim()).filter(Boolean)
      }
      if (source === 'keychain') {
        if (typeof args.items !== 'string' || args.items.trim() === '') throw new ValidationError('source=keychain 需要 items（scan 返回的 id 列表）')
        const ids = args.items.split(',').map((item) => item.trim()).filter(Boolean)
        const scanned = await scanSource('keychain')
        const byId = new Map(scanned.items.map((item) => [item.id, item]))
        const picked = ids.map((id) => byId.get(id)).filter(Boolean)
        if (picked.length === 0) throw new ValidationError('items 里的 id 都不在钥匙串列表里，请先 action=scan')
        payload.items = picked.map((item) => ({ server: item.server, account: item.account, protocol: item.protocol, url: item.url }))
      }
      const collected = await collectEntries(source, payload)
      const merged = await mergeEntries(accounts, collected.entries, {
        dryRun: args.dryRun === true,
        sourceLabel: source,
        actor: 'agent'
      })
      return ok(`${merged.summary}${collected.failures.length > 0 ? `\n读取失败 ${collected.failures.length} 条。` : ''}`, {
        merged,
        failures: collected.failures,
        meta: collected.meta
      })
    })
  }))

  /* ---------------------------------------------------------------- 9 领取任务 */

  tools.push(defineTool({
    name: 'account_claims',
    description:
      'Manage scheduled free-quota / token claim tasks. action=list shows tasks, schedules and the last result. action=save creates or updates a task: an HTTP request template (placeholders {apiKey} {token} {username} {url}; password/TOTP are intentionally not supported), a success check (JSON field + accepted values), an optional token extraction path that is stored back into the account, and a schedule (daily HH:mm / every N hours / manual). Tasks saved by the agent stay paused until the user enables them in the console. action=run executes now and needs confirm=true; action=toggle enables or pauses; action=delete needs confirm=true.',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'save', 'run', 'toggle', 'delete'], description: '要执行的操作' },
      id: { type: 'string', description: '任务 id（run/toggle/delete 必填；save 时表示更新）' },
      name: { type: 'string', description: '任务名' },
      account: { type: 'string', description: '用哪个账户的凭据（id 或标签名）' },
      method: { type: 'string', enum: ['GET', 'POST', 'PUT'], description: '请求方法，默认 POST' },
      url: { type: 'string', description: '领取接口地址，可用占位符' },
      headers: { type: 'string', description: '请求头 JSON 字符串，例如 {"authorization":"Bearer {apiKey}"}' },
      body: { type: 'string', description: '请求体，可用占位符' },
      successField: { type: 'string', description: '成功判定用的 JSON 字段，例如 code' },
      okValues: { type: 'string', description: '成功值，逗号分隔，例如 0,200' },
      tokenPath: { type: 'string', description: '要抽取的 token 字段路径，例如 data.token' },
      tokenTarget: { type: 'string', enum: ['token', 'apiKey'], description: '抽到的 token 存到账户哪个字段' },
      scheduleMode: { type: 'string', enum: ['daily', 'interval', 'manual'], description: '调度方式' },
      scheduleTime: { type: 'string', description: 'daily：HH:mm；interval：小时数' },
      enabled: { type: 'boolean', description: '是否启用' },
      confirm: { type: 'boolean', description: 'run 与 delete 时必须为 true（执行会真正发出带凭据的请求）' }
    },
    output: OUTPUT,
    presentCall: (args) => ({ card: 'generic', title: '领取任务', kind: 'other' }),
    execute: guard(async (args) => {
      const action = args.action ?? 'list'
      if (action === 'list') {
        const list = claims.list()
        if (list.length === 0) return ok('还没有领取任务。', { claims: [], summary: claims.summary() })
        const lines = list.map((claim) => {
          const last = claim.lastResult?.at === undefined ? '未执行' : `${claim.lastResult.ok ? '✅' : '❌'} ${claim.lastResult.message}`
          return `- ${claim.name}${claim.enabled ? '' : '（已暂停）'} · ${claim.accountLabel} · ${claim.scheduleText} · ${last}\n  id: ${claim.id}`
        })
        return ok(lines.join('\n'), { claims: list, summary: claims.summary() })
      }
      if (action === 'run') {
        if (args.confirm !== true) throw new ConfirmationRequiredError('执行领取任务会真正发出带凭据的请求，需要 confirm=true')
        const result = await claims.runNow(String(args.id ?? ''), { actor: 'agent' })
        return ok(`${result.ok ? '✅' : '❌'} ${result.name ?? ''}：${result.message}${result.stored ? `（已保存到 ${result.stored}）` : ''}`, { result })
      }
      if (action === 'toggle') {
        if (args.enabled !== false) {
          throw new ValidationError('启用领取任务只能在控制台里由你本人操作；这里只能暂停任务')
        }
        const claim = claims.setEnabled(String(args.id ?? ''), false)
        return ok(`任务「${claim.name}」已${claim.enabled ? '启用' : '暂停'}`, { claim })
      }
      if (action === 'delete') {
        if (args.confirm !== true) throw new ConfirmationRequiredError('删除领取任务需要 confirm=true')
        const removed = claims.remove(String(args.id ?? ''))
        return ok(`已删除任务：${removed.name}`, { removed })
      }
      // save
      let headers = {}
      if (typeof args.headers === 'string' && args.headers.trim() !== '') {
        try {
          headers = JSON.parse(args.headers)
        } catch {
          throw new ValidationError('headers 不是合法 JSON')
        }
      }
      const mode = args.scheduleMode ?? 'daily'
      const timeRaw = typeof args.scheduleTime === 'string' ? args.scheduleTime.trim() : ''
      const claim = claims.save({
        id: typeof args.id === 'string' && args.id !== '' ? args.id : undefined,
        name: args.name,
        accountId: args.account,
        request: {
          method: args.method ?? 'POST',
          url: args.url,
          headers,
          body: args.body ?? ''
        },
        success: {
          statusField: args.successField ?? '',
          okValues: typeof args.okValues === 'string' ? args.okValues.split(',').map((item) => item.trim()).filter(Boolean) : []
        },
        extract: {
          tokenPath: args.tokenPath ?? '',
          target: args.tokenTarget ?? 'token'
        },
        schedule: mode === 'interval'
          ? { mode, hours: Number(timeRaw) || 24 }
          : mode === 'manual'
            ? { mode }
            : { mode, time: timeRaw === '' ? '09:00' : timeRaw },
        enabled: args.enabled
      }, { actor: 'agent' })
      let host = '未填写'
      try {
        host = new URL(claim.request.url).host
      } catch {
        host = '地址不合法'
      }
      const stateText = claim.enabled ? '已启用' : '已暂停（模型保存的任务默认不启用，请在控制台确认后再开启）'
      return ok(`任务已保存：${claim.name}（${claim.scheduleText}）\n目标主机：${host}\n定时执行：${stateText}\nid: ${claim.id}`, { claim })
    })
  }))

  /* ---------------------------------------------------------------- 10 控制台 */

  tools.push(defineTool({
    name: 'account_console',
    description:
      'Return the local console URL (and a QR code link for phones) where the user can view masked accounts, copy passwords, run imports and edit claim tasks. Also reports whether LAN access is enabled. Optionally opens the console in the default browser.',
    parameters: {
      open: { type: 'boolean', description: 'true = 同时在本机浏览器打开' },
      phone: { type: 'boolean', description: 'true = 额外返回局域网/手机地址' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '打开账户中枢控制台', kind: 'other' }),
    execute: guard(async (args) => {
      const console = getConsole()
      if (!console.running) return fail('console_offline', `控制台没有启动${console.error ? `：${console.error}` : ''}`)
      const lines = [`电脑打开：${console.urls.loopback}`]
      if (console.urls.lanEnabled && console.urls.lan.length > 0) {
        lines.push(`手机打开（同一局域网）：${console.urls.lan[0]}`)
      } else if (args.phone === true) {
        lines.push('手机访问没有开启：插件默认只监听 127.0.0.1。要让手机访问，请在配置里设置 host: 0.0.0.0，并注意这是明文 HTTP。')
      }
      lines.push('提示：控制台里点「复制密码」不会把密码发到对话框；只有开启 allowAgentReveal 后模型才能读到明文。')
      let opened = false
      if (args.open === true) {
        await openExternal(console.urls.loopback)
        opened = true
      }
      return ok(lines.join('\n'), { console, opened })
    })
  }))

  /* ---------------------------------------------------------------- 11 导出 */

  tools.push(defineTool({
    name: 'account_export',
    description:
      'Export all accounts for backup or migration. Default export is masked (no passwords). includeSecrets=true returns plaintext and therefore requires allowAgentReveal plus user consent, and is audit-logged.',
    parameters: {
      includeSecrets: { type: 'boolean', description: 'true = 含明文密码（需要 allowAgentReveal）' },
      confirm: { type: 'boolean', description: '含明文时必须为 true' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '导出账户', kind: 'other' }),
    execute: guard(async (args) => {
      const includeSecrets = args.includeSecrets === true
      if (includeSecrets && args.confirm !== true) throw new ConfirmationRequiredError('导出明文需要 confirm=true')
      const data = accounts.exportData({ includeSecrets, actor: 'agent' })
      const summary = includeSecrets
        ? `已导出 ${data.length} 条（含明文密码）。请提醒用户妥善保存。`
        : `已导出 ${data.length} 条（不含密码，只有遮罩与状态）。`
      return ok(summary, { count: data.length, includeSecrets, accounts: data })
    })
  }))

  /* ---------------------------------------------------------------- 12 日志 */

  tools.push(defineTool({
    name: 'account_logs',
    description:
      'Read the account hub audit / run log: which secrets were revealed (and by whom), imports, probes, claim results and settings changes. Use it to answer "who read my password" or "did the daily claim run".',
    parameters: {
      kind: { type: 'string', enum: ['audit', 'run'], description: 'audit = 敏感操作；run = 探测/领取结果' },
      limit: { type: 'number', description: '最多返回多少条（默认 30）' }
    },
    output: OUTPUT,
    presentCall: () => ({ card: 'generic', title: '查看审计日志', kind: 'other' }),
    execute: guard(async (args) => {
      const logs = accounts.logs({ kind: args.kind ?? '', limit: args.limit ?? 30 })
      if (logs.length === 0) return ok('还没有日志。', { logs: [] })
      const lines = logs.map((log) => {
        const when = new Date(log.at).toISOString().slice(5, 16).replace('T', ' ')
        const who = log.label || log.name || log.accountId || ''
        return `${when} · ${log.kind === 'audit' ? '审计' : '运行'} · ${log.action ?? ''}${who ? ` · ${who}` : ''}${log.field ? ` · ${log.field}` : ''}${log.actor ? ` · ${log.actor}` : ''}${log.message ? ` · ${log.message}` : ''}`
      })
      return ok(lines.join('\n'), { logs })
    })
  }))

  return tools
}
