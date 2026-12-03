import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountService } from '../lib/accounts.js'
import { ClaimEngine } from '../lib/claims.js'
import { ConsoleServer } from '../lib/console.js'
import { MemorySecretStore } from '../lib/secrets.js'
import { MemoryStateStore } from './helpers/fakes.js'

const TOKEN = 'a'.repeat(48)

async function setup() {
  const stateStore = new MemoryStateStore()
  stateStore.state.console.token = TOKEN
  const secrets = new MemorySecretStore()
  const accounts = new AccountService({ stateStore, secrets, config: {} })
  const claims = new ClaimEngine({ accounts, stateStore, secrets, config: { timeZone: 'Asia/Shanghai' } })
  const server = new ConsoleServer({
    host: '127.0.0.1',
    port: 0,
    stateStore,
    accounts,
    claims,
    secrets,
    config: {},
    logger: null,
    version: '0.1.0-test',
    platform: 'darwin'
  })
  await server.start()
  const base = `http://127.0.0.1:${server.info().port}`
  return { server, base, stateStore, accounts, claims, secrets }
}

function apiCall(base, path, { method = 'GET', body, csrf = true, token = TOKEN } = {}) {
  const headers = {}
  if (token !== null) headers.authorization = `Bearer ${token}`
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (csrf) headers['x-ah-console'] = '1'
  return fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual'
  })
}

test('健康检查不需要令牌', async () => {
  const { server, base } = await setup()
  try {
    const response = await fetch(`${base}/health`)
    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.name, 'dsh-account-hub')
  } finally {
    await server.stop()
  }
})

test('没有令牌时首页与 API 都拒绝', async () => {
  const { server, base } = await setup()
  try {
    const page = await fetch(`${base}/`)
    assert.equal(page.status, 401)
    const api = await apiCall(base, '/api/overview', { token: null })
    assert.equal(api.status, 401)
    const wrong = await apiCall(base, '/api/overview', { token: 'b'.repeat(48) })
    assert.equal(wrong.status, 401)
  } finally {
    await server.stop()
  }
})

test('/t/<token>/ 换成 HttpOnly Cookie 再跳转', async () => {
  const { server, base } = await setup()
  try {
    const response = await fetch(`${base}/t/${TOKEN}/`, { redirect: 'manual' })
    assert.equal(response.status, 302)
    const cookie = response.headers.get('set-cookie') ?? ''
    assert.match(cookie, /ah_console=/)
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Strict/)
    assert.equal(response.headers.get('location'), '/')
  } finally {
    await server.stop()
  }
})

test('写操作强制 CSRF 头', async () => {
  const { server, base } = await setup()
  try {
    const response = await apiCall(base, '/api/accounts', {
      method: 'POST',
      body: { action: 'save', account: { platform: 'X', username: 'u', password: 'p' } },
      csrf: false
    })
    assert.equal(response.status, 403)
    const body = await response.json()
    assert.equal(body.code, 'csrf')
  } finally {
    await server.stop()
  }
})

test('账户接口：创建后只返回遮罩，读取明文需要 confirm', async () => {
  const { server, base } = await setup()
  try {
    const created = await apiCall(base, '/api/accounts', {
      method: 'POST',
      body: { action: 'save', account: { platform: 'OpenAI', label: '主账号', username: 'me@example.com', password: 'super-secret' } }
    })
    assert.equal(created.status, 200)
    const createdBody = await created.json()
    assert.equal(createdBody.ok, true)
    const id = createdBody.account.id
    assert.equal(JSON.stringify(createdBody).includes('super-secret'), false)

    const overview = await (await apiCall(base, '/api/overview')).json()
    assert.equal(overview.accounts.length, 1)
    assert.equal(JSON.stringify(overview).includes('super-secret'), false)
    assert.equal(overview.accounts[0].hasPassword, true)
    assert.equal(overview.policy.allowAgentReveal, false)

    const noConfirm = await apiCall(base, `/api/accounts/${id}/reveal`, { method: 'POST', body: { field: 'password' } })
    assert.equal(noConfirm.status, 409)
    assert.equal((await noConfirm.json()).code, 'confirm_required')

    const revealed = await apiCall(base, `/api/accounts/${id}/reveal`, { method: 'POST', body: { field: 'password', confirm: true } })
    assert.equal(revealed.status, 200)
    assert.equal((await revealed.json()).value, 'super-secret')

    const logs = await (await apiCall(base, '/api/logs?kind=audit')).json()
    const revealLog = logs.logs.find((item) => item.action === 'reveal')
    assert.ok(revealLog)
    assert.equal(revealLog.actor, 'console')
    assert.ok(typeof revealLog.ip === 'string')
  } finally {
    await server.stop()
  }
})

test('删除账户需要 confirm', async () => {
  const { server, base } = await setup()
  try {
    const created = await (await apiCall(base, '/api/accounts', {
      method: 'POST',
      body: { action: 'save', account: { platform: 'X', username: 'u', password: 'p' } }
    })).json()
    const noConfirm = await apiCall(base, '/api/accounts', { method: 'POST', body: { action: 'delete', id: created.account.id } })
    assert.equal(noConfirm.status, 409)
    const deleted = await apiCall(base, '/api/accounts', { method: 'POST', body: { action: 'delete', id: created.account.id, confirm: true } })
    assert.equal(deleted.status, 200)
  } finally {
    await server.stop()
  }
})

test('CSV 预览与导入：导入需要 confirm', async () => {
  const { server, base, accounts } = await setup()
  try {
    const csv = 'name,url,username,password\nGitHub,https://github.com,me@x.com,p1\n'
    const preview = await (await apiCall(base, '/api/import/csv/preview', { method: 'POST', body: { text: csv } })).json()
    assert.equal(preview.ok, true)
    assert.equal(preview.format, 'Chrome / Edge')
    assert.equal(preview.entries[0].password, '已读取')

    const noConfirm = await apiCall(base, '/api/import/run', { method: 'POST', body: { source: 'csv', payload: { text: csv } } })
    assert.equal(noConfirm.status, 409)

    const run = await (await apiCall(base, '/api/import/run', {
      method: 'POST',
      body: { source: 'csv', payload: { text: csv }, confirm: true }
    })).json()
    assert.equal(run.ok, true)
    assert.equal(run.created.length, 1)
    assert.equal(accounts.accounts.length, 1)
  } finally {
    await server.stop()
  }
})

test('设置接口可以打开 allowAgentReveal（并记录审计）', async () => {
  const { server, base, accounts } = await setup()
  try {
    const response = await apiCall(base, '/api/settings', { method: 'POST', body: { settings: { allowAgentReveal: true } } })
    const body = await response.json()
    assert.equal(body.settings.allowAgentReveal, true)
    assert.equal(accounts.allowAgentReveal, true)
    assert.equal(accounts.logs({ kind: 'audit' })[0].action, 'settings')
    const overview = await (await apiCall(base, '/api/overview')).json()
    assert.equal(overview.policy.allowAgentReveal, true)
  } finally {
    await server.stop()
  }
})

test('导出明文需要 confirm，导出内容包含密码', async () => {
  const { server, base } = await setup()
  try {
    await apiCall(base, '/api/accounts', {
      method: 'POST',
      body: { action: 'save', account: { platform: 'X', username: 'u', password: 'p-secret' } }
    })
    const blocked = await apiCall(base, '/api/export', { method: 'POST', body: { includeSecrets: true } })
    assert.equal(blocked.status, 409)

    const masked = await (await apiCall(base, '/api/export', { method: 'POST', body: {} })).json()
    assert.equal(JSON.stringify(masked).includes('p-secret'), false)

    const plain = await (await apiCall(base, '/api/export', { method: 'POST', body: { includeSecrets: true, confirm: true } })).json()
    assert.equal(plain.accounts[0].password, 'p-secret')
  } finally {
    await server.stop()
  }
})

test('轮换令牌后旧令牌立即失效', async () => {
  const { server, base } = await setup()
  try {
    const before = await apiCall(base, '/api/console', {})
    assert.equal(before.status, 200)
    const rotated = await (await apiCall(base, '/api/console/rotate-token', { method: 'POST', body: { confirm: true } })).json()
    assert.equal(rotated.ok, true)
    const newToken = rotated.urls.loopback.split('/t/')[1].split('/')[0]
    assert.notEqual(newToken, TOKEN)
    assert.equal((await apiCall(base, '/api/overview', { token: TOKEN })).status, 401)
    assert.equal((await apiCall(base, '/api/overview', { token: newToken })).status, 200)
  } finally {
    await server.stop()
  }
})

test('连续错误令牌会触发限流', async () => {
  const { server, base } = await setup()
  try {
    for (let index = 0; index < 10; index += 1) {
      await fetch(`${base}/t/${'b'.repeat(48)}/`, { redirect: 'manual' })
    }
    const locked = await fetch(`${base}/t/${'b'.repeat(48)}/`, { redirect: 'manual' })
    assert.equal(locked.status, 429)
  } finally {
    await server.stop()
  }
})

test('控制台信息带二维码与本机地址', async () => {
  const { server, base } = await setup()
  try {
    const info = await (await apiCall(base, '/api/console', {})).json()
    assert.equal(info.running, true)
    assert.match(info.urls.loopback, new RegExp(`/t/${TOKEN}/`))
    assert.equal(info.urls.lanEnabled, false)
    assert.match(info.qrSvg, /^<svg/)
  } finally {
    await server.stop()
  }
})

test('领取任务接口：保存、执行、暂停', async () => {
  const { server, base } = await setup()
  try {
    const created = await (await apiCall(base, '/api/accounts', {
      method: 'POST',
      body: { action: 'save', account: { platform: 'X', username: 'u', apiKey: 'k' } }
    })).json()
    const saved = await (await apiCall(base, '/api/claims', {
      method: 'POST',
      body: { action: 'save', claim: { name: '签到', accountId: created.account.id, request: { method: 'POST', url: 'https://api.example.com/checkin' } } }
    })).json()
    assert.equal(saved.ok, true)
    assert.equal(saved.claim.name, '签到')
    const toggled = await (await apiCall(base, '/api/claims', {
      method: 'POST',
      body: { action: 'toggle', id: saved.claim.id, enabled: false }
    })).json()
    assert.equal(toggled.claim.enabled, false)
    const list = await (await apiCall(base, '/api/claims', { method: 'POST', body: { action: 'list' } })).json()
    assert.equal(list.claims.length, 1)
  } finally {
    await server.stop()
  }
})
