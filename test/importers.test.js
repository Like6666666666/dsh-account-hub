import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountService } from '../lib/accounts.js'
import { chromiumSafeStorageKey, encryptChromiumValue } from '../lib/crypto.js'
import { collectEntries, entryKey, mergeEntries, scanSource } from '../lib/importers/index.js'
import {
  findInstallations,
  importChromium,
  readSafeStoragePassword,
  scanChromium
} from '../lib/importers/chromium.js'
import { importKeychainItems, listInternetPasswords, parseDumpKeychain } from '../lib/importers/keychain.js'
import { MemorySecretStore } from '../lib/secrets.js'
import { MemoryStateStore, fakeExecFile } from './helpers/fakes.js'

const SAFE_STORAGE = 'my-keychain-entry-password'
const KEY = chromiumSafeStorageKey(SAFE_STORAGE)

function fakeHome() {
  const home = mkdtempSync(join(tmpdir(), 'dsh-hub-home-'))
  const profile = join(home, 'Library/Application Support/Google/Chrome/Default')
  mkdirSync(profile, { recursive: true })
  writeFileSync(join(profile, 'Login Data'), 'not-a-real-sqlite-file')
  const edge = join(home, 'Library/Application Support/Microsoft Edge/Profile 1')
  mkdirSync(edge, { recursive: true })
  writeFileSync(join(edge, 'Login Data'), 'x')
  return home
}

function chromiumExec(rows) {
  const sqliteJson = JSON.stringify(rows)
  return fakeExecFile([
    {
      match: (file, args) => file === 'security' && args.includes('find-generic-password'),
      stdout: `${SAFE_STORAGE}\n`
    },
    { match: (file) => file === 'sqlite3', stdout: sqliteJson }
  ])
}

function row(origin, username, password) {
  const encrypted = encryptChromiumValue(password, KEY, { origin })
  return { origin_url: origin, username_value: username, enc_hex: encrypted.toString('hex'), signon_realm: origin }
}

test('findInstallations 发现 Chrome 与 Edge 的 profile', () => {
  const home = fakeHome()
  const installations = findInstallations({ homeDir: home, platform: 'darwin' })
  const chrome = installations.find((item) => item.id === 'chrome')
  const edge = installations.find((item) => item.id === 'edge')
  assert.equal(chrome.available, true)
  assert.deepEqual(chrome.profiles.map((item) => item.name), ['Default'])
  assert.equal(edge.available, true)
  assert.deepEqual(edge.profiles.map((item) => item.name), ['Profile 1'])
  const brave = installations.find((item) => item.id === 'brave')
  assert.equal(brave.available, false)
})

test('scanChromium 只统计条数，不返回密码', async () => {
  const home = fakeHome()
  const exec = chromiumExec([row('https://github.com', 'me@example.com', 'gh-pass')])
  const result = await scanChromium({ homeDir: home, platform: 'darwin', execFileImpl: exec })
  assert.equal(result.total >= 2, true)
  assert.equal(JSON.stringify(result).includes('gh-pass'), false)
})

test('importChromium 解出明文并能映射出平台名', async () => {
  const home = fakeHome()
  const exec = chromiumExec([
    row('https://github.com', 'me@example.com', 'gh-pass'),
    row('https://platform.openai.com', 'me@example.com', 'oa-pass')
  ])
  const result = await importChromium({ homeDir: home, platform: 'darwin', execFileImpl: exec })
  assert.equal(result.entries.length >= 2, true)
  const github = result.entries.find((item) => item.origin === undefined && item.url === 'https://github.com')
  assert.ok(github)
  assert.equal(github.password, 'gh-pass')
  assert.equal(github.platform, 'GitHub')
  assert.equal(github.username, 'me@example.com')
  assert.match(github.note, /Google Chrome/)
  assert.equal(result.failures.length, 0)
})

test('importChromium 解不开时记入 failures 而不是抛错', async () => {
  const home = fakeHome()
  const otherKey = chromiumSafeStorageKey('different-password')
  const broken = encryptChromiumValue('nope', otherKey, { origin: 'https://x.test' })
  const exec = chromiumExec([
    { origin_url: 'https://x.test', username_value: 'u', enc_hex: broken.toString('hex'), signon_realm: '' }
  ])
  const result = await importChromium({ homeDir: home, platform: 'darwin', execFileImpl: exec })
  assert.equal(result.entries.length, 0)
  assert.equal(result.failures.length >= 1, true)
  assert.match(result.failures[0].reason, /解密失败/)
})

test('非 macOS 直接说明无法解密，并指向 CSV', async () => {
  const home = fakeHome()
  const exec = chromiumExec([])
  await assert.rejects(
    () => readSafeStoragePassword({ installation: { safeStorageService: 'Chrome Safe Storage', safeStorageAccount: 'Chrome' }, execFileImpl: exec, platform: 'win32' }),
    /请改用「导出密码 CSV」/
  )
  await assert.rejects(() => importChromium({ homeDir: home, platform: 'win32', execFileImpl: exec }), /DPAPI|CSV/)
})

test('没有安装浏览器时给出清晰提示', async () => {
  const empty = mkdtempSync(join(tmpdir(), 'dsh-hub-empty-'))
  await assert.rejects(() => importChromium({ homeDir: empty, platform: 'darwin', execFileImpl: chromiumExec([]) }), /没在这台电脑上找到/)
})

test('parseDumpKeychain 只保留 inet 条目并解出字段', () => {
  const dump = [
    'keychain: "/Users/me/Library/Keychains/login.keychain-db"',
    'version: 512',
    'class: "inet"',
    'attributes:',
    '    "acct"<blob>="me@example.com"',
    '    "ptcl"<uint32>="htps"',
    '    "srvr"<blob>="github.com"',
    'class: "genp"',
    'attributes:',
    '    "acct"<blob>="other"',
    'class: "inet"',
    'attributes:',
    '    "acct"<blob>="bob"',
    '    "srvr"<blob>=0x6578616d706c652e636f6d',
    '    "ptcl"<uint32>="http"'
  ].join('\n')
  const items = parseDumpKeychain(dump)
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], { server: 'github.com', account: 'me@example.com', protocol: 'htps', path: '', port: '' })
  assert.equal(items[1].server, 'example.com')
  assert.equal(items[1].account, 'bob')
})

test('listInternetPasswords 返回带 url/platform 的条目', async () => {
  const exec = fakeExecFile([
    { match: (file, args) => file === 'security' && args[0] === 'default-keychain', stdout: '    "/Users/me/Library/Keychains/login.keychain-db"\n' },
    {
      match: (file, args) => file === 'security' && args[0] === 'dump-keychain',
      stdout: 'class: "inet"\nattributes:\n    "acct"<blob>="me"\n    "srvr"<blob>="github.com"\n    "ptcl"<uint32>="htps"\n'
    }
  ])
  const result = await listInternetPasswords({ execFileImpl: exec, platform: 'darwin' })
  assert.equal(result.keychain, '/Users/me/Library/Keychains/login.keychain-db')
  assert.equal(result.items.length, 1)
  assert.equal(result.items[0].url, 'https://github.com')
  assert.equal(result.items[0].platform, 'GitHub')
})

test('importKeychainItems 逐条读取并在失败时记录', async () => {
  const exec = fakeExecFile([
    {
      match: (file, args) => file === 'security' && args[0] === 'find-internet-password' && args.includes('ok.test'),
      stdout: 'password-ok\n'
    },
    {
      match: (file, args) => file === 'security' && args[0] === 'find-internet-password',
      error: Object.assign(new Error('User canceled'), { code: 1 }),
      stderr: 'User canceled'
    }
  ])
  const result = await importKeychainItems({
    items: [
      { server: 'ok.test', account: 'u1', protocol: 'htps', url: 'https://ok.test' },
      { server: 'bad.test', account: 'u2', protocol: 'htps', url: 'https://bad.test' }
    ],
    execFileImpl: exec
  })
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].password, 'password-ok')
  assert.equal(result.entries[0].label, 'ok.test')
  assert.equal(result.failures.length, 1)
  assert.match(result.failures[0].reason, /请确认在系统弹窗里点了「允许」/)
})

test('scanSource 支持 chromium / keychain，未知来源报错', async () => {
  const home = fakeHome()
  const chromium = await scanSource('chromium', { homeDir: home, platform: 'darwin', execFileImpl: chromiumExec([row('https://a.test', 'u', 'p')]) })
  assert.equal(chromium.source, 'chromium')
  assert.equal(chromium.items.some((item) => item.id === 'chrome' && item.selectable === true), true)

  const exec = fakeExecFile([
    { match: (file, args) => file === 'security' && args[0] === 'default-keychain', stdout: '"/tmp/login.keychain-db"\n' },
    { match: (file, args) => file === 'security' && args[0] === 'dump-keychain', stdout: 'class: "inet"\nattributes:\n    "acct"<blob>="u"\n    "srvr"<blob>="b.test"\n' }
  ])
  const keychain = await scanSource('keychain', { execFileImpl: exec, platform: 'darwin' })
  assert.equal(keychain.total, 1)
  assert.equal(keychain.items[0].selectable, true)

  await assert.rejects(() => scanSource('nope'), /不支持的导入来源/)
})

test('collectEntries 处理 CSV 文本', async () => {
  const csv = 'name,url,username,password\nGitHub,https://github.com,me@x.com,p1\n'
  const result = await collectEntries('csv', { text: csv })
  assert.equal(result.entries.length, 1)
  assert.equal(result.entries[0].password, 'p1')
  assert.equal(result.meta.format, 'Chrome / Edge')
  await assert.rejects(() => collectEntries('csv', { text: '  ' }), /CSV 内容为空/)
})

test('entryKey 优先用 host + 用户名', () => {
  assert.equal(entryKey({ url: 'https://www.github.com/x', username: 'Me@X.com' }), 'host:github.com|me@x.com')
  assert.equal(entryKey({ url: '', platform: 'GitHub', username: 'Me' }), 'platform:github|me')
})

async function service() {
  const stateStore = new MemoryStateStore()
  const secrets = new MemorySecretStore()
  const accounts = new AccountService({ stateStore, secrets, config: {} })
  return { stateStore, secrets, accounts }
}

test('mergeEntries：dryRun 不写库', async () => {
  const { accounts } = await service()
  const plan = await mergeEntries(accounts, [
    { platform: 'GitHub', label: 'GitHub', url: 'https://github.com', username: 'me@x.com', password: 'p1' }
  ], { dryRun: true })
  assert.equal(plan.created.length, 1)
  assert.equal(accounts.accounts.length, 0)
  assert.match(plan.summary, /还没有写入/)
})

test('mergeEntries：真正写入并跳过重复', async () => {
  const { accounts, secrets } = await service()
  const entries = [
    { platform: 'GitHub', label: 'GitHub', url: 'https://github.com', username: 'me@x.com', password: 'p1' },
    { platform: 'GitHub', label: 'GitHub', url: 'https://www.github.com/', username: 'ME@x.com', password: 'p1-again' },
    { platform: 'OpenAI', label: 'OpenAI', url: 'https://platform.openai.com', username: 'me@x.com', password: 'p2', totp: 'ABC' }
  ]
  const result = await mergeEntries(accounts, entries, { sourceLabel: 'csv' })
  assert.equal(result.created.length, 2)
  assert.equal(result.duplicates.length, 1)
  assert.match(result.summary, /新增 2 条/)
  const stored = accounts.accounts.find((item) => item.platform === 'OpenAI')
  assert.equal(secrets.field(stored.id, 'password'), 'p2')
  assert.equal(secrets.field(stored.id, 'totp'), 'ABC')
  assert.equal(stored.source, 'csv')
  assert.equal(accounts.list({ platform: 'github' }).total, 1)
})

test('mergeEntries：无密码/无标识的条目算无效', async () => {
  const { accounts } = await service()
  const result = await mergeEntries(accounts, [
    { label: 'A', url: 'https://a.test', username: 'u', password: '' },
    { label: 'B', url: '', username: '', password: 'p' }
  ], { dryRun: true })
  assert.equal(result.invalid.length, 2)
  assert.equal(result.created.length, 0)
})
