import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, statSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemorySecretStore, SecretStore } from '../lib/secrets.js'

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-hub-secrets-'))
}

test('内存仓库：写读删', async () => {
  const store = new MemorySecretStore()
  assert.equal(store.size(), 0)
  await store.set('acc_1', { password: 'p1', apiKey: 'k1' })
  assert.deepEqual(store.get('acc_1'), { password: 'p1', apiKey: 'k1' })
  assert.equal(store.field('acc_1', 'password'), 'p1')
  assert.deepEqual(store.fields('acc_1').sort(), ['apiKey', 'password'])
  await store.set('acc_1', { password: 'p2' })
  assert.equal(store.field('acc_1', 'password'), 'p2')
  assert.equal(store.field('acc_1', 'apiKey'), 'k1')
  await store.set('acc_1', { password: '' })
  assert.deepEqual(store.get('acc_1'), { apiKey: 'k1' })
  await store.remove('acc_1')
  assert.equal(store.get('acc_1'), null)
  assert.equal(store.has('acc_1'), false)
})

test('只接受白名单字段，未知字段被丢掉', async () => {
  const store = new MemorySecretStore()
  await store.set('acc_1', { password: 'p', evil: 'rm -rf /' })
  assert.deepEqual(store.get('acc_1'), { password: 'p' })
  await assert.rejects(() => store.set('acc_1', { password: 42 }), /必须是字符串/)
  await assert.rejects(() => store.set('', { password: 'x' }), /缺少账户 id/)
})

test('snapshot 是副本，改它不影响仓库', async () => {
  const store = new MemorySecretStore({ acc_1: { password: 'p' } })
  const snapshot = store.snapshot()
  snapshot.acc_1.password = 'tampered'
  assert.equal(store.field('acc_1', 'password'), 'p')
})

test('文件模式：落盘加密，重启能读回，明文不出现在磁盘上', async () => {
  const dir = tempDir()
  const file = join(dir, 'secrets.enc')
  const store = new SecretStore({ credentials: null, file })
  await store.load()
  await store.set('acc_1', { password: 'very-secret-password', apiKey: 'sk-123' })
  assert.equal(store.mode, 'file')

  const raw = readFileSync(file, 'utf8')
  assert.equal(raw.includes('very-secret-password'), false)
  assert.equal(raw.includes('sk-123'), false)
  assert.equal(raw.startsWith('v1.'), true)
  assert.equal(existsSync(`${file}.key`), true)
  assert.equal(statSync(`${file}.key`).mode & 0o777, 0o600)

  const reopened = new SecretStore({ credentials: null, file })
  await reopened.load()
  assert.equal(reopened.field('acc_1', 'password'), 'very-secret-password')
  assert.equal(reopened.field('acc_1', 'apiKey'), 'sk-123')
})

test('文件模式：密钥文件损坏时报错而不是静默丢数据', async () => {
  const dir = tempDir()
  const file = join(dir, 'secrets.enc')
  const store = new SecretStore({ credentials: null, file })
  await store.load()
  await store.set('acc_1', { password: 'p' })
  const { writeFileSync } = await import('node:fs')
  writeFileSync(`${file}.key`, 'not-hex', 'utf8')
  const broken = new SecretStore({ credentials: null, file })
  await broken.load()
  assert.match(broken.error ?? '', /密钥文件损坏/)
  assert.equal(broken.get('acc_1'), null)
})

test('credentials 模式优先使用宿主凭据服务', async () => {
  const writes = []
  let payload = null
  const credentials = {
    async readRecord() {
      return payload === null ? null : { kind: 'grant', payload }
    },
    async modifyRecord(_key, mutate) {
      const record = await mutate()
      writes.push(record)
      payload = record.payload
      return record
    },
    async deleteRecord() {
      payload = null
    }
  }
  const store = new SecretStore({ credentials, file: null })
  await store.load()
  assert.equal(store.mode, 'credentials')
  await store.set('acc_1', { password: 'p' })
  assert.equal(writes.length, 1)
  assert.deepEqual(payload.map.acc_1, { password: 'p' })
  const reopened = new SecretStore({ credentials, file: null })
  await reopened.load()
  assert.equal(reopened.field('acc_1', 'password'), 'p')
})
