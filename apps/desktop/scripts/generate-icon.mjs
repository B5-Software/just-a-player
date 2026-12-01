import { deflateSync } from 'node:zlib'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const output = resolve(fileURLToPath(import.meta.url), '../../build')
mkdirSync(output, { recursive: true })
const table = Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})
const crc = (bytes) => {
  let n = 0xffffffff
  for (const b of bytes) n = table[(n ^ b) & 255] ^ (n >>> 8)
  return (n ^ 0xffffffff) >>> 0
}
function chunk(type, data) {
  const b = Buffer.alloc(data.length + 12)
  b.writeUInt32BE(data.length)
  b.write(type, 4)
  data.copy(b, 8)
  b.writeUInt32BE(crc(b.subarray(4, -4)), b.length - 4)
  return b
}
function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size,
        ny = (y + 0.5) / size,
        index = y * (size * 4 + 1) + x * 4 + 1
      const dx = Math.max(0.23 - nx, 0, nx - 0.77),
        dy = Math.max(0.23 - ny, 0, ny - 0.77)
      const alpha = Math.max(0, Math.min(1, (0.23 - Math.hypot(dx, dy)) * size + 0.5))
      const wave = [
        { x: 0.3, h: 0.22 },
        { x: 0.5, h: 0.5 },
        { x: 0.7, h: 0.34 }
      ].some((b) => Math.abs(nx - b.x) < 0.045 && Math.abs(ny - 0.5) < b.h / 2)
      const blend = Math.min(1, (nx + ny) / 2)
      raw[index] = wave ? 255 : Math.round(132 + blend * 58)
      raw[index + 1] = wave ? 255 : Math.round(118 - blend * 38)
      raw[index + 2] = 255
      raw[index + 3] = Math.round(alpha * 255)
    }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
function macPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size)
  // Apple macOS App Icon HIG: 824x824 squircle centered on 1024x1024 canvas (~9.77% padding per side)
  const scale = 824 / 1024
  const half = scale / 2
  const cornerR = 0.225 * scale
  const shadowDy = 0.012
  const shadowBlur = 0.024
  const bars = [
    { x: -0.20, h: 0.24 },
    { x: 0.0, h: 0.50 },
    { x: 0.20, h: 0.36 }
  ]
  const barHalfW = 0.052 * scale
  const barCapR = barHalfW * 0.45
  const sdfRoundBox = (px, py, bx, by, r) => {
    const qx = Math.abs(px) - bx + r
    const qy = Math.abs(py) - by + r
    return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r
  }
  const aa = 1 / size
  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) / size
    const py = ny - 0.5
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size
      const px = nx - 0.5
      const index = y * (size * 4 + 1) + x * 4 + 1

      // Soft ambient drop shadow below the squircle
      const sdShadow = sdfRoundBox(px, py - shadowDy, half, half, cornerR)
      const shadowAlpha = sdShadow <= 0
        ? 0.22
        : sdShadow < shadowBlur * 2.2
          ? 0.22 * Math.exp(-((sdShadow / shadowBlur) ** 2) * 1.8)
          : 0

      // Main squircle body
      const sdBody = sdfRoundBox(px, py, half, half, cornerR)
      const bodyAlpha = Math.max(0, Math.min(1, 0.5 - sdBody / aa))

      if (bodyAlpha <= 0 && shadowAlpha <= 0.002) {
        continue
      }

      // Purple gradient inside inner box (matches brand palette)
      const ux = Math.max(0, Math.min(1, (px + half) / scale))
      const uy = Math.max(0, Math.min(1, (py + half) / scale))
      const blend = Math.min(1, (ux + uy) / 2)
      let r = 132 + blend * 58
      let g = 118 - blend * 38
      let b = 255

      // Subtle top inner sheen
      const sheen = Math.max(0, 1 - uy * 2.6) * 0.07
      r = Math.min(255, r + (255 - r) * sheen)
      g = Math.min(255, g + (255 - g) * sheen)

      // Crisp anti-aliased waveform bars
      let barCoverage = 0
      for (const bar of bars) {
        const sdBar = sdfRoundBox(px - bar.x * scale, py, barHalfW, (bar.h * scale) / 2, barCapR)
        const c = Math.max(0, Math.min(1, 0.5 - sdBar / aa))
        if (c > barCoverage) barCoverage = c
      }
      r = r * (1 - barCoverage) + 255 * barCoverage
      g = g * (1 - barCoverage) + 255 * barCoverage
      b = b * (1 - barCoverage) + 255 * barCoverage

      // Porter-Duff source-over: body over black drop shadow
      const outA = bodyAlpha + shadowAlpha * (1 - bodyAlpha)
      if (outA > 0) {
        raw[index] = Math.round((r * bodyAlpha) / outA)
        raw[index + 1] = Math.round((g * bodyAlpha) / outA)
        raw[index + 2] = Math.round((b * bodyAlpha) / outA)
        raw[index + 3] = Math.round(outA * 255)
      }
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}
writeFileSync(resolve(output, 'icon.png'), png(1024))
const icon = png(256),
  ico = Buffer.alloc(22)
ico.writeUInt16LE(1, 2)
ico.writeUInt16LE(1, 4)
ico.writeUInt16LE(1, 10)
ico.writeUInt16LE(32, 12)
ico.writeUInt32LE(icon.length, 14)
ico.writeUInt32LE(22, 18)
writeFileSync(resolve(output, 'icon.ico'), Buffer.concat([ico, icon]))
const chunks = [
  ['icp4', 16],
  ['icp5', 32],
  ['ic11', 32],
  ['icp6', 64],
  ['ic12', 64],
  ['ic07', 128],
  ['ic13', 256],
  ['ic08', 256],
  ['ic14', 512],
  ['ic09', 512],
  ['ic10', 1024]
].map(([name, size]) => {
  const data = macPng(size),
    h = Buffer.alloc(8)
  h.write(name)
  h.writeUInt32BE(data.length + 8, 4)
  return Buffer.concat([h, data])
})
const header = Buffer.alloc(8)
header.write('icns')
header.writeUInt32BE(8 + chunks.reduce((n, c) => n + c.length, 0), 4)
writeFileSync(resolve(output, 'icon.icns'), Buffer.concat([header, ...chunks]))
