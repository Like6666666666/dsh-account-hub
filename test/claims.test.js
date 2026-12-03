import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountService } from '../lib/accounts.js'
import { ClaimEngine, computeNextRun, evaluateClaim, readPath, renderTemplate } from '../lib/claims.js'
import { MemorySecretStore } from '../lib/secrets.js'
import { MemoryStateStore, fakeFetch } from './helpers/fakes.js'

const NOW = Date.UTC(2026, 10, 29, 1, 0) // 2026-11-29 09:00 Asia/Shanghai
const TZ = 'Asia/Shanghai'

async function makeEngine({ fetchImpl = fakeFetch({ status: 200, body: { code: 0 } }), notify = null, claimEnabled = true } = {}) {
  const stateStore = new MemoryStateStore()
  const secrets = new MemorySecretStore()
  const accounts = new AccountService({ stateStore, secrets, config: {}, now: () => NOW })
  const account = await accounts.save({
    platform: '硅基流动',
    label: '主账号',
    username: 'me@example.com',
    apiKey: 'sk-live-123',
    password: 'site-pass'
  })
  const engine = new ClaimEngine({
    accounts,
    stateStore,
    secrets,
    config: { timeZone: TZ, claimEnabled },
    fetchImpl,
    notify,
    now: () => NOW
  })
  return { stateStore, secrets, accounts, engine, account }
}

test('renderTemplate 只替换调用凭据，密码/TOTP 永不替换', () => {
  const context = { apiKey: 'k', token: 't', username: 'u', password: 'p', url: 'https://x', totp: '1', accountId: 'acc_1' }
  assert.equal(renderTemplate('Bearer {apiKey}', context), 'Bearer k')
  assert.equal(renderTemplate('{username}:{password}', context), 'u:{password}')
  assert.equal(renderTemplate('otp={totp}', context), 'otp={totp}')
  // 未知占位符原样保留：拼错时请求会明显失败，而不是静默发空值
  assert.equal(renderTemplate('{missing}', context), '{missing}')
  assert.equal(renderTemplate('no placeholders', context), 'no placeholders')
})

test('readPath 支持嵌套与数组下标', () => {
  const body = { data: { token: 'abc', list: [{ v: 1 }, { v: 2 }] }, code: 0 }
  assert.equal(readPath(body, 'data.token'), 'abc')
  assert.equal(readPath(body, 'data.list.1.v'), 2)
  assert.equal(readPath(body, 'code'), 0)
  assert.equal(readPath(body, 'nope.deep'), undefined)
  assert.equal(readPath(body, ''), undefined)
})

test('computeNextRun：daily / interval / manual', () => {
  assert.equal(computeNextRun({ mode: 'daily', time: '09:00' }, TZ, NOW), NOW + 24 * 3_600_000)
  assert.equal(computeNextRun({ mode: 'daily', time: '18:00' }, TZ, NOW), NOW + 9 * 3_600_000)
  assert.equal(computeNextRun({ mode: 'interval', hours: 3 }, TZ, NOW), NOW + 3 * 3_600_000)
  assert.equal(computeNextRun({ mode: 'interval', hours: 0 }, TZ, NOW), NOW + 3_600_000)
  assert.equal(computeNextRun({ mode: 'interval', hours: 999 }, TZ, NOW), NOW + 168 * 3_600_000)
  assert.equal(computeNextRun({ mode: 'manual' }, TZ, NOW), null)
})

test('保存任务：计算 nextRunAt 并校验 URL', async () => {
  const { engine, account } = await makeEngine()
  const claim = engine.save({
    name: '每日签到',
    accountId: account.id,
    request: { method: 'POST', url: 'https://api.example.com/checkin', headers: { authorization: 'Bearer {apiKey}' }, body: '{"type":"daily"}' },
    success: { statusField: 'code', okValues: ['0'] },
    schedule: { mode: 'daily', time: '09:00' }
  })
  assert.equal(claim.name, '每日签到')
  assert.equal(claim.enabled, true)
  assert.equal(claim.nextRunAt, NOW + 24 * 3_600_000)
  assert.equal(claim.scheduleText, '每天 09:00（Asia/Shanghai）')
  assert.equal(engine.list().length, 1)

  assert.throws(() => engine.save({
    accountId: account.id,
    request: { method: 'POST', url: 'file:///etc/passwd' }
  }), /必须是 http\(s\) 地址/)
  assert.throws(() => engine.save({ accountId: account.id, request: { url: '' } }), /不能为空/)
  assert.throws(() => engine.save({
    accountId: account.id,
    request: { url: 'https://x.test', method: 'DELETE' }
  }), /只支持 GET\/POST\/PUT/)
})

test('模型保存的任务强制暂停，密码/TOTP 占位符直接拒绝', async () => {
  const { engine, account } = await makeEngine()
  const claim = engine.save({
    name: 'agent 保存',
    accountId: account.id,
    request: { url: 'https://api.example.com/checkin', headers: { authorization: 'Bearer {apiKey}' } },
    enabled: true
  }, { actor: 'agent' })
  assert.equal(claim.enabled, false)
  assert.equal(claim.nextRunAt, null)

  assert.throws(() => engine.save({
    accountId: account.id,
    request: { url: 'https://x.test', body: 'pwd={password}' }
  }), /{password}/)
  assert.throws(() => engine.save({
    accountId: account.id,
    request: { url: 'https://x.test', headers: { 'x-otp': '{totp}' } }
  }), /{password}/)
})

test('runNow 成功时按路径抽取 token 并存回账户', async () => {
  const fetchImpl = fakeFetch({ status: 200, body: { code: 0, data: { token: 'new-token-abc' } } })
  const { engine, account, secrets } = await makeEngine({ fetchImpl })
  const claim = engine.save({
    name: '签到领额度',
    accountId: account.id,
    request: {
      method: 'POST',
      url: 'https://api.example.com/checkin',
      headers: { authorization: 'Bearer {apiKey}' },
      body: '{"user":"{username}"}'
    },
    success: { statusField: 'code', okValues: ['0'] },
    extract: { tokenPath: 'data.token', target: 'token', prefix: 'Bearer ' },
    schedule: { mode: 'manual' }
  })
  const result = await engine.runNow(claim.id)
  assert.equal(result.ok, true)
  assert.equal(result.stored, 'token')
  assert.equal(secrets.field(account.id, 'token'), 'Bearer new-token-abc')

  const [call] = fetchImpl.calls
  assert.equal(call.url, 'https://api.example.com/checkin')
  assert.equal(call.headers.authorization, 'Bearer sk-live-123')
  assert.equal(call.body, '{"user":"me@example.com"}')

  const logs = engine.stateStore.get().logs.filter((item) => item.action === 'claim')
  assert.equal(logs.length, 1)
  assert.equal(logs[0].ok, true)
  assert.equal(engine.stateStore.get().lastClaimSummary.ok, true)
})

test('runNow 失败时通知并推进下次执行时间', async () => {
  const notifications = []
  const fetchImpl = fakeFetch({ status: 200, body: { code: 40001, message: 'already checked in' } })
  const { engine, account } = await makeEngine({ fetchImpl, notify: (title, body) => notifications.push([title, body]) })
  const claim = engine.save({
    name: '签到',
    accountId: account.id,
    request: { method: 'POST', url: 'https://api.example.com/checkin' },
    success: { statusField: 'code', okValues: ['0'] },
    schedule: { mode: 'daily', time: '09:00' }
  })
  const result = await engine.runNow(claim.id)
  assert.equal(result.ok, false)
  assert.match(result.message, /code=40001/)
  assert.equal(notifications.length, 1)
  assert.match(notifications[0][0], /领取失败/)
  const saved = engine.list()[0]
  assert.equal(saved.lastResult.ok, false)
  assert.equal(saved.nextRunAt, NOW + 24 * 3_600_000)
})

test('runNow：HTTP 500 且没有成功判定字段时算失败', async () => {
  const { engine, account } = await makeEngine({ fetchImpl: fakeFetch({ status: 500, text: 'upstream boom' }) })
  const claim = engine.save({ accountId: account.id, request: { url: 'https://api.example.com/checkin' } })
  const result = await engine.runNow(claim.id)
  assert.equal(result.ok, false)
  assert.match(result.message, /HTTP 500/)
})

test('evaluateClaim：textIncludes 与 statusField 的判定顺序', async () => {
  const claim = { success: { statusField: '', okValues: [], textIncludes: 'success' } }
  assert.equal(evaluateClaim(claim, { ok: true, status: 200, latencyMs: 5, text: 'all success' }).ok, true)
  assert.equal(evaluateClaim(claim, { ok: true, status: 200, latencyMs: 5, text: 'failed' }).ok, false)

  const claim2 = { success: { statusField: 'ret', okValues: ['1'], textIncludes: '' } }
  assert.equal(evaluateClaim(claim2, { ok: true, status: 200, latencyMs: 1, json: { ret: 1 } }).ok, true)
  assert.equal(evaluateClaim(claim2, { ok: true, status: 200, latencyMs: 1, json: { ret: '0' } }).ok, false)
  assert.equal(evaluateClaim(claim2, { ok: true, status: 200, latencyMs: 1, json: {} }).ok, false)
  assert.equal(evaluateClaim(claim2, { ok: false, status: 0, latencyMs: 1, error: 'timeout' }).ok, false)
})

test('tick 只跑到点且启用的任务', async () => {
  const { engine, account, stateStore } = await makeEngine()
  const due = engine.save({ name: 'A', accountId: account.id, request: { url: 'https://a.test/x' }, schedule: { mode: 'manual' } })
  engine.save({ name: 'B', accountId: account.id, request: { url: 'https://b.test/x' }, schedule: { mode: 'manual' } })
  stateStore.update((state) => {
    state.claims[0].nextRunAt = NOW - 1000
    state.claims[1].nextRunAt = NOW + 3_600_000
  })
  const result = await engine.tick()
  assert.equal(result.ran, 1)
  assert.equal(engine.list().find((item) => item.id === due.id).lastResult.ok, true)
})

test('claimEnabled 关闭时定时器不执行', async () => {
  const { engine, account, stateStore } = await makeEngine({ claimEnabled: false })
  engine.save({ name: 'A', accountId: account.id, request: { url: 'https://a.test/x' }, schedule: { mode: 'manual' } })
  stateStore.update((state) => { state.claims[0].nextRunAt = NOW - 1000 })
  assert.equal((await engine.tick()).ran, 0)
})

test('暂停与删除任务', async () => {
  const { engine, account } = await makeEngine()
  const claim = engine.save({ accountId: account.id, request: { url: 'https://a.test/x' } })
  const paused = engine.setEnabled(claim.id, false)
  assert.equal(paused.enabled, false)
  assert.equal(paused.nextRunAt, null)
  const removed = engine.remove(claim.id)
  assert.equal(removed.id, claim.id)
  assert.equal(engine.list().length, 0)
  assert.throws(() => engine.remove('clm_missing'), /找不到领取任务/)
})

test('任务对应的账户被删除后，执行给出明确错误', async () => {
  const { engine, accounts, account } = await makeEngine()
  const claim = engine.save({ accountId: account.id, request: { url: 'https://a.test/x' } })
  await accounts.remove(account.id)
  await assert.rejects(() => engine.runNow(claim.id), /找不到领取任务|已被删除/)
})

test('summary 汇总启用数与最近一次结果', async () => {
  const { engine, account } = await makeEngine()
  engine.save({ name: 'A', accountId: account.id, request: { url: 'https://a.test/x' }, schedule: { mode: 'manual' } })
  const summary = engine.summary()
  assert.equal(summary.total, 1)
  assert.equal(summary.enabled, 1)
  assert.equal(summary.nextRunAt, null)
})
