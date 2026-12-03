import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addLocalDays,
  formatDateTime,
  isValidTimeZone,
  localDateKey,
  localParts,
  nextDailyRun,
  normalizeTimeZone,
  parseTimeOfDay,
  relativeTime,
  startOfLocalDay,
  zonedToEpoch
} from '../lib/time.js'

const TZ = 'Asia/Shanghai'
const iso = (epoch) => new Date(epoch).toISOString()

test('zonedToEpoch 把上海墙钟时间换算成 UTC', () => {
  const epoch = zonedToEpoch({ year: 2026, month: 11, day: 29, hour: 9, minute: 0 }, TZ)
  assert.equal(iso(epoch), '2026-11-29T01:00:00.000Z')
})

test('localParts / formatDateTime 与配置时区一致', () => {
  const epoch = Date.UTC(2026, 10, 29, 1, 5)
  const parts = localParts(epoch, TZ)
  assert.equal(parts.year, 2026)
  assert.equal(parts.hour, 9)
  assert.equal(parts.minute, 5)
  assert.equal(formatDateTime(epoch, TZ), '2026-11-29 09:05')
  assert.equal(localDateKey(epoch, TZ), '2026-11-29')
})

test('startOfLocalDay 落在本地 00:00', () => {
  const epoch = Date.UTC(2026, 10, 29, 15, 30)
  assert.equal(iso(startOfLocalDay(epoch, TZ)), '2026-11-28T16:00:00.000Z')
})

test('nextDailyRun：当天未到点取今天，已过点取明天', () => {
  const clock = { hour: 9, minute: 0 }
  const morning = zonedToEpoch({ year: 2026, month: 11, day: 29, hour: 8 }, TZ)
  assert.equal(iso(nextDailyRun(clock, TZ, morning)), '2026-11-29T01:00:00.000Z')

  const noon = zonedToEpoch({ year: 2026, month: 11, day: 29, hour: 12 }, TZ)
  assert.equal(iso(nextDailyRun(clock, TZ, noon)), '2026-11-30T01:00:00.000Z')
})

test('nextDailyRun 跨月', () => {
  const at = zonedToEpoch({ year: 2026, month: 11, day: 30, hour: 23 }, TZ)
  assert.equal(iso(nextDailyRun({ hour: 6, minute: 30 }, TZ, at)), '2026-11-30T22:30:00.000Z')
})

test('addLocalDays 跨月/跨年', () => {
  const epoch = zonedToEpoch({ year: 2026, month: 12, day: 31, hour: 10 }, TZ)
  assert.equal(formatDateTime(addLocalDays(epoch, 1, TZ), TZ), '2027-01-01 10:00')
  assert.equal(formatDateTime(addLocalDays(epoch, -31, TZ), TZ), '2026-11-30 10:00')
})

test('时区名归一化：Windows 名与非法值', () => {
  assert.equal(normalizeTimeZone('China Standard Time'), 'Asia/Shanghai')
  assert.equal(normalizeTimeZone('Mars/Olympus'), 'Asia/Shanghai')
  assert.equal(normalizeTimeZone('', 'UTC'), 'UTC')
  assert.equal(isValidTimeZone(TZ), true)
  assert.equal(isValidTimeZone('Nope/Zone'), false)
})

test('parseTimeOfDay 校验范围', () => {
  assert.deepEqual(parseTimeOfDay('9:05'), { hour: 9, minute: 5 })
  assert.deepEqual(parseTimeOfDay('23:59:30'), { hour: 23, minute: 59 })
  assert.equal(parseTimeOfDay('24:00'), null)
  assert.equal(parseTimeOfDay('abc'), null)
  assert.equal(parseTimeOfDay(undefined), null)
})

test('relativeTime 的几档文案', () => {
  const now = Date.now()
  assert.equal(relativeTime(now, now), '刚刚')
  assert.equal(relativeTime(now - 5 * 60_000, now), '5 分钟前')
  assert.equal(relativeTime(now - 3 * 3_600_000, now), '3 小时前')
  assert.equal(relativeTime(now - 5 * 86_400_000, now), '5 天前')
  assert.equal(relativeTime(null), '从未')
})
