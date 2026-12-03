import test from 'node:test'
import assert from 'node:assert/strict'
import { AccountService } from '../lib/accounts.js'
import { RevealDeniedError, ValidationError } from '../lib/errors.js'
import { MemorySecretStore } from '../lib/secrets.js'
import { MemoryStateStore, fakeFetch } from './helpers/fakes.js'

function make({ allowAgentReveal = false, maxAccounts = 10 } = {}) {
  const state = new MemoryStateStore()
  const secrets = new MemorySecretStore()
  const accounts = new AccountService({
    stateStore: state,
    secrets,
    config: { allowAgentReveal, maxAccounts },
    now: () => 1_700_000_000_000
  })
  return { state, secrets, accounts }
}

test('新建账户：明文入库，列表只给遮罩', async () => {
  const { accounts, secrets } = make()
  const account = await accounts.save({
    platform: 'OpenAI',
    label: '主账号',
    url: 'platform.openai.com',
    username: 'me@example.com',
    password: 'hunter2-secret',
    apiKey: 'sk-abcdef123456',
    tags: ['工作', '付费']
  })
  assert.equal(account.url, 'https://platform.openai.com')
  assert.equal(account.provider, 'openai')
  assert.equal(account.hasPassword, true)
  assert.equal(account.hasApiKey, true)
  assert.equal(account.passwordMask.includes('hunter2'), false)
  assert.equal(JSON.stringify(account).includes('hunter2-secret'), false)
  assert.equal(secrets.field(account.id, 'password'), 'hunter2-secret')

  const list = accounts.list()
  assert.equal(list.total, 1)
  assert.equal(JSON.stringify(list).includes('sk-abcdef123456'), false)
  assert.equal(list.accounts[0].loginState, 'unknown')
})

test('同一平台 + 用户名视为重复', async () => {
  const { accounts } = make()
  await accounts.save({ platform: 'OpenAI', username: 'me@example.com', password: 'a' })
  await assert.rejects(
    () => accounts.save({ platform: 'openai', username: 'ME@example.com', password: 'b' }),
    /已存在相同平台与用户名的账户/
  )
})

test('更新时未出现的敏感字段保持原值，传 null 才清空', async () => {
  const { accounts, secrets } = make()
  const account = await accounts.save({ platform: 'GitHub', username: 'u', password: 'p1', apiKey: 'k1' })
  await accounts.save({ id: account.id, note: '只改备注' })
  assert.equal(secrets.field(account.id, 'password'), 'p1')
  assert.equal(secrets.field(account.id, 'apiKey'), 'k1')
  await accounts.save({ id: account.id, password: null })
  assert.equal(secrets.field(account.id, 'password'), '')
  assert.equal(accounts.get(account.id).hasPassword, false)
})

test('空账户没有任何标识时被拒绝', async () => {
  const { accounts } = make()
  await assert.rejects(() => accounts.save({}), /至少要给一个平台名、标签名或网址/)
})

test('平台名未知的 provider 被拒绝', async () => {
  const { accounts } = make()
  await assert.rejects(() => accounts.save({ platform: 'X', provider: 'nope' }), /未知的平台类型/)
})

test('合规网址校验', async () => {
  const { accounts } = make()
  await assert.rejects(() => accounts.save({ platform: 'X', url: 'javascript:alert(1)' }), /网址不合法/)
  const ok = await accounts.save({ platform: 'Y', url: 'https://example.com/login' })
  assert.equal(ok.url, 'https://example.com/login')
})

test('注意：模型工具默认读不到明文，控制台可以', async () => {
  const { accounts } = make()
  const account = await accounts.save({ platform: 'OpenAI', username: 'u', password: 'p1' })

  assert.throws(() => accounts.reveal(account.id, 'password', { actor: 'agent' }), RevealDeniedError)

  const revealed = accounts.reveal(account.id, 'password', { actor: 'console', ip: '127.0.0.1' })
  assert.equal(revealed.value, 'p1')

  const audit = accounts.logs({ kind: 'audit' })
  assert.equal(audit[0].action, 'reveal')
  assert.equal(audit[0].field, 'password')
  assert.equal(audit[0].ip, '127.0.0.1')
})

test('打开 allowAgentReveal 后模型才能读，并留下 actor=agent 记录', async () => {
  const { accounts } = make({ allowAgentReveal: true })
  const account = await accounts.save({ platform: 'OpenAI', username: 'u', password: 'p1' })
  const revealed = accounts.reveal(account.id, 'password', { actor: 'agent' })
  assert.equal(revealed.value, 'p1')
  assert.equal(accounts.logs({ kind: 'audit' })[0].actor, 'agent')
})

test('控制台里的开关同样生效（state.settings）', async () => {
  const { accounts, state } = make()
  const account = await accounts.save({ platform: 'OpenAI', username: 'u', password: 'p1' })
  assert.throws(() => accounts.reveal(account.id, 'password', { actor: 'agent' }), RevealDeniedError)
  state.update((s) => { s.settings.allowAgentReveal = true })
  assert.equal(accounts.reveal(account.id, 'password', { actor: 'agent' }).value, 'p1')
})

test('读取不存在的字段给出明确错误', async () => {
  const { accounts } = make()
  const account = await accounts.save({ platform: 'X', username: 'u', password: 'p' })
  assert.throws(() => accounts.reveal(account.id, 'token', { actor: 'console' }), /没有保存 token/)
  assert.throws(() => accounts.reveal(account.id, 'evil', { actor: 'console' }), /不能读取字段/)
})

test('导出：默认不含密码，明文导出对模型受策略限制', async () => {
  const { accounts } = make()
  const account = await accounts.save({ platform: 'X', username: 'u', password: 'p-secret' })
  const masked = accounts.exportData({ includeSecrets: false })
  assert.equal(JSON.stringify(masked).includes('p-secret'), false)
  assert.throws(() => accounts.exportData({ includeSecrets: true, actor: 'agent' }), RevealDeniedError)
  const plain = accounts.exportData({ includeSecrets: true, actor: 'console' })
  assert.equal(plain[0].password, 'p-secret')
  assert.equal(accounts.logs({ kind: 'audit' })[0].action, 'export')
  assert.ok(account.id)
})

test('resolve 支持 id / 标签 / 用户名，重名时报错', async () => {
  const { accounts } = make()
  const a = await accounts.save({ platform: 'OpenAI', label: '主账号', username: 'a@x.com', password: 'p' })
  const b = await accounts.save({ platform: 'GitHub', label: '主账号', username: 'b@x.com', password: 'p' })
  assert.equal(accounts.resolve(a.id).id, a.id)
  assert.equal(accounts.resolve('a@x.com').id, a.id)
  assert.throws(() => accounts.resolve('主账号'), /匹配到 2 个账户/)
  assert.throws(() => accounts.resolve('不存在'), /找不到账户/)
  assert.ok(b.id)
})

test('删除账户会连带删掉凭据和领取任务', async () => {
  const { accounts, secrets, state } = make()
  const account = await accounts.save({ platform: 'X', username: 'u', password: 'p' })
  state.update((s) => { s.claims.push({ id: 'clm_1', accountId: account.id }) })
  await accounts.remove(account.id, { actor: 'console' })
  assert.equal(accounts.accounts.length, 0)
  assert.equal(secrets.get(account.id), null)
  assert.equal(state.get().claims.length, 0)
  assert.equal(accounts.logs({ kind: 'audit' })[0].action, 'delete')
})

test('check() 用只读探测并写回状态', async () => {
  const { accounts } = make()
  const account = await accounts.save({ platform: 'OpenAI', username: 'u', apiKey: 'sk-test' })
  const fetchImpl = fakeFetch({ status: 200, body: { data: [{ id: 'gpt-4o' }, { id: 'o3' }] } })
  const result = await accounts.check(account.id, { fetchImpl, now: 1_700_000_100_000 })
  assert.equal(result.ok, true)
  assert.equal(result.models, 2)
  const detail = accounts.get(account.id)
  assert.equal(detail.loginState, 'ok')
  assert.equal(detail.status.models, 2)
  assert.equal(detail.status.checkedAt, 1_700_000_100_000)
  assert.equal(accounts.logs({ kind: 'run' })[0].action, 'probe')
})

test('check() 遇到 401 记为异常', async () => {
  const { accounts } = make()
  const account = await accounts.save({ platform: 'OpenAI', username: 'u', apiKey: 'bad' })
  const fetchImpl = fakeFetch({ status: 401, body: { error: { message: 'invalid api key' } } })
  const result = await accounts.check(account.id, { fetchImpl })
  assert.equal(result.ok, false)
  assert.equal(result.state, 'error')
  assert.match(result.message, /密钥无效/)
  assert.equal(accounts.get(account.id).loginState, 'error')
})

test('checkAll 默认只探测带 Key 的账户', async () => {
  const { accounts } = make()
  await accounts.save({ platform: 'OpenAI', username: 'a', apiKey: 'k1' })
  await accounts.save({ platform: 'GitHub', username: 'b', password: 'p' })
  const fetchImpl = fakeFetch({ status: 200, body: { data: [] } })
  const results = await accounts.checkAll({ fetchImpl })
  assert.equal(results.length, 1)
})

test('账户数量上限', async () => {
  const { accounts } = make({ maxAccounts: 2 })
  await accounts.save({ platform: 'A', username: 'a', password: 'p' })
  await accounts.save({ platform: 'B', username: 'b', password: 'p' })
  await assert.rejects(() => accounts.save({ platform: 'C', username: 'c', password: 'p' }), /账户数量已达上限/)
})

test('stats 统计登录状态与平台分布', async () => {
  const { accounts } = make()
  const a = await accounts.save({ platform: 'OpenAI', username: 'a', password: 'p' })
  await accounts.save({ platform: 'OpenAI', username: 'b', apiKey: 'k' })
  await accounts.check(a.id, { fetchImpl: fakeFetch({ status: 200, body: { data: [] } }) })
  const stats = accounts.stats()
  assert.equal(stats.total, 2)
  assert.equal(stats.withPassword, 1)
  assert.equal(stats.withApiKey, 1)
  assert.equal(stats.platforms[0].platform, 'OpenAI')
  assert.equal(stats.platforms[0].count, 2)
})

test('标签过滤与搜索', async () => {
  const { accounts } = make()
  await accounts.save({ platform: 'OpenAI', label: '工作主号', username: 'a@x.com', password: 'p', tags: ['工作'] })
  await accounts.save({ platform: 'GitHub', label: '个人号', username: 'b@x.com', password: 'p', tags: ['个人'] })
  assert.equal(accounts.list({ tag: '工作' }).total, 1)
  assert.equal(accounts.list({ q: 'github' }).total, 1)
  assert.equal(accounts.list({ platform: 'open' }).total, 1)
  assert.equal(accounts.list({ q: 'x.com' }).total, 2)
})

test('不合法输入抛 ValidationError', async () => {
  const { accounts } = make()
  await assert.rejects(() => accounts.save({ platform: 42 }), ValidationError)
  await assert.rejects(() => accounts.save({ platform: 'X', tags: 'not-array' }), /tags 必须是字符串数组/)
  await assert.rejects(() => accounts.save({ platform: 'X', password: 42 }), /必须是字符串或 null/)
})
