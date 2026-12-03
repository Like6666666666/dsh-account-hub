/**
 * 账户中枢控制台前端（无构建、无依赖）。
 *
 * 约定：
 *  - 所有写请求都带 `x-ah-console: 1` 头与 JSON body（服务端据此做 CSRF 防护）；
 *  - 明文密码只在「复制」这一下出现，不进 localStorage、不写日志、不留在 DOM 里；
 *  - 任何错误都走 toast，不弹 alert（避免钓鱼感）。
 */

const $ = (selector) => document.querySelector(selector)
const $$ = (selector) => Array.from(document.querySelectorAll(selector))

const state = {
  overview: null,
  tab: 'accounts',
  query: '',
  filter: '',
  logsKind: '',
  importSource: '',
  lastActivity: Date.now()
}

/* ---------------------------------------------------------------- 基础工具 */

async function api(path, body, method = 'POST') {
  const options = { method, headers: { 'x-ah-console': '1' } }
  if (body !== undefined) {
    options.headers['content-type'] = 'application/json'
    options.body = JSON.stringify(body)
  }
  const response = await fetch(path, options)
  let data = null
  try {
    data = await response.json()
  } catch {
    throw new Error(`服务端返回了非 JSON 响应（HTTP ${response.status}）`)
  }
  if (!response.ok || data?.ok === false) throw new Error(data?.message ?? `请求失败（HTTP ${response.status}）`)
  return data
}

let toastTimer = null
function toast(message, isError = false) {
  const el = $('#toast')
  el.textContent = message
  el.classList.toggle('error', isError === true)
  el.classList.remove('hidden')
  if (toastTimer !== null) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => el.classList.add('hidden'), isError === true ? 6000 : 3200)
}

function esc(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

function fmtTime(epoch) {
  if (!Number.isFinite(epoch) || epoch === null) return '从未'
  const date = new Date(epoch)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function relTime(epoch) {
  if (!Number.isFinite(epoch) || epoch === null) return '从未'
  const delta = Date.now() - epoch
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  return `${Math.floor(delta / 86_400_000)} 天前`
}

function initials(account) {
  const source = account.platform || account.label || '?'
  return esc(source.trim().slice(0, 2) || '?')
}

const STATE_LABEL = { ok: '正常', warning: '告警', error: '异常', saved: '仅存密码', empty: '空', unknown: '未探测' }
const STATE_CLASS = { ok: 'ok', warning: 'warning', error: 'error', saved: 'saved', empty: '', unknown: '' }

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const area = document.createElement('textarea')
    area.value = text
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    document.body.appendChild(area)
    area.select()
    let ok = false
    try {
      ok = document.execCommand('copy')
    } catch {
      ok = false
    }
    area.remove()
    return ok
  }
}

function download(filename, text, type = 'application/json') {
  const blob = new Blob([text], { type })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

/* ---------------------------------------------------------------- 加载与渲染 */

async function load({ quiet = false } = {}) {
  try {
    const data = await api('/api/overview', undefined, 'GET')
    state.overview = data
    renderAll()
    if (!quiet) toast('已刷新')
  } catch (error) {
    toast(error.message, true)
  }
}

function renderAll() {
  if (state.overview === null) return
  renderHeader()
  renderAccounts()
  renderImportCards()
  renderClaims()
  renderSettings()
  renderLogs()
}

function renderHeader() {
  const { stats, policy, settings, version } = state.overview
  $('#count-accounts').textContent = String(stats.total)
  $('#count-claims').textContent = String(state.overview.claims.length)
  const vaultLabel = policy.vaultMode === 'credentials' ? 'DSH credentials' : policy.vaultMode === 'file' ? '本地加密文件' : '未知'
  $('#chip-vault').textContent = `凭据仓库：${vaultLabel}`
  $('#chip-vault').classList.add('on')
  const lanChip = $('#chip-lan')
  lanChip.textContent = policy.lanEnabled ? '局域网：已开放' : '局域网：关闭'
  lanChip.classList.toggle('on', policy.lanEnabled)
  $('#subtitle').textContent = `${stats.total} 个账户 · 密码 ${stats.withPassword} · API Key ${stats.withApiKey} · 领取任务 ${state.overview.claims.length} · v${version}${policy.allowAgentReveal ? ' · ⚠️ 允许模型读明文' : ''}`
  if (Number.isFinite(settings.autoLockMinutes) && settings.autoLockMinutes > 0) {
    scheduleAutoLock(settings.autoLockMinutes)
  }
}

function filteredAccounts() {
  const items = state.overview?.accounts ?? []
  const query = state.query.trim().toLowerCase()
  return items.filter((account) => {
    if (state.filter !== '' && account.loginState !== state.filter) return false
    if (query === '') return true
    const haystack = `${account.platform} ${account.label} ${account.username} ${account.url} ${account.note} ${account.tags.join(' ')}`.toLowerCase()
    return haystack.includes(query)
  })
}

function accountRow(account) {
  const badge = `<span class="badge ${STATE_CLASS[account.loginState] ?? ''}">${STATE_LABEL[account.loginState] ?? account.loginState}</span>`
  const statusText = account.status?.checkedAt === null || account.status?.checkedAt === undefined
    ? '未探测'
    : `${relTime(account.status.checkedAt)} · ${esc(account.status.message || '')}`
  const url = account.url === ''
    ? ''
    : `<a href="${esc(account.url)}" target="_blank" rel="noreferrer noopener">${esc(account.parsedUrl.host || account.url)}</a>`
  const passwordLine = account.hasPassword
    ? `<span class="password" data-pw="${esc(account.id)}">${esc(account.passwordMask)}</span>`
    : '<span class="password">没有密码</span>'
  return `<article class="account" data-id="${esc(account.id)}">
    <div class="avatar">${initials(account)}</div>
    <div class="acc-main">
      <div class="acc-title">
        <b>${esc(account.label || account.platform)}</b>
        ${badge}
        ${account.hasApiKey ? '<span class="badge">API Key</span>' : ''}
        ${account.hasTotp ? '<span class="badge">2FA</span>' : ''}
        ${account.tags.map((tag) => `<span class="badge">${esc(tag)}</span>`).join('')}
      </div>
      <div class="acc-meta">
        <span>${esc(account.platform)}</span>
        <span>${esc(account.username || '无用户名')}</span>
        ${url}
        <span>${passwordLine}</span>
        <span>${esc(statusText)}</span>
      </div>
    </div>
    <div class="acc-actions">
      <button class="btn mini" data-act="probe">探测</button>
      ${account.hasPassword ? '<button class="btn mini" data-act="copy-password">复制密码</button>' : ''}
      ${account.hasApiKey ? '<button class="btn mini" data-act="copy-apikey">复制 Key</button>' : ''}
      <button class="btn mini" data-act="edit">编辑</button>
      <button class="btn mini danger" data-act="delete">删除</button>
    </div>
  </article>`
}

function renderAccounts() {
  const items = filteredAccounts()
  const list = $('#accounts-list')
  list.innerHTML = items.map(accountRow).join('')
  $('#accounts-empty').classList.toggle('hidden', items.length > 0)
  if (items.length === 0 && (state.overview?.accounts.length ?? 0) > 0) {
    $('#accounts-empty').textContent = '没有匹配的账户。'
    $('#accounts-empty').classList.remove('hidden')
  }
}

function renderImportCards() {
  const container = $('#import-cards')
  if (container.dataset.rendered === '1') return
  const sources = state.overview?.importSources ?? []
  container.innerHTML = sources.map((source) => `<article class="card">
    <h3>${esc(source.label)}</h3>
    <p>${esc(source.description)}</p>
    <div class="row"><button class="btn" data-import="${esc(source.id)}">打开</button></div>
  </article>`).join('') + `<article class="card">
    <h3>iPhone / Android 上的密码</h3>
    <p>插件跑在电脑上，读不到手机里的钥匙串。请用系统自带导出：
    iPhone「设置 → 密码 → 导出全部密码」，Android「Google 密码管理工具 → 导出密码」，
    再把得到的 CSV 贴到上面「密码文件（CSV 粘贴）」里。</p>
  </article>`
  container.dataset.rendered = '1'
}

function claimCard(claim) {
  const result = claim.lastResult ?? {}
  const resultLine = result.at === undefined
    ? '还没执行过'
    : `${result.ok ? '✅' : '❌'} ${relTime(result.at)} · ${esc(result.message ?? '')}`
  return `<article class="card" data-claim="${esc(claim.id)}">
    <div class="acc-title">
      <b>${esc(claim.name)}</b>
      <span class="badge ${claim.enabled ? 'ok' : ''}">${claim.enabled ? '启用' : '已暂停'}</span>
      <span class="badge">${esc(claim.scheduleText)}</span>
      <span class="badge">${esc(claim.accountLabel)}</span>
    </div>
    <p>${esc(claim.request.method)} ${esc(claim.request.url)}</p>
    <p>${resultLine}</p>
    <p>${claim.nextRunAt === null ? '没有安排下次执行' : `下次：${fmtTime(claim.nextRunAt)}`}${claim.extract.tokenPath === '' ? '' : ` · 抽取 token：${esc(claim.extract.tokenPath)} → ${esc(claim.extract.target)}`}</p>
    <div class="row">
      <button class="btn mini" data-claim-act="run">立即执行</button>
      <button class="btn mini" data-claim-act="toggle">${claim.enabled ? '暂停' : '启用'}</button>
      <button class="btn mini" data-claim-act="edit">编辑</button>
      <button class="btn mini danger" data-claim-act="delete">删除</button>
    </div>
  </article>`
}

function renderClaims() {
  const claims = state.overview?.claims ?? []
  $('#claims-list').innerHTML = claims.map(claimCard).join('')
  $('#claims-empty').classList.toggle('hidden', claims.length > 0)
}

function renderSettings() {
  const settings = state.overview?.settings ?? {}
  $('#set-agent-reveal').checked = settings.allowAgentReveal === true
  $('#set-claims').checked = settings.claimEnabled !== false
  $('#set-notify').checked = settings.notifications !== false
  $('#set-autolock').value = String(settings.autoLockMinutes ?? 10)

  const info = $('#console-info')
  const port = state.overview?.console?.port
  const lan = state.overview?.policy?.lanEnabled === true
  info.innerHTML = `<div>本机端口：<code>${port ?? '未启动'}</code></div>
    <div>局域网：<b>${lan ? '已开放（密码会以明文 HTTP 传输，仅建议在可信网络使用）' : '关闭（只允许本机访问）'}</b></div>
    <div>令牌轮换：${fmtTime(settings.consoleTokenRotatedAt)}</div>
    <div class="hint">令牌在状态文件 console.token 里；轮换后旧链接立刻失效。</div>`
}

async function renderLogs() {
  if (state.tab !== 'logs' && $('#logs-list').dataset.loaded === '1') return
  try {
    const query = state.logsKind === '' ? '/api/logs?limit=150' : `/api/logs?limit=150&kind=${encodeURIComponent(state.logsKind)}`
    const data = await api(query, undefined, 'GET')
    const logs = data.logs ?? []
    $('#logs-list').innerHTML = logs.length === 0
      ? '<li><span></span><span></span><span class="hint">还没有日志。</span></li>'
      : logs.map((log) => {
        const detail = describeLog(log)
        return `<li><span class="when">${fmtTime(log.at)}</span><span class="tag ${esc(log.kind)}">${log.kind === 'audit' ? '敏感操作' : '运行'}</span><span>${esc(detail)}</span></li>`
      }).join('')
    $('#logs-list').dataset.loaded = '1'
  } catch (error) {
    toast(error.message, true)
  }
}

function describeLog(log) {
  const who = log.label || log.name || log.accountId || ''
  if (log.action === 'reveal') return `读取明文 ${log.field}${who ? ` · ${who}` : ''}${log.actor === 'agent' ? '（模型工具）' : ''}${log.ip ? ` · ${log.ip}` : ''}`
  if (log.action === 'import') return `导入密码 ${log.created ?? ''} 条（来源 ${log.source ?? '?'}）`
  if (log.action === 'import_preview') return `导入预览（未写入，来源 ${log.source ?? '?'}）`
  if (log.action === 'probe') return `探测 ${who || log.providerId} → ${log.state}（${log.message ?? ''}）`
  if (log.action === 'claim') return `领取 ${who} → ${log.ok ? '成功' : '失败'}（${log.message ?? ''}）${log.stored ? ` · 已存 ${log.stored}` : ''}`
  if (log.action === 'save_secret') return `保存了一个敏感字段${who ? ` · ${who}` : ''}`
  if (log.action === 'delete') return `删除账户 ${who}`
  if (log.action === 'settings') return `修改设置：${(log.keys ?? []).join('、')}`
  if (log.action === 'export') return `导出${log.includeSecrets ? '（含明文）' : ''} ${log.count ?? ''} 条`
  if (log.action === 'rotate_token') return '轮换控制台令牌'
  return `${log.action ?? '未知'} ${who}`.trim()
}

/* ---------------------------------------------------------------- 标签页 */

function switchTab(tab) {
  state.tab = tab
  $$('#tabs .tab').forEach((button) => button.classList.toggle('active', button.dataset.tab === tab))
  $$('.panel').forEach((panel) => panel.classList.toggle('active', panel.id === `tab-${tab}`))
  if (tab === 'logs') renderLogs()
}

/* ---------------------------------------------------------------- 账户操作 */

function findAccount(id) {
  return (state.overview?.accounts ?? []).find((item) => item.id === id) ?? null
}

function openAccountDialog(account) {
  $('#account-dialog-title').textContent = account === null ? '新增账户' : '编辑账户'
  $('#acc-id').value = account?.id ?? ''
  $('#acc-platform').value = account?.platform ?? ''
  $('#acc-label').value = account?.label ?? ''
  $('#acc-url').value = account?.url ?? ''
  $('#acc-username').value = account?.username ?? ''
  $('#acc-password').value = ''
  $('#acc-apikey').value = ''
  $('#acc-totp').value = ''
  $('#acc-tags').value = (account?.tags ?? []).join(',')
  $('#acc-note').value = account?.note ?? ''

  const select = $('#acc-provider')
  const providers = state.overview?.providers ?? []
  select.innerHTML = '<option value="">自动判断</option>' + providers
    .map((provider) => `<option value="${esc(provider.id)}">${esc(provider.label)}</option>`).join('') + '<option value="__none">不探测</option>'
  if (account === null) select.value = ''
  else select.value = account.provider ?? '__none'

  $('#acc-password').placeholder = account?.hasPassword ? `已保存 ${account.passwordMask}（留空不改）` : ''
  $('#acc-apikey').placeholder = account?.hasApiKey ? `已保存 ${account.apiKeyMask}（留空不改）` : ''
  $('#acc-totp').placeholder = account?.hasTotp ? '已保存（留空不改）' : ''
  $('#account-dialog').showModal()
}

function secretValue(input) {
  const value = input.value
  if (value === '') return undefined
  if (value === '-') return null
  return value
}

async function saveAccount() {
  const id = $('#acc-id').value.trim()
  const providerRaw = $('#acc-provider').value
  const payload = {
    platform: $('#acc-platform').value.trim(),
    label: $('#acc-label').value.trim(),
    url: $('#acc-url').value.trim(),
    username: $('#acc-username').value.trim(),
    tags: $('#acc-tags').value.split(',').map((tag) => tag.trim()).filter(Boolean),
    note: $('#acc-note').value
  }
  if (id !== '') payload.id = id
  if (providerRaw === '__none') payload.provider = null
  else if (providerRaw !== '') payload.provider = providerRaw
  const password = secretValue($('#acc-password'))
  const apiKey = secretValue($('#acc-apikey'))
  const totp = secretValue($('#acc-totp'))
  if (password !== undefined) payload.password = password
  if (apiKey !== undefined) payload.apiKey = apiKey
  if (totp !== undefined) payload.totp = totp

  const button = $('#acc-save')
  button.disabled = true
  try {
    await api('/api/accounts', { action: 'save', account: payload })
    $('#account-dialog').close()
    await load({ quiet: true })
    toast(id === '' ? '账户已创建' : '账户已更新')
  } catch (error) {
    toast(error.message, true)
  } finally {
    button.disabled = false
  }
}

async function deleteAccount(account) {
  if (!window.confirm(`删除「${account.label || account.platform}」？密码与 API Key 会一并删除，且不可恢复。`)) return
  try {
    await api('/api/accounts', { action: 'delete', id: account.id, confirm: true })
    await load({ quiet: true })
    toast('已删除')
  } catch (error) {
    toast(error.message, true)
  }
}

async function copySecret(account, field) {
  try {
    const data = await api(`/api/accounts/${encodeURIComponent(account.id)}/reveal`, { field, confirm: true })
    const ok = await copyText(data.value)
    toast(ok ? `已复制${field === 'password' ? '密码' : ' API Key'}，剪贴板会保留到你覆盖它` : '复制失败：浏览器不让写剪贴板', !ok)
  } catch (error) {
    toast(error.message, true)
  }
}

async function probeAccount(account) {
  try {
    const data = await api('/api/probe', { id: account.id })
    await load({ quiet: true })
    toast(`${account.label || account.platform}：${data.result.message}`, data.result.ok !== true)
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------------------------------------------------------- 领取任务 */

function findClaim(id) {
  return (state.overview?.claims ?? []).find((item) => item.id === id) ?? null
}

function openClaimDialog(claim) {
  $('#claim-dialog-title').textContent = claim === null ? '新增领取任务' : '编辑领取任务'
  $('#claim-id').value = claim?.id ?? ''
  $('#claim-name').value = claim?.name ?? ''
  const accounts = state.overview?.accounts ?? []
  $('#claim-account').innerHTML = accounts
    .map((account) => `<option value="${esc(account.id)}">${esc(account.label || account.platform)} · ${esc(account.username || account.platform)}</option>`)
    .join('')
  if (claim !== null) $('#claim-account').value = claim.accountId
  $('#claim-method').value = claim?.request?.method ?? 'POST'
  $('#claim-url').value = claim?.request?.url ?? ''
  $('#claim-headers').value = claim === null ? '' : JSON.stringify(claim.request.headers ?? {}, null, 0)
  $('#claim-body').value = claim?.request?.body ?? ''
  $('#claim-status-field').value = claim?.success?.statusField ?? ''
  $('#claim-ok-values').value = (claim?.success?.okValues ?? []).join(',')
  $('#claim-token-path').value = claim?.extract?.tokenPath ?? ''
  $('#claim-target').value = claim?.extract?.target ?? 'token'
  $('#claim-mode').value = claim?.schedule?.mode ?? 'daily'
  $('#claim-time').value = claim?.schedule?.mode === 'interval' ? String(claim.schedule.hours) : (claim?.schedule?.time ?? '09:00')
  $('#claim-dialog').showModal()
}

async function saveClaim() {
  let headers = {}
  const headerText = $('#claim-headers').value.trim()
  if (headerText !== '') {
    try {
      headers = JSON.parse(headerText)
    } catch {
      toast('请求头不是合法 JSON', true)
      return
    }
  }
  const mode = $('#claim-mode').value
  const timeRaw = $('#claim-time').value.trim()
  const claim = {
    name: $('#claim-name').value.trim(),
    accountId: $('#claim-account').value,
    request: {
      method: $('#claim-method').value,
      url: $('#claim-url').value.trim(),
      headers,
      body: $('#claim-body').value
    },
    success: {
      statusField: $('#claim-status-field').value.trim(),
      okValues: $('#claim-ok-values').value.split(',').map((item) => item.trim()).filter(Boolean)
    },
    extract: {
      tokenPath: $('#claim-token-path').value.trim(),
      target: $('#claim-target').value
    },
    schedule: mode === 'interval'
      ? { mode, hours: Number(timeRaw) || 24 }
      : { mode, time: timeRaw === '' ? '09:00' : timeRaw }
  }
  const id = $('#claim-id').value.trim()
  if (id !== '') claim.id = id
  try {
    await api('/api/claims', { action: 'save', claim })
    $('#claim-dialog').close()
    await load({ quiet: true })
    toast('领取任务已保存')
  } catch (error) {
    toast(error.message, true)
  }
}

async function claimAction(id, action, claim) {
  try {
    if (action === 'run') {
      toast('正在执行…')
      const data = await api('/api/claims', { action: 'run', id })
      await load({ quiet: true })
      toast(`${data.result.ok ? '✅' : '❌'} ${data.result.message}`, data.result.ok !== true)
      return
    }
    if (action === 'toggle') {
      await api('/api/claims', { action: 'toggle', id, enabled: !claim.enabled })
      await load({ quiet: true })
      return
    }
    if (action === 'delete') {
      if (!window.confirm('删除这个领取任务？')) return
      await api('/api/claims', { action: 'delete', id, confirm: true })
      await load({ quiet: true })
      toast('已删除')
    }
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------------------------------------------------------- 导入 */

function openImport(sourceId) {
  state.importSource = sourceId
  const box = $('#import-work')
  box.classList.remove('hidden')
  box.dataset.source = sourceId
  if (sourceId === 'csv') {
    box.innerHTML = `<h3>粘贴 CSV</h3>
      <p class="hint">Chrome/Edge「设置 → 密码 → 导出密码」、macOS 密码 App「文件 → 导出全部密码」、iPhone「设置 → 密码 → 导出全部密码」都能直接用。</p>
      <textarea id="csv-text" rows="8" placeholder="name,url,username,password,note&#10;GitHub,https://github.com,me@example.com,hunter2,工作账号"></textarea>
      <div class="row end">
        <button class="btn" id="csv-preview">预览</button>
        <button class="btn primary" id="csv-import">导入</button>
      </div>
      <div id="csv-result" class="hint"></div>`
    $('#csv-preview').addEventListener('click', () => runCsv(true))
    $('#csv-import').addEventListener('click', () => runCsv(false))
    return
  }
  box.innerHTML = `<h3>扫描中…</h3><p class="hint">正在读取本机元数据（不读密码）。</p>`
  void scanImport(sourceId)
}

async function runCsv(dryRun) {
  const text = $('#csv-text').value
  if (text.trim() === '') {
    toast('先把 CSV 内容粘进来', true)
    return
  }
  const result = $('#csv-result')
  try {
    if (dryRun) {
      const preview = await api('/api/import/csv/preview', { text })
      result.innerHTML = `识别为 <b>${esc(preview.format)}</b>，共 ${preview.total} 行，可导入 ${preview.entries.length} 条，跳过 ${preview.skipped.length} 行。
        <br>前几条：${preview.entries.slice(0, 5).map((entry) => esc(`${entry.platform} / ${entry.username || entry.url}`)).join('；')}`
      return
    }
    if (!window.confirm('把这些密码写入本机凭据仓库？')) return
    const data = await api('/api/import/run', { source: 'csv', payload: { text }, confirm: true })
    result.textContent = data.summary
    await load({ quiet: true })
    toast(data.summary)
  } catch (error) {
    toast(error.message, true)
  }
}

async function scanImport(sourceId) {
  const box = $('#import-work')
  try {
    const data = await api('/api/import/scan', { source: sourceId })
    if (data.total === 0) {
      box.innerHTML = `<h3>没有可导入的条目</h3><p class="hint">${esc(data.hint || '换个来源试试，或用 CSV。')}</p>`
      return
    }
    if (sourceId === 'chromium') {
      box.innerHTML = `<h3>找到 ${data.total} 条浏览器密码</h3>
        <p class="hint">勾选要导入的浏览器。点「开始导入」会触发一次系统钥匙串授权弹窗，请选择「允许」。</p>
        ${data.items.map((item) => `<label class="import-item">
          <input type="checkbox" value="${esc(item.id)}" ${item.selectable ? 'checked' : 'disabled'}>
          <span class="grow"><b>${esc(item.label)}</b><br><small>${esc(item.detail)}</small></span>
          <small>${item.count} 条</small>
        </label>`).join('')}
        <div class="row end"><button class="btn primary" id="chromium-import">开始导入</button></div>
        <div id="import-result" class="hint"></div>`
      $('#chromium-import').addEventListener('click', () => runChromiumImport(box))
      return
    }
    // keychain
    box.innerHTML = `<h3>找到 ${data.total} 条钥匙串条目${data.truncated ? '（已截断）' : ''}</h3>
      <p class="hint">每条都需要你在系统弹窗里点一次「允许」，建议只勾选真正需要的。</p>
      <div class="row"><button class="btn mini" id="kc-all">全选</button><button class="btn mini" id="kc-none">全不选</button></div>
      ${data.items.map((item) => `<label class="import-item">
        <input type="checkbox" class="kc-item" value="${esc(item.id)}" data-server="${esc(item.server)}" data-account="${esc(item.account)}" data-protocol="${esc(item.protocol)}" data-url="${esc(item.url)}">
        <span class="grow"><b>${esc(item.label)}</b><br><small>${esc(item.detail)}</small></span>
      </label>`).join('')}
      <div class="row end"><button class="btn primary" id="kc-import">导入选中</button></div>
      <div id="import-result" class="hint"></div>`
    $('#kc-all').addEventListener('click', () => $$('.kc-item').forEach((input) => { input.checked = true }))
    $('#kc-none').addEventListener('click', () => $$('.kc-item').forEach((input) => { input.checked = false }))
    $('#kc-import').addEventListener('click', () => runKeychainImport())
  } catch (error) {
    box.innerHTML = `<h3>扫描失败</h3><p class="hint">${esc(error.message)}</p>`
  }
}

async function runChromiumImport(box) {
  const selected = $$('#import-work input[type="checkbox"]:checked').map((input) => input.value)
  if (selected.length === 0) {
    toast('先勾选至少一个浏览器', true)
    return
  }
  if (!window.confirm(`读取并导入 ${selected.join('、')} 的密码？这会触发系统钥匙串授权。`)) return
  const result = $('#import-result')
  result.textContent = '读取中，请在系统弹窗里点「允许」…'
  try {
    const data = await api('/api/import/run', { source: 'chromium', payload: { browsers: selected }, confirm: true })
    result.textContent = `${data.summary}失败 ${data.failures.length} 条。`
    await load({ quiet: true })
    toast(data.summary)
  } catch (error) {
    result.textContent = error.message
    toast(error.message, true)
  }
}

async function runKeychainImport() {
  const items = $$('.kc-item:checked').map((input) => ({
    server: input.dataset.server,
    account: input.dataset.account,
    protocol: input.dataset.protocol,
    url: input.dataset.url
  }))
  if (items.length === 0) {
    toast('先勾选条目', true)
    return
  }
  if (!window.confirm(`逐条读取 ${items.length} 条钥匙串密码？每条会弹一次授权。`)) return
  const result = $('#import-result')
  result.textContent = '读取中，每弹一次授权请点「允许」…'
  try {
    const data = await api('/api/import/run', { source: 'keychain', payload: { items }, confirm: true })
    result.textContent = `${data.summary}读取失败 ${data.failures.length} 条。`
    await load({ quiet: true })
    toast(data.summary)
  } catch (error) {
    result.textContent = error.message
    toast(error.message, true)
  }
}

/* ---------------------------------------------------------------- 设置 */

async function updateSettings(patch) {
  try {
    await api('/api/settings', { settings: patch })
    await load({ quiet: true })
  } catch (error) {
    toast(error.message, true)
  }
}

async function exportData(includeSecrets) {
  if (includeSecrets && !window.confirm('导出的文件里会有明文密码。确认继续？')) return
  try {
    const data = await api('/api/export', { includeSecrets, confirm: includeSecrets })
    const stamp = new Date().toISOString().slice(0, 10)
    if (includeSecrets) {
      const rows = [['platform', 'label', 'url', 'username', 'password', 'apiKey', 'token', 'totp', 'note', 'tags']]
      for (const account of data.accounts) {
        rows.push([account.platform, account.label, account.url, account.username, account.password, account.apiKey, account.token, account.totp, account.note, account.tags.join(' ')])
      }
      const csv = rows.map((row) => row.map((cell) => {
        const text = String(cell ?? '')
        return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
      }).join(',')).join('\r\n')
      download(`account-hub-plain-${stamp}.csv`, `\uFEFF${csv}`, 'text/csv')
    } else {
      download(`account-hub-${stamp}.json`, JSON.stringify(data, null, 2))
    }
    toast('已导出，请自己保管好')
  } catch (error) {
    toast(error.message, true)
  }
}

async function rotateToken() {
  if (!window.confirm('轮换后旧的链接、二维码、Cookie 全部失效，需要重新打开新链接。继续？')) return
  try {
    const data = await api('/api/console/rotate-token', { confirm: true })
    const url = data.urls?.loopback ?? ''
    toast('令牌已轮换，正在跳转新地址…')
    setTimeout(() => {
      window.location.href = url === '' ? '/' : url
    }, 1200)
  } catch (error) {
    toast(error.message, true)
  }
}

/* ---------------------------------------------------------------- 自动遮挡 */

let autoLockTimer = null
function scheduleAutoLock(minutes) {
  if (autoLockTimer !== null) clearTimeout(autoLockTimer)
  const ms = Math.max(1, minutes) * 60_000
  autoLockTimer = setTimeout(lockNow, ms)
}

function lockNow() {
  $('#lock').classList.remove('hidden')
  $('#lock-token').value = ''
  $('#lock-token').focus()
}

function unlockNow() {
  const token = $('#lock-token').value.trim()
  if (token === '') {
    $('#lock').classList.add('hidden')
    return
  }
  api('/api/session', { token })
    .then(async () => {
      $('#lock').classList.add('hidden')
      await load({ quiet: true })
    })
    .catch((error) => toast(error.message, true))
}

function noteActivity() {
  state.lastActivity = Date.now()
  const minutes = Number(state.overview?.settings?.autoLockMinutes ?? 0)
  if (minutes > 0 && !$('#lock').classList.contains('hidden')) return
  if (minutes > 0) scheduleAutoLock(minutes)
}

/* ---------------------------------------------------------------- 事件绑定 */

$('#tabs').addEventListener('click', (event) => {
  const button = event.target.closest('.tab')
  if (button === null) return
  switchTab(button.dataset.tab)
})

$('#state-filter').addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (button === null) return
  state.filter = button.dataset.state ?? ''
  $$('#state-filter button').forEach((item) => item.classList.toggle('active', item === button))
  renderAccounts()
})

$('#search').addEventListener('input', (event) => {
  state.query = event.target.value
  renderAccounts()
})

$('#log-filter').addEventListener('click', (event) => {
  const button = event.target.closest('button')
  if (button === null) return
  state.logsKind = button.dataset.kind ?? ''
  $$('#log-filter button').forEach((item) => item.classList.toggle('active', item === button))
  $('#logs-list').dataset.loaded = '0'
  void renderLogs()
})

$('#btn-refresh').addEventListener('click', () => { void load() })
$('#btn-refresh-logs').addEventListener('click', () => { $('#logs-list').dataset.loaded = '0'; void renderLogs() })
$('#btn-new-account').addEventListener('click', () => openAccountDialog(null))
$('#btn-new-claim').addEventListener('click', () => openClaimDialog(null))
$('#btn-lock').addEventListener('click', lockNow)
$('#lock-unlock').addEventListener('click', unlockNow)
$('#lock-hide').addEventListener('click', () => $('#lock').classList.add('hidden'))

$('#btn-probe-all').addEventListener('click', async (event) => {
  const button = event.currentTarget
  button.disabled = true
  try {
    const data = await api('/api/probe', { all: true })
    await load({ quiet: true })
    const failed = data.results.filter((item) => item.ok !== true).length
    toast(`探测完成：${data.results.length} 个账户，${failed} 个异常`, failed > 0)
  } catch (error) {
    toast(error.message, true)
  } finally {
    button.disabled = false
  }
})

$('#accounts-list').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-act]')
  if (button === null) return
  const id = button.closest('.account')?.dataset.id
  const account = findAccount(id)
  if (account === null) return
  const action = button.dataset.act
  if (action === 'edit') openAccountDialog(account)
  else if (action === 'delete') void deleteAccount(account)
  else if (action === 'probe') void probeAccount(account)
  else if (action === 'copy-password') void copySecret(account, 'password')
  else if (action === 'copy-apikey') void copySecret(account, 'apiKey')
})

$('#import-cards').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-import]')
  if (button === null) return
  openImport(button.dataset.import)
})

$('#claims-list').addEventListener('click', (event) => {
  const button = event.target.closest('button[data-claim-act]')
  if (button === null) return
  const id = button.closest('[data-claim]')?.dataset.claim
  const claim = findClaim(id)
  if (claim === null) return
  const action = button.dataset.claimAct
  if (action === 'edit') openClaimDialog(claim)
  else void claimAction(id, action, claim)
})

$('#account-form').addEventListener('submit', (event) => {
  if (event.submitter?.value === 'cancel') return
  event.preventDefault()
  void saveAccount()
})

$('#claim-form').addEventListener('submit', (event) => {
  if (event.submitter?.value === 'cancel') return
  event.preventDefault()
  void saveClaim()
})

$('#set-agent-reveal').addEventListener('change', (event) => {
  if (event.target.checked && !window.confirm('允许模型工具读取明文密码？这会让密码进入对话上下文和模型提供方。确认开启？')) {
    event.target.checked = false
    return
  }
  void updateSettings({ allowAgentReveal: event.target.checked })
})
$('#set-claims').addEventListener('change', (event) => { void updateSettings({ claimEnabled: event.target.checked }) })
$('#set-notify').addEventListener('change', (event) => { void updateSettings({ notifications: event.target.checked }) })
$('#set-autolock').addEventListener('change', (event) => {
  const minutes = Math.max(0, Math.min(240, Number(event.target.value) || 0))
  void updateSettings({ autoLockMinutes: minutes })
})

$('#btn-export').addEventListener('click', () => { void exportData(false) })
$('#btn-export-plain').addEventListener('click', () => { void exportData(true) })
$('#btn-rotate').addEventListener('click', () => { void rotateToken() })

document.addEventListener('pointerdown', noteActivity)
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    for (const dialog of $$('dialog[open]')) dialog.close()
  }
  noteActivity()
})

/* ---------------------------------------------------------------- 启动 */

void load({ quiet: true })
setInterval(() => {
  if (state.tab === 'logs') return
  void load({ quiet: true })
}, 60_000)
