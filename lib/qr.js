/**
 * 二维码：把手机控制台 URL 变成可直接扫描的 SVG。
 * 基于 qrcode-generator（MIT，Kazuhiko Arase），仅做 SVG 渲染。
 * @module dsh-microsoft-todo/qr
 */

import qrcode from './vendor/qrcode.js'

/** 生成模块矩阵（true = 黑块），便于测试或自绘。 */
export function qrMatrix(text, { ecc = 'M' } = {}) {
  const qr = qrcode(0, ecc)
  qr.addData(String(text), 'Byte')
  qr.make()
  const count = qr.getModuleCount()
  const rows = []
  for (let y = 0; y < count; y += 1) {
    const row = []
    for (let x = 0; x < count; x += 1) row.push(qr.isDark(y, x))
    rows.push(row)
  }
  return rows
}

/** SVG 字符串（自带 4 模块静区）。 */
export function qrSvg(text, { size = 240, margin = 4, dark = '#0b1220', light = '#ffffff', ecc = 'M' } = {}) {
  const rows = qrMatrix(text, { ecc })
  const count = rows.length
  const total = count + margin * 2
  let path = ''
  for (let y = 0; y < count; y += 1) {
    for (let x = 0; x < count; x += 1) {
      if (rows[y][x]) path += `M${x + margin} ${y + margin}h1v1h-1z`
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${total} ${total}" role="img" aria-label="控制台二维码">`,
    `<rect width="${total}" height="${total}" fill="${light}"/>`,
    `<path d="${path}" fill="${dark}"/>`,
    '</svg>'
  ].join('')
}

/** data: URL，给 <img src> 直接用。 */
export function qrDataUrl(text, options = {}) {
  return `data:image/svg+xml;base64,${Buffer.from(qrSvg(text, options)).toString('base64')}`
}
