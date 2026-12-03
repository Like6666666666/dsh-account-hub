import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chromiumSafeStorageKey,
  decryptChromiumValue,
  encryptChromiumValue,
  maskSecret,
  openJson,
  passwordStrength,
  secretFingerprint,
  sealJson,
  sha256Hex
} from '../lib/crypto.js'

const PASSWORD = 'correct-horse-battery-staple'
const KEY = chromiumSafeStorageKey(PASSWORD)

test('Chromium v10 密文能用自己的钥匙串口令解开', () => {
  const encrypted = encryptChromiumValue('hunter2', KEY)
  const result = decryptChromiumValue(encrypted, KEY)
  assert.deepEqual(result, { ok: true, value: 'hunter2' })
})

test('Chromium 解密会剥掉 32 字节域名哈希前缀', () => {
  const origin = 'https://github.com'
  const encrypted = encryptChromiumValue('s3cret-pass', KEY, { origin })
  const result = decryptChromiumValue(encrypted, KEY, { origin })
  assert.equal(result.ok, true)
  assert.equal(result.value, 's3cret-pass')
})

test('口令不对时解密失败而不是返回垃圾', () => {
  const encrypted = encryptChromiumValue('hunter2', KEY)
  const wrongKey = chromiumSafeStorageKey('some-other-password')
  const result = decryptChromiumValue(encrypted, wrongKey)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'decrypt_failed')
})

test('支持用口令字符串 + 多次迭代尝试（1003 / 1）', () => {
  const legacyKey = chromiumSafeStorageKey(PASSWORD, 1)
  const encrypted = encryptChromiumValue('legacy-pass', legacyKey)
  const result = decryptChromiumValue(encrypted, PASSWORD, { iterations: [1003, 1] })
  assert.equal(result.ok, true)
  assert.equal(result.value, 'legacy-pass')
})

test('v20（App-Bound）明确拒绝，不瞎猜', () => {
  const encrypted = Buffer.concat([Buffer.from('v20', 'latin1'), Buffer.alloc(32)])
  const result = decryptChromiumValue(encrypted, KEY)
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'app_bound_unsupported')
})

test('未知版本前缀与过短数据都有明确原因', () => {
  assert.equal(decryptChromiumValue(Buffer.from('xyz'), KEY).reason, 'too_short')
  assert.equal(decryptChromiumValue(Buffer.concat([Buffer.from('v99', 'latin1'), Buffer.alloc(16)]), KEY).reason, 'unknown_version')
})

test('遮罩不泄露全文', () => {
  const masked = maskSecret('abcdefghijklmnop')
  assert.equal(masked.startsWith('abc'), true)
  assert.equal(masked.includes('defghij'), false)
  assert.equal(maskSecret('short'), '•••••')
  assert.equal(maskSecret(''), '')
})

test('指纹稳定且不含明文', () => {
  const a = secretFingerprint('hunter2')
  const b = secretFingerprint('hunter2')
  const c = secretFingerprint('hunter3')
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(a.startsWith('sha256:'), true)
  assert.equal(a.includes('hunter2'), false)
  assert.equal(sha256Hex('x').length, 64)
})

test('密码强度只做提示，不越界', () => {
  assert.equal(passwordStrength('').score, 0)
  assert.equal(passwordStrength('abc').score <= 1, true)
  assert.equal(passwordStrength('Tr0ub4dor&3-long-pass').score >= 3, true)
})

test('sealJson / openJson 往返，且篡改会被发现', () => {
  const key = Buffer.alloc(32, 7)
  const value = { map: { acc_1: { password: 'p' } }, updatedAt: 1 }
  const sealed = sealJson(value, key)
  assert.deepEqual(openJson(sealed, key), value)
  const parts = sealed.split('.')
  const tampered = [parts[0], parts[1], parts[2], parts[3].slice(0, -4) + 'AAAA'].join('.')
  assert.throws(() => openJson(tampered, key))
  assert.throws(() => openJson('nonsense', key))
})
