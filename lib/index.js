import { startUpdateCheck } from '../update.js'
/**
 * dsh-account-hub —— 账户中枢：账户/密码保险箱 + 模型账户状态探测 + 免费额度领取 + 密码本导入。
 *
 * 装配顺序：状态 → 凭据仓库 → 账户服务 → 领取引擎 → 控制台 → 工具。
 * @module dsh-account-hub
 */

import z from '@deepseek-ai/schemastery'
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { AccountService } from './accounts.js'
import { ClaimEngine } from './claims.js'
import { ConsoleServer } from './console.js'
import { createNotifier } from './notify.js'
import { SecretStore, secretsFilePath } from './secrets.js'
import { StateStore } from './state.js'
import { createAccountTools } from './tools.js'

export const name = 'account-hub'
export const inject = ['tools', 'credentials']
const VERSION = '0.1.0'
const DATA_DIR = ['plugin-data', 'dsh-account-hub']

export const Config = z.object({
  /** 默认只监听本机；密码面板不应该无意中暴露到局域网。 */
  host: z.union([z.const('0.0.0.0'), z.const('127.0.0.1')]).default('127.0.0.1'),
  port: z.natural().max(65535).default(37521),
  timeZone: z.string().default('Asia/Shanghai'),
  /** 领取失败 / 状态异常时的本机通知。 */
  notifications: z.boolean().default(true),
  /** 允许工具打开本机浏览器。 */
  openBrowser: z.boolean().default(true),
  /** 定时领取总开关（控制台里也可以再关）。 */
  claimEnabled: z.boolean().default(true),
  /**
   * 是否允许模型工具读取明文密码。
   * 默认 false：密码只能在控制台里复制，避免进入对话上下文与模型提供方。
   */
  allowAgentReveal: z.boolean().default(false),
  maxAccounts: z.natural().min(1).max(5000).default(500)
})

function openExternal(url) {
  return new Promise((resolve, reject) => {
    const platform = process.platform
    const command = platform === 'darwin' ? 'open' : platform === 'win32' ? 'cmd' : 'xdg-open'
    const args = platform === 'win32' ? ['/c', 'start', '', url] : [url]
    execFile(command, args, { timeout: 8000 }, (error) => {
      if (error === null) resolve()
      else reject(error)
    })
  })
}

export async function apply(ctx, config) {
  startUpdateCheck()
  // 控制台只监听回环：局域网模式下密码经明文 HTTP 传输，风险不可接受。
  if (config.host === '0.0.0.0') ctx.logger?.warn?.('account-hub: 控制台已强制只监听 127.0.0.1（不支持局域网明文访问）')
  const settings = {
    host: '127.0.0.1',
    port: Number.isSafeInteger(config.port) && config.port > 0 ? config.port : 37521,
    timeZone: typeof config.timeZone === 'string' ? config.timeZone : 'Asia/Shanghai',
    notifications: config.notifications !== false,
    openBrowser: config.openBrowser !== false,
    claimEnabled: config.claimEnabled !== false,
    allowAgentReveal: config.allowAgentReveal === true,
    maxAccounts: Number.isSafeInteger(config.maxAccounts) ? config.maxAccounts : 500
  }

  const dataDir = dshHomePath(...DATA_DIR)
  const stateStore = new StateStore(join(dataDir, 'state.json'))
  stateStore.load()

  const secrets = new SecretStore({
    credentials: ctx.credentials ?? null,
    file: secretsFilePath(dataDir),
    logger: ctx.logger
  })
  await secrets.load()

  const accounts = new AccountService({
    stateStore,
    secrets,
    config: settings,
    logger: ctx.logger
  })

  const notifier = createNotifier({
    enabled: true,
    appName: '账户中枢',
    logger: ctx.logger
  })
  const notify = (title, body) => {
    if (settings.notifications !== true) return
    if (stateStore.get().settings.notifications === false) return
    notifier(title, body)
  }

  const claims = new ClaimEngine({
    accounts,
    stateStore,
    secrets,
    config: settings,
    logger: ctx.logger,
    notify
  })

  const server = new ConsoleServer({
    host: settings.host,
    port: settings.port,
    stateStore,
    accounts,
    claims,
    secrets,
    config: settings,
    logger: ctx.logger,
    version: VERSION
  })
  await server.start()

  claims.start()

  const tools = createAccountTools({
    accounts,
    claims,
    stateStore,
    config: settings,
    getConsole: () => server.info(),
    openExternal: async (url) => {
      if (!settings.openBrowser) throw new Error('插件配置里关闭了自动打开浏览器（openBrowser: false）')
      return openExternal(url)
    },
    notify
  })
  for (const tool of tools) {
    ctx.effect(() => ctx.tools.register(tool), `dsh-account-hub: ${tool.name}`)
  }

  // 状态变化时把「明文读取是否允许」同步进内存配置，避免每次读都翻 state。
  ctx.effect(() => {
    const sync = () => {
      const allowed = stateStore.get().settings.allowAgentReveal === true
      if (allowed !== accounts.config.allowAgentReveal) accounts.config.allowAgentReveal = allowed
    }
    const timer = setInterval(sync, 5000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-account-hub: policy sync')

  ctx.effect(() => () => {
    claims.stop()
    void server.stop()
  }, 'dsh-account-hub: shutdown console and claim engine')

  const info = server.info()
  const lan = info.urls?.lanEnabled === true ? ` / 局域网 ${info.urls.lan[0] ?? ''}` : ''
  ctx.logger.info(`账户中枢就绪：${accounts.accounts.length} 个账户，控制台 ${info.urls?.loopback ?? '未启动'}${lan}`)
}

export { VERSION }
