import test from 'node:test'
import assert from 'node:assert/strict'
import {
  derivePlatform,
  detectFormat,
  normalizeHeader,
  parseCredentialCsv,
  parseCsv,
  toCsv
} from '../lib/importers/csv.js'

test('parseCsv 处理引号、逗号、换行、BOM、CRLF', () => {
  const text = '\uFEFFa,b\r\n"x, y","line1\nline2"\r\n"he said ""hi""",z\r\n'
  const rows = parseCsv(text)
  assert.deepEqual(rows, [
    ['a', 'b'],
    ['x, y', 'line1\nline2'],
    ['he said "hi"', 'z']
  ])
})

test('toCsv 转义后再解析能还原', () => {
  const rows = [['a', 'b,c'], ['quote"inside', 'new\nline']]
  assert.deepEqual(parseCsv(toCsv(rows)), rows)
})

test('normalizeHeader 去掉空白/下划线/连字符', () => {
  assert.equal(normalizeHeader('Login URI'), 'loginuri')
  assert.equal(normalizeHeader('login_uri'), 'loginuri')
  assert.equal(normalizeHeader(' User-Name '), 'username')
})

test('detectFormat 认出各家导出的表头', () => {
  assert.equal(detectFormat(['name', 'url', 'username', 'password', 'note']), 'Chrome / Edge')
  assert.equal(detectFormat(['folder', 'favorite', 'type', 'name', 'notes', 'fields', 'reprompt', 'login_uri', 'login_username', 'login_password', 'login_totp']), 'Bitwarden')
  assert.equal(detectFormat(['url', 'username', 'password', 'httpRealm', 'formActionOrigin', 'guid']), 'Firefox')
  assert.equal(detectFormat(['url', 'username', 'password', 'totp', 'extra', 'name', 'grouping', 'fav']), 'LastPass')
  assert.equal(detectFormat(['Title', 'URL', 'Username', 'Password', 'Notes', 'OTPAuth']), 'Safari / 密码 App')
  assert.equal(detectFormat(['Group', 'Title', 'Username', 'Password', 'URL']), 'KeePassXC')
})

test('parseCredentialCsv：Chrome 格式', () => {
  const csv = [
    'name,url,username,password,note',
    'GitHub,https://github.com,me@example.com,hunter2,工作',
    'OpenAI,https://platform.openai.com,me@example.com,sk-secret,',
    ',https://example.com/,anon,pass123,'
  ].join('\r\n')
  const result = parseCredentialCsv(csv)
  assert.equal(result.format, 'Chrome / Edge')
  assert.equal(result.entries.length, 3)
  assert.equal(result.entries[0].platform, 'GitHub')
  assert.equal(result.entries[0].username, 'me@example.com')
  assert.equal(result.entries[0].password, 'hunter2')
  assert.equal(result.entries[0].note, '工作')
  assert.equal(result.entries[1].platform, 'OpenAI')
  assert.equal(result.entries[2].platform, 'example.com')
})

test('parseCredentialCsv：Safari 格式带 OTPAuth', () => {
  const csv = [
    'Title,URL,Username,Password,Notes,OTPAuth',
    'Example,https://example.com,alice,pw1,备注,otpauth://totp/Example?secret=ABC'
  ].join('\n')
  const result = parseCredentialCsv(csv)
  assert.equal(result.format, 'Safari / 密码 App')
  assert.equal(result.entries[0].totp.startsWith('otpauth://'), true)
})

test('parseCredentialCsv：Bitwarden 格式', () => {
  const csv = [
    'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp',
    ',0,login,My Site,,,0,https://mysite.test,bob,bob-pass,'
  ].join('\n')
  const result = parseCredentialCsv(csv)
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].label, 'My Site')
  assert.equal(result.entries[0].url, 'https://mysite.test/')
})

test('parseCredentialCsv：跳过无密码行、文件内去重', () => {
  const csv = [
    'name,url,username,password',
    'A,https://a.test,u1,',
    'B,https://b.test,u2,p2',
    'B again,https://b.test,u2,p2'
  ].join('\n')
  const result = parseCredentialCsv(csv)
  assert.equal(result.entries.length, 1)
  assert.equal(result.skipped.length, 2)
  assert.equal(result.skipped[0].reason, '没有密码')
})

test('parseCredentialCsv：认不出列时报错', () => {
  assert.throws(() => parseCredentialCsv('foo,bar\n1,2'), /认不出这些列/)
  assert.throws(() => parseCredentialCsv(''), /空/)
})

test('derivePlatform 用已知映射，退化到域名', () => {
  assert.equal(derivePlatform('https://github.com/login'), 'GitHub')
  assert.equal(derivePlatform('https://platform.openai.com/api-keys'), 'OpenAI')
  assert.equal(derivePlatform('https://sub.example.org/x'), 'example.org')
  assert.equal(derivePlatform('', '手写平台'), '手写平台')
  assert.equal(derivePlatform('', ''), '其他')
})
