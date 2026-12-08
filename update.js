/**
 * DSH 插件自更新检查（下载直链写死，更新可选，配置不丢）
 *
 * 做法：
 *  - 版本号只用来判断「有没有新版」：读仓库 main 分支的 package.json（固定地址）；
 *  - 下载地址是固定的 GitHub 归档直链，写死在本文件里；
 *  - 只做提示，不自动改写插件文件；用户解压覆盖插件目录即可；
 *  - 插件配置存在 DSH 自己的配置里（不在插件目录），覆盖更新不会清掉。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'

const CFG = {
  repo: 'Like6666666666/dsh-account-hub',
  name: '账户中枢',
  version: '0.1.1',
  archive: 'https://github.com/Like6666666666/dsh-account-hub/archive/refs/heads/main.zip',
  page: 'https://github.com/Like6666666666/dsh-account-hub',
  interval: 24 * 60 * 60 * 1000,
}

const STATE_DIR = path.join(os.homedir(), '.dsh')
const STATE_FILE = path.join(STATE_DIR, 'plugin-update-state.json')

function readState() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {} } catch { return {} }
}

function writeState(s) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true })
    fs.writeFileSync(STATE_FILE, JSON.stringify(s, null, 2))
  } catch { /* 状态写不进去不影响功能 */ }
}

function cmp(a, b) {
  const pa = String(a || '').match(/(\d+)\.(\d+)\.(\d+)/)
  const pb = String(b || '').match(/(\d+)\.(\d+)\.(\d+)/)
  if (!pa || !pb) return 0
  for (let i = 1; i <= 3; i++) {
    if (+pa[i] !== +pb[i]) return +pa[i] > +pb[i] ? 1 : -1
  }
  return 0
}

function notify(title, body) {
  try {
    if (process.platform === 'darwin') {
      const safe = String(body).replace(/\n/g, ' · ')
      execFile('osascript', ['-e', `display notification ${JSON.stringify(safe)} with title ${JSON.stringify(title)}`], () => {})
    } else if (process.platform === 'linux') {
      execFile('notify-send', ['-a', 'DSH', '--', title, body], () => {})
    } else {
      console.log(`[DSH] ${title}\n${body}`)
    }
  } catch { /* 没有通知通道时静默 */ }
}

/** 当前版本 */
export function version() {
  return CFG.version
}

/** 当前固定下载直链（zip 归档） */
export function downloadUrl() {
  return CFG.archive
}

/**
 * 检查更新。
 * @param {{silent?: boolean}} opts silent 默认 true：一天最多查一次，只有发现新版才提示。
 * @returns {Promise<{current:string,latest:string,newer:boolean,error?:string}>}
 */
export async function checkUpdate({ silent = true } = {}) {
  const state = readState()
  const key = CFG.repo
  const now = Date.now()
  if (silent && state[key] && now - (state[key].at || 0) < CFG.interval) return state[key]
  try {
    const res = await fetch(`https://raw.githubusercontent.com/${CFG.repo}/main/package.json`, {
      headers: { 'User-Agent': 'dsh-plugin-updater' },
    })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    const pkg = await res.json()
    const latest = String(pkg.version || '')
    if (!latest) throw new Error('版本号缺失')
    const newer = cmp(latest, CFG.version) > 0
    state[key] = { at: now, current: CFG.version, latest, newer }
    writeState(state)
    if (newer) {
      notify(
        `${CFG.name}插件有新版本 v${latest}`,
        `当前 v${CFG.version}。下载：${CFG.archive}\n解压后覆盖插件目录并重启 DSH 即可；插件配置保存在 DSH 配置里，不会丢失。`
      )
    }
    return state[key]
  } catch (e) {
    return { current: CFG.version, latest: CFG.version, newer: false, error: String((e && e.message) || e) }
  }
}

/** 宿主加载插件时调用：3 秒后静默检查一次，不阻塞启动 */
export function startUpdateCheck() {
  const t = setTimeout(() => { checkUpdate().catch(() => {}) }, 3000)
  if (t && typeof t.unref === 'function') t.unref()
}
