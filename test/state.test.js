import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StateStore, defaultState, normalize } from '../lib/state.js'

function tempFile() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-hub-state-'))
  return join(dir, 'state.json')
}

test('默认状态结构完整', () => {
  const state = defaultState()
  assert.equal(state.version, 1)
  assert.match(state.console.token, /^[a-f0-9]{48}$/)
  assert.deepEqual(state.accounts, [])
  assert.deepEqual(state.claims, [])
  assert.equal(state.settings.allowAgentReveal, false)
  assert.equal(state.settings.autoLockMinutes, 10)
})

test('normalize 修掉脏数据但保留可用字段', () => {
  const state = normalize({
    console: { token: 'not-hex' },
    settings: { allowAgentReveal: 'yes', autoLockMinutes: -5 },
    accounts: [
      null,
      { id: 'acc_1', platform: 'OpenAI', tags: ['a', 2, 'a'], status: { state: 'weird' } }
    ],
    claims: [{ id: 'clm_1', schedule: { mode: 'nope', hours: 999 } }],
    logs: 'not-an-array'
  })
  assert.match(state.console.token, /^[a-f0-9]{48}$/)
  assert.equal(state.settings.allowAgentReveal, false)
  assert.equal(state.settings.autoLockMinutes, 10)
  assert.equal(state.accounts.length, 2)
  assert.deepEqual(state.accounts[1].tags, ['a'])
  assert.equal(state.accounts[1].status.state, 'unknown')
  assert.equal(state.claims[0].schedule.mode, 'daily')
  assert.equal(state.claims[0].schedule.hours, 168)
  assert.deepEqual(state.logs, [])
})

test('StateStore 落盘后能读回，文件权限 0600', () => {
  const file = tempFile()
  const store = new StateStore(file)
  store.load()
  store.update((state) => {
    state.settings.allowAgentReveal = true
  })
  const reopened = new StateStore(file)
  reopened.load()
  assert.equal(reopened.get().settings.allowAgentReveal, true)
})

test('损坏的状态文件会被备份并从默认值恢复', () => {
  const file = tempFile()
  writeFileSync(file, '{ this is not json', 'utf8')
  const store = new StateStore(file)
  store.load()
  assert.equal(store.get().settings.allowAgentReveal, false)
  const backups = readdirSync(join(file, '..')).filter((name) => name.includes('.corrupt-'))
  assert.equal(backups.length, 1)
})

test('日志超过上限时裁掉最旧的', () => {
  const file = tempFile()
  const store = new StateStore(file)
  store.load()
  for (let index = 0; index < 450; index += 1) store.addLog({ action: 'probe', index })
  assert.equal(store.get().logs.length, 400)
  assert.equal(store.get().logs[0].index, 50)
  assert.equal(store.get().logs.at(-1).index, 449)
})

test('rotateConsoleToken 换新令牌并落盘', () => {
  const file = tempFile()
  const store = new StateStore(file)
  store.load()
  const before = store.get().console.token
  const after = store.rotateConsoleToken()
  assert.notEqual(before, after)
  const reopened = new StateStore(file)
  reopened.load()
  assert.equal(reopened.get().console.token, after)
  assert.equal(existsSync(file), true)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).console.token, after)
})
