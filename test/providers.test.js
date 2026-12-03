import test from 'node:test'
import assert from 'node:assert/strict'
import { listProviders, probeProvider, stateFromResult } from '../lib/providers.js'
import { fakeFetch } from './helpers/fakes.js'

const NOW = 1_700_000_000_000

test('listProviders 覆盖常见模型平台并带 generic', () => {
  const ids = listProviders().map((item) => item.id)
  for (const id of ['openai', 'anthropic', 'google', 'deepseek', 'moonshot', 'siliconflow', 'openrouter', 'ollama', 'generic']) {
    assert.ok(ids.includes(id), `缺少平台 ${id}`)
  }
  const ollama = listProviders().find((item) => item.id === 'ollama')
  assert.equal(ollama.needsKey, false)
})

test('OpenAI：200 视为密钥有效并统计模型数', async () => {
  const fetchImpl = fakeFetch({ status: 200, body: { data: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] } })
  const result = await probeProvider('openai', { apiKey: 'sk-test', fetchImpl, now: NOW })
  assert.equal(result.ok, true)
  assert.equal(result.state, 'ok')
  assert.equal(result.models, 3)
  assert.match(result.message, /密钥有效/)
  assert.equal(fetchImpl.calls[0].url, 'https://api.openai.com/v1/models')
  assert.equal(fetchImpl.calls[0].headers.authorization, 'Bearer sk-test')
})

test('Anthropic 使用 x-api-key 与版本头', async () => {
  const fetchImpl = fakeFetch({ status: 200, body: { data: [{ id: 'claude' }] } })
  await probeProvider('anthropic', { apiKey: 'sk-ant', fetchImpl, now: NOW })
  const [call] = fetchImpl.calls
  assert.equal(call.headers['x-api-key'], 'sk-ant')
  assert.equal(call.headers['anthropic-version'], '2023-06-01')
})

test('401 → 密钥无效（error）', async () => {
  const result = await probeProvider('openai', {
    apiKey: 'bad',
    fetchImpl: fakeFetch({ status: 401, body: { error: { message: 'Incorrect API key provided' } } }),
    now: NOW
  })
  assert.equal(result.ok, false)
  assert.equal(result.state, 'error')
  assert.match(result.message, /401/)
  assert.match(result.detail, /Incorrect API key/)
})

test('429 → 告警（密钥有效但限流）', async () => {
  const result = await probeProvider('openai', { apiKey: 'k', fetchImpl: fakeFetch({ status: 429, body: {} }), now: NOW })
  assert.equal(result.state, 'warning')
  assert.match(result.message, /限流/)
  assert.equal(stateFromResult({ ok: false, httpStatus: 429 }), 'warning')
})

test('DeepSeek 余额解析', async () => {
  const result = await probeProvider('deepseek', {
    apiKey: 'sk-ds',
    fetchImpl: fakeFetch({
      status: 200,
      body: { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.50', granted_balance: '2.50' }] }
    }),
    now: NOW
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.balance, { amount: 12.5, currency: 'CNY', label: '总余额' })
  assert.match(result.message, /12.5 CNY/)
})

test('DeepSeek 账户不可用时给出提示', async () => {
  const result = await probeProvider('deepseek', {
    apiKey: 'k',
    fetchImpl: fakeFetch({ status: 200, body: { is_available: false, balance_infos: [] } }),
    now: NOW
  })
  assert.match(result.message, /账户不可用/)
})

test('硅基流动余额与状态', async () => {
  const result = await probeProvider('siliconflow', {
    apiKey: 'sk-sf',
    fetchImpl: fakeFetch({ status: 200, body: { data: { balance: '1.00', totalBalance: '10.00', status: 'normal' } } }),
    now: NOW
  })
  assert.equal(result.balance.amount, 10)
  assert.equal(result.balance.currency, 'CNY')
})

test('OpenRouter 额度与用量', async () => {
  const result = await probeProvider('openrouter', {
    apiKey: 'sk-or',
    fetchImpl: fakeFetch({ status: 200, body: { data: { limit: 10, usage: 2.5, limit_remaining: 7.5, is_free_tier: true } } }),
    now: NOW
  })
  assert.equal(result.balance.amount, 7.5)
  assert.equal(result.balance.currency, 'USD')
  assert.match(result.summary, /已用 \$2\.50/)
  assert.match(result.summary, /免费层/)
})

test('自定义端点：使用给定的 URL 与请求头', async () => {
  const fetchImpl = fakeFetch({ status: 200, body: { ok: true } })
  const result = await probeProvider('generic', {
    target: { url: 'https://api.example.com/me', headers: { authorization: 'Bearer x' } },
    fetchImpl,
    now: NOW
  })
  assert.equal(result.ok, true)
  assert.equal(fetchImpl.calls[0].url, 'https://api.example.com/me')
  assert.equal(fetchImpl.calls[0].headers.authorization, 'Bearer x')
})

test('自定义端点没填 URL 时明确报错', async () => {
  const result = await probeProvider('generic', { fetchImpl: fakeFetch({ status: 200, body: {} }), now: NOW })
  assert.equal(result.ok, false)
  assert.match(result.message, /还没填探测 URL/)
})

test('拒绝云元数据地址（SSRF 防护）', async () => {
  const result = await probeProvider('generic', {
    target: { url: 'http://169.254.169.254/latest/meta-data/iam/security-credentials/' },
    fetchImpl: fakeFetch({ status: 200, body: { SecretAccessKey: 'leak' } }),
    now: NOW
  })
  assert.equal(result.ok, false)
  assert.equal(result.state, 'error')
  assert.match(result.message, /拒绝/)
})

test('website 探测只说明站点可达', async () => {
  const result = await probeProvider('website', {
    websiteUrl: 'https://github.com/login',
    fetchImpl: fakeFetch({ status: 200, body: {} }),
    now: NOW
  })
  assert.equal(result.ok, true)
  assert.match(result.message, /站点可达/)
})

test('网络错误翻译成人话', async () => {
  const result = await probeProvider('openai', {
    apiKey: 'k',
    fetchImpl: fakeFetch(new Error('boom')),
    now: NOW
  })
  assert.equal(result.ok, false)
  assert.match(result.message, /连不上平台/)
})

test('需要 Key 的平台没给 Key 时直接报错', async () => {
  const result = await probeProvider('openai', { apiKey: '   ', fetchImpl: fakeFetch({ status: 200, body: {} }), now: NOW })
  assert.equal(result.ok, false)
  assert.match(result.message, /还没有填 API Key/)
})

test('未知平台不装作能探测', async () => {
  const result = await probeProvider('mystery', { apiKey: 'k', fetchImpl: fakeFetch({ status: 200, body: {} }), now: NOW })
  assert.equal(result.ok, false)
  assert.match(result.message, /未知平台/)
})
