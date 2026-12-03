/**
 * 时间工具：账户/领取任务的“本地时间”一律按插件配置的 IANA 时区解释。
 *
 * 不依赖 Temporal（DSH 运行时默认没有开启），用 Intl.DateTimeFormat 做时区换算。
 * 换算思路与同作者的 dsh-microsoft-todo 保持一致，便于两个插件行为相同。
 * @module dsh-account-hub/time
 */

/** 常见 Windows 时区名 → IANA，用户从系统设置里复制过来的值也能用。 */
const WINDOWS_ZONES = {
  UTC: 'UTC',
  'China Standard Time': 'Asia/Shanghai',
  'Taipei Standard Time': 'Asia/Taipei',
  'Hong Kong Standard Time': 'Asia/Hong_Kong',
  'Singapore Standard Time': 'Asia/Singapore',
  'Tokyo Standard Time': 'Asia/Tokyo',
  'Korea Standard Time': 'Asia/Seoul',
  'India Standard Time': 'Asia/Kolkata',
  'GMT Standard Time': 'Europe/London',
  'W. Europe Standard Time': 'Europe/Berlin',
  'Romance Standard Time': 'Europe/Paris',
  'Russian Standard Time': 'Europe/Moscow',
  'Eastern Standard Time': 'America/New_York',
  'Central Standard Time': 'America/Chicago',
  'Mountain Standard Time': 'America/Denver',
  'Pacific Standard Time': 'America/Los_Angeles',
  'AUS Eastern Standard Time': 'Australia/Sydney',
  'New Zealand Standard Time': 'Pacific/Auckland'
}

const TIME_OF_DAY = /^(\d{1,2}):(\d{2})(?::\d{2})?$/
const formatterCache = new Map()

function formatterFor(timeZone) {
  let fmt = formatterCache.get(timeZone)
  if (fmt === undefined) {
    fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
    formatterCache.set(timeZone, fmt)
  }
  return fmt
}

export function isValidTimeZone(timeZone) {
  if (typeof timeZone !== 'string' || timeZone.trim() === '') return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(0)
    return true
  } catch {
    return false
  }
}

export function normalizeTimeZone(timeZone, fallback = 'Asia/Shanghai') {
  const value = typeof timeZone === 'string' ? timeZone.trim() : ''
  if (value !== '' && isValidTimeZone(value)) return value
  if (value !== '' && WINDOWS_ZONES[value] !== undefined) return WINDOWS_ZONES[value]
  if (isValidTimeZone(fallback)) return fallback
  return 'UTC'
}

/** 把时刻拆成指定时区的本地字段（weekday：周一=1 … 周日=7）。 */
export function localParts(epoch, timeZone) {
  const date = new Date(epoch)
  if (!Number.isFinite(date.getTime())) throw new Error(`invalid epoch: ${String(epoch)}`)
  const parts = formatterFor(normalizeTimeZone(timeZone)).formatToParts(date)
  const out = {}
  for (const part of parts) if (part.type !== 'literal') out[part.type] = part.value
  const year = Number(out.year)
  const month = Number(out.month)
  const day = Number(out.day)
  const hour = Number(out.hour)
  const minute = Number(out.minute)
  const second = Number(out.second)
  const weekday = ((new Date(Date.UTC(year, month - 1, day)).getUTCDay() + 6) % 7) + 1
  return { year, month, day, hour, minute, second, weekday }
}

function offsetAt(epoch, timeZone) {
  const p = localParts(epoch, timeZone)
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second)
  return asUtc - Math.floor(epoch / 1000) * 1000
}

/**
 * 本地墙钟时间 → UTC 毫秒。
 * 先按 UTC 猜一次，再用两次偏移修正；DST 跳过的钟点会落到下一个有效时刻。
 */
export function zonedToEpoch({ year, month, day, hour = 0, minute = 0, second = 0 }, timeZone) {
  const zone = normalizeTimeZone(timeZone)
  const target = Date.UTC(year, month - 1, day, hour, minute, second)
  const guess1 = target - offsetAt(target, zone)
  return target - offsetAt(guess1, zone)
}

export function startOfLocalDay(epoch, timeZone) {
  const p = localParts(epoch, timeZone)
  return zonedToEpoch({ ...p, hour: 0, minute: 0, second: 0 }, timeZone)
}

export function localDateKey(epoch, timeZone) {
  const p = localParts(epoch, timeZone)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

function pad(n) {
  return String(n).padStart(2, '0')
}

/** 2026-11-29 09:05（按给定 timeZone）。 */
export function formatDateTime(epoch, timeZone) {
  if (!Number.isFinite(epoch)) return ''
  const p = localParts(epoch, timeZone)
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`
}

/** 解析 "09:05" / "9:05" / "09:05:00"；非法返回 null。 */
export function parseTimeOfDay(value) {
  if (typeof value !== 'string') return null
  const match = TIME_OF_DAY.exec(value.trim())
  if (match === null) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return { hour, minute }
}

/** 在本地日历上加减天数（跨 DST 仍落在目标日的同一钟点）。 */
export function addLocalDays(epoch, days, timeZone) {
  const p = localParts(epoch, timeZone)
  const base = new Date(Date.UTC(p.year, p.month - 1, p.day + days, p.hour, p.minute, p.second))
  return zonedToEpoch(
    {
      year: base.getUTCFullYear(),
      month: base.getUTCMonth() + 1,
      day: base.getUTCDate(),
      hour: base.getUTCHours(),
      minute: base.getUTCMinutes(),
      second: base.getUTCSeconds()
    },
    timeZone
  )
}

/** 下一次「每天 HH:mm」的触发时刻（严格晚于 from）。 */
export function nextDailyRun(clock, timeZone, from = Date.now()) {
  const zone = normalizeTimeZone(timeZone)
  const p = localParts(from, zone)
  const todayCandidate = zonedToEpoch({ ...p, hour: clock.hour, minute: clock.minute, second: 0 }, zone)
  if (todayCandidate > from) return todayCandidate
  const tomorrow = localParts(addLocalDays(from, 1, zone), zone)
  return zonedToEpoch({ ...tomorrow, hour: clock.hour, minute: clock.minute, second: 0 }, zone)
}

/** 人类可读的相对时间：刚刚 / 3 分钟前 / 2 小时前 / 3 天前。 */
export function relativeTime(epoch, now = Date.now()) {
  if (!Number.isFinite(epoch)) return '从未'
  const delta = now - epoch
  if (delta < 0) return formatDateTime(epoch, 'Asia/Shanghai')
  if (delta < 60_000) return '刚刚'
  if (delta < 3_600_000) return `${Math.floor(delta / 60_000)} 分钟前`
  if (delta < 86_400_000) return `${Math.floor(delta / 3_600_000)} 小时前`
  if (delta < 30 * 86_400_000) return `${Math.floor(delta / 86_400_000)} 天前`
  return formatDateTime(epoch, 'Asia/Shanghai')
}
