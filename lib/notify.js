/**
 * 本机系统通知（可选）：领取任务失败、密钥过期提醒用。
 * @module dsh-account-hub/notify
 */

import { execFile } from 'node:child_process'

function escapeAppleScript(text) {
  return String(text).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r?\n/g, '\\n').slice(0, 400)
}

/** 创建通知函数；失败只记日志，不影响领取结果。 */
export function createNotifier({ enabled = true, appName = '账户中枢', logger } = {}) {
  return (title, body) => {
    if (!enabled) return
    const safeTitle = String(title ?? appName).slice(0, 120)
    const safeBody = String(body ?? '').slice(0, 500)
    try {
      if (process.platform === 'darwin') {
        const script = `display notification "${escapeAppleScript(safeBody)}" with title "${escapeAppleScript(appName)}" subtitle "${escapeAppleScript(safeTitle)}"`
        execFile('osascript', ['-e', script], { timeout: 5000 }, (error) => {
          if (error !== null && logger?.warn !== undefined) logger.warn('notification failed:', error.message)
        })
      } else if (process.platform === 'linux') {
        execFile('notify-send', ['-a', `DSH ${appName}`, safeTitle, safeBody], { timeout: 5000 }, () => {})
      }
    } catch (error) {
      if (logger?.warn !== undefined) logger.warn('notification failed:', error)
    }
  }
}
