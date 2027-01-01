/**
 * dsh-sketchpad — Host half
 * 多图层纯矢量草图协作：
 * - 模型通过 `sketch` 工具按“语义物体/部件”创建图层（桌子一个图层、椅子一个图层…）
 * - 用户在 Web 画板中移动/缩放/旋转图层或图层内单个图形、新增图形、调整颜色与图层顺序
 * - 用户一键把“改了什么 / 没改什么”的结构化 Diff + 当前场景路径回传给模型
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

const SHAPE_TYPES = new Set(['rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'path', 'text'])
const DEFAULT_BG = '#ffffff'
const DEFAULT_STROKE = '#2f3640'
const MAX_LAYERS = 200
const MAX_SHAPES_PER_LAYER = 2000
const MAX_POINTS = 5000
const MAX_PATH_LEN = 200000
const MAX_TEXT_LEN = 5000
const MAX_COORD = 1e6

const round2 = (n) => Math.round(n * 100) / 100
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
const str = (v, fallback) => (typeof v === 'string' && v.length > 0 ? v : fallback)
const clone = typeof structuredClone === 'function' ? (v) => structuredClone(v) : (v) => JSON.parse(JSON.stringify(v))

function uid(prefix) {
  return `${prefix}_${crypto.randomBytes(10).toString('hex')}`
}

function escapeXml(s) {
  return String(s ?? '')
    // 剔除 XML 1.0 非法控制字符（含 NUL），避免导出的 SVG 无法被矢量软件打开
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// 只接受安全颜色字面量，阻止 var()/url(外部资源)/非法值污染 SVG 与 PNG 导出
function safeColor(v, fallback) {
  if (typeof v !== 'string') return fallback
  const s = v.trim()
  if (s === 'none') return 'none'
  if (/^#[0-9a-fA-F]{3,4}$/.test(s)) return '#' + s.slice(1).split('').map((c) => c + c).join('').toLowerCase()
  if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) return s.toLowerCase()
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.test(s)) return s
  return fallback
}
const finiteNum = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? clamp(v, -MAX_COORD, MAX_COORD) : fallback)

function toPoints(input) {
  if (Array.isArray(input)) {
    return input
      .map((p) => (Array.isArray(p) ? [finiteNum(p[0], 0), finiteNum(p[1], 0)] : null))
      .filter(Boolean)
  }
  if (typeof input === 'string') {
    return input
      .trim()
      .split(/[\s,]+/)
      .reduce((acc, item, i, arr) => {
        if (i % 2 === 0) {
          const x = Number(item)
          const y = Number(arr[i + 1])
          if (Number.isFinite(x) && Number.isFinite(y)) acc.push([finiteNum(x, 0), finiteNum(y, 0)])
        }
        return acc
      }, [])
  }
  return []
}

// ---------- 规范化（保留已有 id，幂等） ----------

function normalizeShape(raw, usedIds) {
  if (!isObj(raw) || !SHAPE_TYPES.has(raw.type)) return null
  const id = typeof raw.id === 'string' && raw.id.trim() && !usedIds.has(raw.id) ? raw.id : uid('s')
  usedIds.add(id)
  const type = raw.type

  let fill = safeColor(raw.fill, undefined)
  if (fill === undefined) {
    if (type === 'line' || type === 'polyline') fill = 'none'
    else if (type === 'path') fill = 'none'
    else if (type === 'text') fill = '#222222'
    else fill = '#dbeafe'
  }
  let stroke = safeColor(raw.stroke, undefined)
  if (stroke === undefined) {
    stroke = type === 'text' ? 'none' : DEFAULT_STROKE
  }

  const s = {
    id,
    type,
    fill,
    stroke,
    strokeWidth: Math.max(0, finiteNum(raw.strokeWidth, 2)),
    opacity: clamp(num(raw.opacity, 1), 0, 1),
    dx: finiteNum(raw.dx, 0),
    dy: finiteNum(raw.dy, 0),
    scaleX: num(raw.scaleX, 1),
    scaleY: num(raw.scaleY, 1),
    rotate: num(raw.rotate, 0),
  }
  if (typeof raw.dash === 'string' && raw.dash.trim()) s.dash = raw.dash.trim()

  switch (type) {
    case 'rect':
      s.x = finiteNum(raw.x, 0)
      s.y = finiteNum(raw.y, 0)
      s.width = clamp(finiteNum(raw.width, 100), 1, MAX_COORD)
      s.height = clamp(finiteNum(raw.height, 60), 1, MAX_COORD)
      if (num(raw.rx, 0) > 0) s.rx = finiteNum(raw.rx, 0)
      break
    case 'circle':
      s.cx = finiteNum(raw.cx, 0)
      s.cy = finiteNum(raw.cy, 0)
      s.r = Math.max(1, num(raw.r, 30))
      break
    case 'ellipse':
      s.cx = finiteNum(raw.cx, 0)
      s.cy = finiteNum(raw.cy, 0)
      s.rx = Math.max(1, num(raw.rx, 45))
      s.ry = Math.max(1, num(raw.ry, 28))
      break
    case 'line':
      s.x1 = finiteNum(raw.x1, 0)
      s.y1 = finiteNum(raw.y1, 0)
      s.x2 = finiteNum(raw.x2, 80)
      s.y2 = finiteNum(raw.y2, 80)
      if (raw.arrow === true || raw.arrowEnd === true) s.arrow = true
      break
    case 'polyline':
    case 'polygon': {
      const pts = toPoints(raw.points).slice(0, MAX_POINTS)
      s.points = pts.length >= 2 ? pts : [[0, 0], [60, 0], [30, 50]]
      break
    }
    case 'path':
      s.d = typeof raw.d === 'string' && raw.d.trim() ? raw.d.slice(0, MAX_PATH_LEN) : 'M0 0 L60 40'
      break
    case 'text':
      s.x = finiteNum(raw.x, 0)
      s.y = finiteNum(raw.y, 0)
      s.text = typeof raw.text === 'string' ? raw.text.slice(0, MAX_TEXT_LEN) : '文本'
      s.fontSize = Math.max(8, num(raw.fontSize, 18))
      break
  }
  return s
}

function normalizeLayer(raw, usedLayerIds, usedShapeIds) {
  if (!isObj(raw)) return null
  let id = typeof raw.id === 'string' && raw.id.trim() ? raw.id : ''
  if (!id || usedLayerIds.has(id)) id = uid('layer')
  usedLayerIds.add(id)
  const shapes = Array.isArray(raw.shapes) ? raw.shapes.slice(0, MAX_SHAPES_PER_LAYER).map((s) => normalizeShape(s, usedShapeIds)).filter(Boolean) : []
  const layer = {
    id,
    name: str(raw.name, `图层 ${id.slice(-4)}`),
    x: finiteNum(raw.x, 0),
    y: finiteNum(raw.y, 0),
    scaleX: num(raw.scaleX, 1),
    scaleY: num(raw.scaleY, 1),
    rotation: num(raw.rotation, 0),
    opacity: clamp(num(raw.opacity, 1), 0, 1),
    visible: raw.visible !== false,
    shapes,
  }
  // 固定旋转/缩放支点：一旦设定不随内部图形编辑漂移，避免同层其它零件被动位移
  if (typeof raw.pivotX === 'number' && Number.isFinite(raw.pivotX) && typeof raw.pivotY === 'number' && Number.isFinite(raw.pivotY)) {
    layer.pivotX = round2(raw.pivotX)
    layer.pivotY = round2(raw.pivotY)
  } else {
    const b = layerBounds(layer)
    layer.pivotX = round2(b.x + b.w / 2)
    layer.pivotY = round2(b.y + b.h / 2)
  }
  return layer
}

function normalizeDoc(raw) {
  const src = isObj(raw) ? raw : {}
  const usedLayerIds = new Set()
  const usedShapeIds = new Set()
  const layers = Array.isArray(src.layers) ? src.layers.slice(0, MAX_LAYERS).map((l) => normalizeLayer(l, usedLayerIds, usedShapeIds)).filter(Boolean) : []
  return {
    width: clamp(Math.max(100, num(src.width, 800)), 100, 20000),
    height: clamp(Math.max(100, num(src.height, 600)), 100, 20000),
    background: safeColor(src.background, DEFAULT_BG) === 'none' ? DEFAULT_BG : safeColor(src.background, DEFAULT_BG),
    layers,
  }
}

function emptyDoc() {
  return normalizeDoc({ width: 800, height: 600, background: DEFAULT_BG, layers: [] })
}

// ---------- 几何与变换 ----------

function matMul(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}
function matApply(m, x, y) {
  return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] }
}
function shapeLocalMatrix(s) {
  const b = shapeBounds(s)
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2
  const rad = ((s.rotate || 0) * Math.PI) / 180
  const r = [Math.cos(rad), Math.sin(rad), -Math.sin(rad), Math.cos(rad), 0, 0]
  const sc = [s.scaleX ?? 1, 0, 0, s.scaleY ?? 1, 0, 0]
  return matMul([1, 0, 0, 1, s.dx || 0, s.dy || 0], matMul([1, 0, 0, 1, cx, cy], matMul(r, matMul(sc, [1, 0, 0, 1, -cx, -cy]))))
}

/** 解析 SVG path 提取真实坐标点（正确处理 H/V/A 等参数步长，避免两两错配） */
function pathPoints(d) {
  const tokens = String(d || '').match(/[a-zA-Z]|-?\d*\.?\d+(?:e[-+]?\d+)?/gi) || []
  const arity = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 }
  const pts = []
  let cmd = ''
  let i = 0
  let x = 0, y = 0, startX = 0, startY = 0
  while (i < tokens.length) {
    if (/^[a-zA-Z]$/.test(tokens[i])) {
      cmd = tokens[i++]
      if (cmd.toLowerCase() === 'z') {
        x = startX
        y = startY
        cmd = ''
        continue
      }
    }
    if (!cmd) { i++; continue }
    const lower = cmd.toLowerCase()
    const n = arity[lower]
    if (!n || i + n > tokens.length) break
    const rawVals = tokens.slice(i, i + n).map(Number)
    if (rawVals.some((v) => !Number.isFinite(v))) { i += n; continue }
    const vals = rawVals.map((v) => clamp(v, -MAX_COORD, MAX_COORD))
    i += n
    const rel = cmd !== cmd.toUpperCase()
    switch (lower) {
      case 'm': x = rel ? x + vals[0] : vals[0]; y = rel ? y + vals[1] : vals[1]; startX = x; startY = y; pts.push({ x, y }); cmd = rel ? 'l' : 'L'; break
      case 'l': x = rel ? x + vals[0] : vals[0]; y = rel ? y + vals[1] : vals[1]; pts.push({ x, y }); break
      case 'h': x = rel ? x + vals[0] : vals[0]; pts.push({ x, y }); break
      case 'v': y = rel ? y + vals[0] : vals[0]; pts.push({ x, y }); break
      case 'c':
        if (rel) { pts.push({ x: x + vals[0], y: y + vals[1] }, { x: x + vals[2], y: y + vals[3] }); x += vals[4]; y += vals[5] }
        else { pts.push({ x: vals[0], y: vals[1] }, { x: vals[2], y: vals[3] }); x = vals[4]; y = vals[5] }
        pts.push({ x, y }); break
      case 's':
      case 'q':
        if (rel) { pts.push({ x: x + vals[0], y: y + vals[1] }); x += vals[2]; y += vals[3] }
        else { pts.push({ x: vals[0], y: vals[1] }); x = vals[2]; y = vals[3] }
        pts.push({ x, y }); break
      case 't': x = rel ? x + vals[0] : vals[0]; y = rel ? y + vals[1] : vals[1]; pts.push({ x, y }); break
      case 'a': {
        const ex = rel ? x + vals[5] : vals[5], ey = rel ? y + vals[6] : vals[6]
        if (vals[0] > 0 && vals[1] > 0) { pts.push({ x: x + vals[0], y: y + vals[1] }, { x: x - vals[0], y: y - vals[1] }) }
        x = ex; y = ey; pts.push({ x, y }); break
      }
    }
  }
  return pts
}

function shapeBounds(s) {
  switch (s.type) {
    case 'rect':
      return { x: s.x, y: s.y, w: s.width, h: s.height }
    case 'circle':
      return { x: s.cx - s.r, y: s.cy - s.r, w: 2 * s.r, h: 2 * s.r }
    case 'ellipse':
      return { x: s.cx - s.rx, y: s.cy - s.ry, w: 2 * s.rx, h: 2 * s.ry }
    case 'line': {
      const x = Math.min(s.x1, s.x2)
      const y = Math.min(s.y1, s.y2)
      return { x, y, w: Math.max(1, Math.abs(s.x2 - s.x1)), h: Math.max(1, Math.abs(s.y2 - s.y1)) }
    }
    case 'polyline':
    case 'polygon': {
      // 用循环替代 Math.min(...xs)，避免大量顶点触发 RangeError
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
      for (const p of s.points) {
        if (p[0] < minX) minX = p[0]
        if (p[0] > maxX) maxX = p[0]
        if (p[1] < minY) minY = p[1]
        if (p[1] > maxY) maxY = p[1]
      }
      return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
    }
    case 'path': {
      const pts = pathPoints(s.d)
      if (!pts.length) return { x: 0, y: 0, w: 40, h: 40 }
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
      for (const p of pts) {
        if (p.x < minX) minX = p.x
        if (p.x > maxX) maxX = p.x
        if (p.y < minY) minY = p.y
        if (p.y > maxY) maxY = p.y
      }
      return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
    }
    case 'text': {
      let units = 0
      for (const ch of String(s.text || '')) units += (ch.codePointAt(0) || 0) > 255 ? 1 : 0.58
      const w = Math.max(s.fontSize, units * s.fontSize)
      return { x: s.x, y: s.y - s.fontSize, w, h: s.fontSize * 1.25 }
    }
    default:
      return { x: 0, y: 0, w: 1, h: 1 }
  }
}

function layerBounds(layer) {
  if (!layer.shapes.length) return { x: 0, y: 0, w: 0, h: 0 }
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
  for (const s of layer.shapes) {
    const b = shapeBounds(s)
    const m = shapeLocalMatrix(s)
    const corners = [matApply(m, b.x, b.y), matApply(m, b.x + b.w, b.y), matApply(m, b.x + b.w, b.y + b.h), matApply(m, b.x, b.y + b.h)]
    for (const p of corners) {
      minX = Math.min(minX, p.x)
      minY = Math.min(minY, p.y)
      maxX = Math.max(maxX, p.x)
      maxY = Math.max(maxY, p.y)
    }
  }
  return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
}

function layerTransform(layer) {
  const b = layerBounds(layer)
  const cx = round2(typeof layer.pivotX === 'number' ? layer.pivotX : b.x + b.w / 2)
  const cy = round2(typeof layer.pivotY === 'number' ? layer.pivotY : b.y + b.h / 2)
  const parts = []
  if (layer.x || layer.y) parts.push(`translate(${round2(layer.x)} ${round2(layer.y)})`)
  parts.push(`translate(${cx} ${cy})`)
  if (layer.rotation) parts.push(`rotate(${round2(layer.rotation)})`)
  if (layer.scaleX !== 1 || layer.scaleY !== 1) parts.push(`scale(${round2(layer.scaleX)} ${round2(layer.scaleY)})`)
  parts.push(`translate(${-cx} ${-cy})`)
  return parts.join(' ')
}

function shapeTransform(s) {
  const b = shapeBounds(s)
  const cx = round2(b.x + b.w / 2)
  const cy = round2(b.y + b.h / 2)
  const parts = []
  if (s.dx || s.dy) parts.push(`translate(${round2(s.dx)} ${round2(s.dy)})`)
  parts.push(`translate(${cx} ${cy})`)
  if (s.rotate) parts.push(`rotate(${round2(s.rotate)})`)
  if (s.scaleX !== 1 || s.scaleY !== 1) parts.push(`scale(${round2(s.scaleX)} ${round2(s.scaleY)})`)
  parts.push(`translate(${-cx} ${-cy})`)
  return parts.join(' ')
}

// ---------- SVG 导出（兼容 Inkscape / Illustrator 的多图层分组） ----------

function shapeSvg(s) {
  const common = [
    `fill="${escapeXml(s.fill)}"`,
    `stroke="${escapeXml(s.stroke)}"`,
    `stroke-width="${s.strokeWidth}"`,
  ]
  if (s.opacity !== 1) common.push(`opacity="${s.opacity}"`)
  if (s.dash) common.push(`stroke-dasharray="${escapeXml(s.dash)}"`)
  if (s.type === 'line' || s.type === 'polyline') common.push('stroke-linecap="round"')

  let body = ''
  switch (s.type) {
    case 'rect':
      body = `<rect x="${s.x}" y="${s.y}" width="${s.width}" height="${s.height}"${s.rx ? ` rx="${s.rx}"` : ''} ${common.join(' ')}/>`
      break
    case 'circle':
      body = `<circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" ${common.join(' ')}/>`
      break
    case 'ellipse':
      body = `<ellipse cx="${s.cx}" cy="${s.cy}" rx="${s.rx}" ry="${s.ry}" ${common.join(' ')}/>`
      break
    case 'line': {
      body = `<line x1="${s.x1}" y1="${s.y1}" x2="${s.x2}" y2="${s.y2}" ${common.join(' ')}/>`
      if (s.arrow) {
        const angle = Math.atan2(s.y2 - s.y1, s.x2 - s.x1)
        const size = 8 + s.strokeWidth * 2
        const left = `${round2(s.x2 - size * Math.cos(angle - 0.42))},${round2(s.y2 - size * Math.sin(angle - 0.42))}`
        const right = `${round2(s.x2 - size * Math.cos(angle + 0.42))},${round2(s.y2 - size * Math.sin(angle + 0.42))}`
        body += `<polygon points="${s.x2},${s.y2} ${left} ${right}" fill="${escapeXml(s.stroke === 'none' ? s.fill : s.stroke)}" stroke="none"/>`
      }
      break
    }
    case 'polyline':
      body = `<polyline points="${s.points.map((p) => `${p[0]},${p[1]}`).join(' ')}" stroke-linejoin="round" ${common.join(' ')}/>`
      break
    case 'polygon':
      body = `<polygon points="${s.points.map((p) => `${p[0]},${p[1]}`).join(' ')}" stroke-linejoin="round" ${common.join(' ')}/>`
      break
    case 'path':
      body = `<path d="${escapeXml(s.d)}" stroke-linecap="round" stroke-linejoin="round" ${common.join(' ')}/>`
      break
    case 'text':
      body = `<text x="${s.x}" y="${s.y}" font-size="${s.fontSize}" font-family="sans-serif" fill="${escapeXml(s.fill)}" stroke="${s.stroke === 'none' ? 'none' : escapeXml(s.stroke)}"${s.stroke !== 'none' ? ` stroke-width="${Math.min(s.strokeWidth, 1.5)}"` : ''}>${escapeXml(s.text)}</text>`
      break
  }
  const tr = shapeTransform(s)
  return tr ? `<g transform="${tr}">${body}</g>` : body
}

function docToSvg(doc) {
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${doc.width}" height="${doc.height}" viewBox="0 0 ${doc.width} ${doc.height}">`,
    `<rect x="0" y="0" width="${doc.width}" height="${doc.height}" fill="${escapeXml(doc.background)}" data-sketch-background="1"/>`,
  ]
  for (const layer of doc.layers) {
    if (!layer.visible) continue
    const attrs = [
      `id="${escapeXml(layer.id)}"`,
      `inkscape:groupmode="layer"`,
      `inkscape:label="${escapeXml(layer.name)}"`,
    ]
    const tr = layerTransform(layer)
    if (tr) attrs.push(`transform="${tr}"`)
    if (layer.opacity !== 1) attrs.push(`opacity="${layer.opacity}"`)
    out.push(`<g ${attrs.join(' ')}>`)
    for (const s of layer.shapes) out.push(`  ${shapeSvg(s)}`)
    out.push('</g>')
  }
  out.push('</svg>')
  return out.join('\n')
}

// ---------- 变更对比（Diff）引擎 ----------

const TYPE_LABEL = {
  rect: '矩形', circle: '圆形', ellipse: '椭圆', line: '直线',
  polyline: '折线', polygon: '多边形', path: '路径', text: '文字',
}

const FIELD_LABEL = {
  x: 'x', y: 'y', width: '宽 width', height: '高 height', rx: '圆角 rx', ry: 'ry',
  cx: '中心 cx', cy: '中心 cy', r: '半径 r', x1: 'x1', y1: 'y1', x2: 'x2', y2: 'y2',
  points: '顶点坐标', d: '路径数据 d', text: '文字内容', fontSize: '字号',
  fill: '填充色', stroke: '描边色', strokeWidth: '描边宽度', opacity: '不透明度', dash: '虚线样式',
}

function dirMove(dx, dy) {
  const parts = []
  if (dx !== 0) parts.push(dx > 0 ? `向右 ${round2(dx)}px` : `向左 ${round2(-dx)}px`)
  if (dy !== 0) parts.push(dy > 0 ? `向下 ${round2(dy)}px` : `向上 ${round2(-dy)}px`)
  return parts.join('、')
}

function fmtVal(v) {
  if (Array.isArray(v)) return JSON.stringify(v)
  if (typeof v === 'string') return v.length > 60 ? `"${v.slice(0, 60)}…"` : `"${v}"`
  return String(v)
}

function shapeSummary(s) {
  const idTag = `#${s.id}`
  switch (s.type) {
    case 'rect': return `${idTag} 矩形 (左上角 ${s.x},${s.y}, ${s.width}×${s.height}, fill=${s.fill})`
    case 'circle': return `${idTag} 圆形 (圆心 ${s.cx},${s.cy}, r=${s.r}, fill=${s.fill})`
    case 'ellipse': return `${idTag} 椭圆 (中心 ${s.cx},${s.cy}, ${s.rx}×${s.ry}, fill=${s.fill})`
    case 'line': return `${idTag} 直线 (${s.x1},${s.y1})→(${s.x2},${s.y2})${s.arrow ? '带箭头' : ''}`
    case 'polyline': {
      const p0 = s.points[0], pn = s.points[s.points.length - 1]
      return `${idTag} 折线 (${s.points.length} 个顶点，从 (${round2(p0[0])},${round2(p0[1])}) 到 (${round2(pn[0])},${round2(pn[1])}), stroke=${s.stroke}, strokeWidth=${s.strokeWidth})`
    }
    case 'polygon': return `${idTag} 多边形 (${s.points.length} 个顶点, fill=${s.fill})`
    case 'path': return `${idTag} 路径 (d="${s.d.slice(0, 40)}", fill=${s.fill})`
    case 'text': return `${idTag} 文字 "${s.text}" (位置 ${s.x},${s.y}, 字号 ${s.fontSize})`
    default: return `${idTag} ${s.type}`
  }
}

function diffShapeList(baseShapes, curShapes, layerName, lines) {
  const baseMap = new Map(baseShapes.map((s) => [s.id, s]))
  const curMap = new Map(curShapes.map((s) => [s.id, s]))
  const unchangedIds = []
  let changedCount = 0

  for (const cs of curShapes) {
    const bs = baseMap.get(cs.id)
    if (!bs) {
      lines.push(`【新增图形】在图层「${layerName}」中新增了 ${shapeSummary(cs)}`)
      changedCount++
      continue
    }
    const parts = []
    if (bs.type !== cs.type) {
      parts.push(`类型由 ${TYPE_LABEL[bs.type] || bs.type} 变为 ${TYPE_LABEL[cs.type] || cs.type}`)
    }
    // 快速字段比较：优先引用/原始值 ===，只有 points 等数组才做 JSON 对比，避免上千个图形每帧双重序列化
    for (const k of COMPARE_KEYS) {
      const a = bs[k]
      const b = cs[k]
      if (a === b) continue
      if (a === undefined && b === undefined) continue
      const diff = (k === 'points')
        ? JSON.stringify(a) !== JSON.stringify(b)
        : a !== b
      if (diff) {
        if ((k === 'width' || k === 'height' || k === 'r' || k === 'rx' || k === 'ry') && typeof a === 'number' && typeof b === 'number') {
          const delta = round2(b - a)
          parts.push(`${FIELD_LABEL[k] || k}: ${round2(a)} → ${round2(b)} (${delta >= 0 ? '+' : ''}${delta})`)
        } else {
          parts.push(`${FIELD_LABEL[k] || k}: ${fmtVal(a)} → ${fmtVal(b)}`)
        }
      }
    }
    if (bs.dx !== cs.dx || bs.dy !== cs.dy) {
      const mdx = round2(cs.dx - bs.dx)
      const mdy = round2(cs.dy - bs.dy)
      parts.push(`图形自身平移：${dirMove(mdx, mdy)}（本层内坐标系 Δdx=${mdx}, Δdy=${mdy}）`)
    }
    if (bs.scaleX !== cs.scaleX || bs.scaleY !== cs.scaleY) {
      parts.push(`图形自身缩放: (${round2(bs.scaleX)}, ${round2(bs.scaleY)}) → (${round2(cs.scaleX)}, ${round2(cs.scaleY)})`)
    }
    if (bs.rotate !== cs.rotate) {
      parts.push(`图形自身旋转: ${round2(bs.rotate)}° → ${round2(cs.rotate)}°`)
    }
    if (parts.length) {
      lines.push(`【修改图形】图层「${layerName}」的图形 ${cs.id}（${TYPE_LABEL[cs.type] || cs.type}）被修改：${parts.join('；')}`)
      changedCount++
    } else {
      unchangedIds.push(cs.id)
    }
  }

  for (const bs of baseShapes) {
    if (!curMap.has(bs.id)) {
      lines.push(`【删除图形】图层「${layerName}」中的图形 ${bs.id} 被删除（原图形：${shapeSummary(bs)}）`)
      changedCount++
    }
  }
  return { unchangedIds, changedCount }
}

const COMPARE_KEYS = ['fill', 'stroke', 'strokeWidth', 'opacity', 'dash', 'x', 'y', 'width', 'height', 'rx', 'ry', 'cx', 'cy', 'r', 'x1', 'y1', 'x2', 'y2', 'arrow', 'points', 'd', 'text', 'fontSize']

/** 画板 UI 预览用的 Diff（预览框仅显示十余行，截断长文本避免每次自动保存传输上百 KB；发给模型的 Diff 仍用完整版） */
function diffForClient(d) {
  if (!d || d.isEmpty || d.text.length <= 6000) return d
  return { isEmpty: false, text: d.text.slice(0, 6000) + `\n…（改动较多，此处仅预览前 6000 字；发送时最多附带前 18000 字符的差异）`, counts: d.counts }
}

/**
 * 对比 baseline（模型最后一次认知的画布）与 current（当前画布）。
 * 输入均为已规范化的内部对象；normalizeDoc 本身不修改入参且返回新对象，无需再做昂贵的全量 JSON clone。
 */
function diffDocs(baseRaw, curRaw) {
  const base = baseRaw ? normalizeDoc(baseRaw) : emptyDoc()
  const cur = curRaw ? normalizeDoc(curRaw) : emptyDoc()
  const unchangedLayers = []
  const out = []

  if (base.width !== cur.width || base.height !== cur.height) {
    out.push(`- 画布尺寸从 ${base.width}×${base.height} 改为 ${cur.width}×${cur.height}`)
  }
  if (base.background !== cur.background) {
    out.push(`- 画布背景色由 ${base.background} 改为 ${cur.background}`)
  }

  const baseMap = new Map(base.layers.map((l) => [l.id, l]))
  const curMap = new Map(cur.layers.map((l) => [l.id, l]))
  const orderChanged = (() => {
    const bOrder = base.layers.filter((l) => curMap.has(l.id)).map((l) => l.id)
    const cOrder = cur.layers.filter((l) => baseMap.has(l.id)).map((l) => l.id)
    return bOrder.length > 1 && bOrder.some((id, i) => id !== cOrder[i])
  })()

  for (const cl of cur.layers) {
    const bl = baseMap.get(cl.id)
    if (!bl) {
      out.push(`- 【新增图层】「${cl.name}」(id: ${cl.id})，位于第 ${cur.layers.indexOf(cl) + 1} 层（底层为第 1 层），共 ${cl.shapes.length} 个图形${summarizeShapeTypes(cl.shapes)}${cl.shapes.length <= 6 ? '：' + cl.shapes.map((s) => shapeSummary(s)).join('；') : '（图形较多，几何细节可用 sketch read 按 layerIds 读取）'}`)
      continue
    }
    // 引用未变或序列化完全一致直接归入未改动（跳过上万个属性的逐一 Diff）
    if (bl === cl) {
      unchangedLayers.push(`「${cl.name}」(${cl.id})`)
      continue
    }
    const lLines = []
    if (bl.name !== cl.name) lLines.push(`图层名称由「${bl.name}」改为「${cl.name}」`)
    if (bl.visible !== cl.visible) lLines.push(cl.visible ? '图层被重新显示（隐藏 → 显示）' : '图层被隐藏（显示 → 隐藏）')
    if (bl.opacity !== cl.opacity) lLines.push(`图层不透明度由 ${bl.opacity} 改为 ${cl.opacity}`)
    if (bl.x !== cl.x || bl.y !== cl.y) {
      lLines.push(`图层整体平移：${dirMove(round2(cl.x - bl.x), round2(cl.y - bl.y))}（图层 x/y 偏移由 (${round2(bl.x)}, ${round2(bl.y)}) 变为 (${round2(cl.x)}, ${round2(cl.y)})）`)
    }
    if (bl.scaleX !== cl.scaleX || bl.scaleY !== cl.scaleY) {
      lLines.push(`图层整体缩放由 (${round2(bl.scaleX)}, ${round2(bl.scaleY)}) 改为 (${round2(cl.scaleX)}, ${round2(cl.scaleY)})`)
    }
    if (bl.rotation !== cl.rotation) {
      lLines.push(`图层整体旋转由 ${round2(bl.rotation)}° 改为 ${round2(cl.rotation)}°`)
    }
    if (bl.pivotX !== cl.pivotX || bl.pivotY !== cl.pivotY) {
      lLines.push(`图层旋转/缩放支点由 (${round2(bl.pivotX)}, ${round2(bl.pivotY)}) 改为 (${round2(cl.pivotX)}, ${round2(cl.pivotY)})`)
    }
    // 图层内部图形堆叠顺序变化（shapes 数组越靠后越在上层，SVG 中越后绘制越遮挡前面的）
    if (cl.shapes.length > 1 && bl.shapes.length > 1) {
      const curCommon = new Set(cl.shapes.map((s) => s.id))
      const baseCommon = new Set(bl.shapes.map((s) => s.id))
      const bOrder = bl.shapes.filter((s) => curCommon.has(s.id)).map((s) => s.id)
      const cOrder = cl.shapes.filter((s) => baseCommon.has(s.id)).map((s) => s.id)
      if (bOrder.length > 1 && bOrder.some((id, i) => id !== cOrder[i])) {
        lLines.push(`内部图形堆叠顺序已调整，当前从底层到顶层依次为：${cl.shapes.map((s) => `${TYPE_LABEL[s.type] || s.type}#${s.id}`).join(' → ')}（越靠后越在上层遮挡前面的图形）`)
      }
    }
    const subLines = []
    const { unchangedIds, changedCount: shapeChangedCount } = diffShapeList(bl.shapes, cl.shapes, cl.name, subLines)
    if (lLines.length || shapeChangedCount) {
      out.push(`- 【修改图层】「${cl.name}」(id: ${cl.id})：`)
      for (const t of lLines) out.push(`    · ${t}`)
      for (const t of subLines) out.push(`    · ${t}`)
      if (unchangedIds.length) {
        out.push(`    · 未改动部分：该图层中其余 ${unchangedIds.length} 个图形的局部坐标、大小、颜色均未改变（若本层整体平移/缩放/旋转，它们的屏幕位置随图层变换同步变化）`)
      }
    } else {
      unchangedLayers.push(`「${cl.name}」(${cl.id})`)
    }
  }

  const removed = base.layers.filter((l) => !curMap.has(l.id))
  for (const rl of removed) {
    out.push(`- 【删除图层】删除了图层「${rl.name}」(id: ${rl.id})，原有 ${rl.shapes.length} 个图形（${rl.shapes.slice(0, 5).map((s) => shapeSummary(s)).join('；')}）已全部移除`)
  }
  if (orderChanged) {
    out.push(`- 【图层叠放顺序变化】当前从底层到顶层的顺序为：${cur.layers.map((l) => `「${l.name}」`).join(' → ')}`)
  }

  if (unchangedLayers.length) {
    out.push(`- 【完全未改动的图层】${unchangedLayers.join('、')} 的所有属性与内部所有图形均未发生任何变化，后续修改请保留它们原样。`)
  }

  const changeCount = out.length - (unchangedLayers.length ? 1 : 0)
  const isEmpty = changeCount === 0
  const text = isEmpty ? '' : out.join('\n')

  return {
    isEmpty,
    text,
    counts: {
      totalLayersBefore: base.layers.length,
      totalLayersNow: cur.layers.length,
      totalShapesNow: cur.layers.reduce((n, l) => n + l.shapes.length, 0),
      changedSections: changeCount,
    },
  }
}

// ---------- 会话存储（内存 + 磁盘 JSON/SVG） ----------

const entries = new Map()
// 缓存已解析会话的工作目录，避免会话离线后 fallback 到进程默认目录导致草稿读写位置漂移
const cwdCache = new Map()

function safeName(id) {
  const s = String(id)
  const hash = crypto.createHash('sha1').update(s).digest('hex').slice(0, 8)
  return `${s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64)}_${hash}`
}

function getCwd(ctx, sessionId) {
  const agents = ctx.get('agents')
  const agent = agents?.get?.(sessionId)
  const cwd = agent?.session?.header?.cwd
  if (cwd && typeof cwd === 'string') {
    cwdCache.set(sessionId, cwd)
    return cwd
  }
  if (cwdCache.has(sessionId)) return cwdCache.get(sessionId)
  const wd = ctx.get('workingDirectory')
  if (wd && agent?.session) {
    try {
      const p = wd.get(agent.session)
      if (typeof p === 'string' && p) { cwdCache.set(sessionId, p); return p }
    } catch { /* ignore */ }
  }
  const fallback = process.cwd()
  cwdCache.set(sessionId, fallback)
  return fallback
}

function storagePaths(ctx, sessionId) {
  const dir = path.join(getCwd(ctx, sessionId), '.dsh-sketch')
  const base = safeName(sessionId)
  return {
    dir,
    json: path.join(dir, `${base}.json`),
    svg: path.join(dir, `${base}.svg`),
  }
}

/** 解析工具调用对应的共享画板会话 ID：子代理追溯其主会话（根会话），主代理返回自身会话 ID */
function resolveBoardSessionId(ctx, agent) {
  const agents = ctx.get('agents')
  let cur = agent
  const visited = new Set()
  for (let depth = 0; depth < 8 && cur; depth++) {
    const header = cur.session?.header
    const curId = String(cur.id || header?.id || cur.session?.id || '')
    if (!curId || visited.has(curId)) break
    visited.add(curId)
    if (header?.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession) {
      const parentId = header.parentSession
      const parentAgent = agents?.get?.(parentId)
      if (parentAgent && parentAgent !== cur) { cur = parentAgent; continue }
      return parentId
    }
    return curId
  }
  return String(agent?.session?.header?.id || agent?.id || '')
}

function recordRev(entry) {
  if (!(entry.history instanceof Map)) entry.history = new Map()
  entry.history.set(entry.rev, clone(entry.doc))
  // 大画布减少驻留快照份数，控制内存占用
  const maxSnapshots = entry.doc.layers.length > 10 ? 24 : 48
  while (entry.history.size > maxSnapshots) {
    const oldest = entry.history.keys().next().value
    entry.history.delete(oldest)
  }
}

async function atomicWrite(file, content) {
  const tmp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    await fs.writeFile(tmp, content, 'utf8')
    await fs.rename(tmp, file)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => {})
    throw err
  }
}

// 仅在同一会话内排队。等待前一项落盘并组装回复后，后一项才能读写该会话。
const active = new Map()
async function withBoard(ctx, id, operation) {
  const previous = active.get(id) || Promise.resolve()
  const task = previous.catch(() => {}).then(async () => {
    const entry = await ensureLoaded(ctx, id)
    // 隔离未提交的修改。历史快照只读，事务只需复制 Map 的索引。
    const draft = { ...entry, history: new Map(entry.history) }
    return operation(draft)
  })
  active.set(id, task)
  try { return await task }
  finally {
    if (active.get(id) === task) active.delete(id)
    while (entries.size > 32) {
      const idle = [...entries.keys()].find(key => !active.has(key))
      if (!idle) break
      entries.delete(idle)
    }
  }
}

function problem(status, message) {
  throw Object.assign(new Error(message), { status })
}
function validateBoard(doc) {
  if (!Array.isArray(doc?.layers)) problem(422, '画布缺少 layers 数组')
  if (doc.layers.length > MAX_LAYERS) problem(422, '图层超过 200 层，请拆分画布')
  for (const l of doc.layers) {
    if (!isObj(l) || (l.shapes !== undefined && !Array.isArray(l.shapes))) problem(422, '图层格式错误')
    if (l.shapes?.length > MAX_SHAPES_PER_LAYER) problem(422, '单层超过 2000 个图形，请拆分图层')
    for (const s of l.shapes || []) {
      if (!isObj(s) || !SHAPE_TYPES.has(s.type)) problem(422, '图形类型缺失或不支持')
      if (s.d?.length > MAX_PATH_LEN || s.text?.length > MAX_TEXT_LEN ||
          (Array.isArray(s.points) && s.points.length > MAX_POINTS) ||
          (typeof s.points === 'string' && toPoints(s.points).length > MAX_POINTS)) {
        problem(422, '图形超限，请拆分路径（20 万字符）、文字（5000 字符）或折线（5000 点）')
      }
    }
  }
}
function bump(entry) {
  entry.rev++
  entry.updatedAt = Date.now()
  recordRev(entry)
}

async function persist(ctx, sessionId, entry, opts = {}) {
  const p = storagePaths(ctx, sessionId)
  const {rev, doc, baseline, lastModifiedBy, updatedAt} = entry
  try {
    await fs.mkdir(p.dir, {recursive:true})
    await atomicWrite(p.json, JSON.stringify({version:1, rev, doc, baseline, lastModifiedBy, updatedAt}))
  } catch (e) {
    problem(503, '草稿写入失败，请检查目录权限或磁盘空间。' + e.message)
  }
  // JSON 是唯一权威数据。发布独立对象，以免稍后推进 baseline 时泄漏未提交的状态。
  entries.set(sessionId, {...entry, history:new Map(entry.history)})
  if (opts.writeSvg !== false) {
    try { await atomicWrite(p.svg, docToSvg(doc)) }
    catch (e) { problem(503, 'JSON 已保存，SVG 写入失败。' + e.message) }
  }
}

const same = isDeepStrictEqual
function conflict(where) {
  problem(409, '并发编辑冲突（' + where + '）。请先下载本地 JSON 备份，再载入最新画布并核对修改。')
}

// 三方合并。标量、点集、路径分别作为原子值；图层及零件按稳定 ID 递归。
function mergeValue(base, host, local, where) {
  if (same(local,base) || same(local,host)) return host
  if (same(host,base)) return local
  if (![base,host,local].every(isObj)) conflict(where)
  if (base.type && (base.type !== host.type || base.type !== local.type)) conflict(where + '.type')
  const result = {}
  for (const key of new Set([...Object.keys(base), ...Object.keys(host), ...Object.keys(local)])) {
    const label = where + '.' + key
    const value = (key === 'layers' || key === 'shapes')
      ? mergeList(base[key], host[key], local[key], label)
      : mergeValue(base[key], host[key], local[key], label)
    if (value !== undefined) result[key] = value
  }
  return result
}

function mergeList(base, host, local, where) {
  const maps = [base,host,local].map(list => new Map(list.map(o => [o.id,o])))
  const values = new Map()
  for (const id of new Set(maps.flatMap(m => [...m.keys()]))) {
    const [b,h,c] = maps.map(m => m.get(id))
    const v = mergeValue(b,h,c,where + '[' + id + ']')
    if (v) values.set(id,v)
  }
  // 仅比较三方都存在的成员，避免插入/删除被当成重排。
  const [b,h,c] = maps.map(m => [...m.keys()].filter(id => maps.every(x => x.has(id))))
  const order = mergeValue(b,h,c,where + ' 顺序')
  const common = new Set(order)
  const groups = new Map([[null,[]], ...order.map(id => [id,[]])])
  const anchors = new Map()
  for (const list of [host,local]) {
    let anchor = null
    for (const {id} of list) {
      if (common.has(id)) { anchor = id; continue }
      if (!values.has(id)) continue
      if (anchors.has(id)) {
        if (anchors.get(id) !== anchor) conflict(where + ' 新增位置')
        continue
      }
      anchors.set(id,anchor)
      groups.get(anchor).push(id)
    }
  }
  return [...groups.get(null), ...order.flatMap(id => [id,...groups.get(id)])].map(id => values.get(id))
}

function applyClientDoc(entry, raw, baseRev) {
  validateBoard(raw)
  const base = entry.history.get(baseRev)
  if (!base) conflict('找不到版本 ' + baseRev)
  const local = normalizeDoc(raw)
  const merged = baseRev !== entry.rev
  const next = merged ? mergeValue(base,entry.doc,local,'画布') : local
  validateBoard(next)
  const ids = next.layers.flatMap(l => l.shapes.map(s => s.id))
  if (new Set(ids).size !== ids.length) conflict('图形 ID 跨层重复')
  if (!same(entry.doc,next)) {
    entry.doc = next
    entry.lastModifiedBy = 'user'
    bump(entry)
  }
  return { merged, normalized: !same(raw,local) }
}

async function ensureLoaded(ctx, sessionId) {
  if (entries.has(sessionId)) {
    const hit = entries.get(sessionId)
    entries.delete(sessionId)
    entries.set(sessionId, hit)
    return hit
  }
  let entry = null
  const sp = storagePaths(ctx, sessionId)
  // 兼容早期纯下划线命名规则的旧草稿文件，避免升级后读取不到历史画布
  const legacyBase = String(sessionId).replace(/[^a-zA-Z0-9_-]/g, '_')
  const legacyJson = path.join(sp.dir, `${legacyBase}.json`)
  const candidates = legacyBase !== safeName(sessionId) ? [sp.json, legacyJson] : [sp.json]
  for (const file of candidates) {
    try {
      const raw = JSON.parse(await fs.readFile(file, 'utf8'))
      if (!isObj(raw) || !isObj(raw.doc)) problem(422, '草稿结构不完整')
      validateBoard(raw.doc)
      if (raw.baseline) validateBoard(raw.baseline)
      const doc = normalizeDoc(raw.doc)
      entry = {
        doc,
        baseline: raw.baseline ? normalizeDoc(raw.baseline) : clone(doc),
        rev: num(raw.rev, 1),
        lastModifiedBy: raw.lastModifiedBy === 'model' ? 'model' : 'user',
        updatedAt: num(raw.updatedAt, Date.now()),
        history: new Map(),
      }
      break
    } catch (err) {
      if (err.code !== 'ENOENT') problem(503, '无法读取草稿，已停止覆盖。请备份并检查 ' + file + '。' + err.message)
    }
  }
  if (!entry) {
    entry = { doc: emptyDoc(), baseline: emptyDoc(), rev: 1, lastModifiedBy: 'model', updatedAt: Date.now(), history: new Map() }
  }
  recordRev(entry)
  entries.set(sessionId, entry)
  return entry
}

// ---------- 工具定义与执行 ----------

const LAYER_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: '图层唯一 id（可选，省略时自动生成；upsert_layer 时按 id 或 name 定位已有图层）' },
    name: { type: 'string', description: '图层名称，用物体/部件命名，如「桌子」「左边的椅子」' },
    x: { type: 'number', description: '图层整体水平偏移（默认 0）' },
    y: { type: 'number', description: '图层整体垂直偏移（默认 0）' },
    scaleX: { type: 'number', description: '图层整体水平缩放倍数（默认 1）' },
    scaleY: { type: 'number', description: '图层整体垂直缩放倍数（默认 1）' },
    rotation: { type: 'number', description: '图层整体旋转角度（度，绕图层中心，默认 0）' },
    pivotX: { type: 'number', description: '图层整体缩放/旋转支点的 X 坐标（可选；省略时按内容包围盒中心计算，替换已有图层时会保留原支点）' },
    pivotY: { type: 'number', description: '图层整体缩放/旋转支点的 Y 坐标（可选；同上）' },
    opacity: { type: 'number', description: '图层不透明度 0~1（默认 1）' },
    visible: { type: 'boolean', description: '是否可见（默认 true）' },
    shapes: { type: 'array', description: '该物体由哪些几何图形组成（画布绝对坐标）。更新已有图层时若省略此字段，则保留该层原有全部图形不变，仅更新图层变换/名称/显隐等属性（最省 token）', items: { type: 'object' } },
  },
  anyOf: [{required:['name']}, {required:['id']}],
}

const TOOL_DESCRIPTION = `在「多图层矢量画板」上绘制和修改纯矢量草图/矢量图（示意图、矢量插画、家具布置、房间布局、产品结构、流程草图等），供用户与你在画板中协作编辑。用户说“画个矢量图 / 画矢量图 / 画矢量插画 / 画个草图”时都用本工具画到画板。

核心约定：
1. 按语义物体拆分图层：例如画一个房间里的桌椅，把「桌子」画成一个图层（Layer），几把「椅子」各自（或一组）作为独立图层。每个物体内部用多个 shapes 拼出它的几何轮廓（桌面 rect、桌腿 rect/line 等）。后排列的图层叠放在更上层。
2. 优先用 upsert_layer 更新单个图层，严禁用 draw 全量覆盖或重发整幅画布（会覆盖用户其它手改且产生巨量坐标输出）。局部更新按最省 token 方式选择：
   - 只移动/缩放/旋转/显隐整层：upsert_layer 传 { id, name, x, y, ... } 并省略 shapes（自动保留该层原有全部图形）。
   - 只改层内几个零件：upsert_layer 传 mergeShapes: true 且 layer.shapes 只放变动的零件（支持只传 { id, dx, dy } 等部分字段），未列出的零件不变。
   - 替换整层几何结构：upsert_layer 传完整 shapes。
   查看画布先 read（默认只回图层清单和用户改动摘要，含完整磁盘 JSON 路径）；只需部分图层细节时用 read 加 layerIds: ["图层id或名称"] 只读需要的层。
3. 用户在画板中移动/缩放/旋转图层时，修改的是图层的 x/y/scaleX/scaleY/rotation 字段；移动图层内单个图形时，修改的是图形的 dx/dy/rotate/scaleX/scaleY。收到用户回传的修改报告或发现用户改动时，保持未改动的图层不变。
4. 图层的 pivotX/pivotY 是整体旋转/缩放的固定支点（通常由画板根据用户摆放固定，不要随意改动；upsert_layer 替换已有图层且未传 pivotX/pivotY 时会自动保留原值）。
5. 子代理（subagent）协同：子代理调用 sketch 时，内容会自动直接写入其所属主会话的画板（而非子会话私有草稿），用户和主代理立即可见；主代理把绘制任务分派给子代理后，直接在主会话画板上用 read / upsert_layer 合成结果即可。多个子代理并行各画一部分时，请让各子代理使用各自独立、语义清晰的图层 name（或明确指定图层 id）并用 upsert_layer 添加，避免互相覆盖同名图层。

图层 Layer 字段：{ id?, name, shapes: Shape[], x?=0, y?=0, scaleX?=1, scaleY?=1, rotation?=0(度), opacity?=1, visible?=true, pivotX?, pivotY? }。shapes 坐标使用画布绝对坐标（像素，原点左上角）。
图形 Shape 通用字段：{ id?, type, fill?, stroke?(默认#2f3640), strokeWidth?(默认2), opacity?, dx?=0, dy?=0, rotate?=0, scaleX?=1, scaleY?=1, dash? }。封闭形状若只想画空心描边请写 fill:"none"。
各 type 的几何字段：
- rect: x, y, width, height, rx?(圆角)
- circle: cx, cy, r
- ellipse: cx, cy, rx, ry
- line: x1, y1, x2, y2 (可选 arrow:true 画箭头)
- polyline(不闭合折线) / polygon(闭合多边形，可 fill): points: [[x1,y1],[x2,y2],...]
- path: d (SVG path 字符串，适合曲线/不规则轮廓，如 "M100 200 Q150 150 200 200")
- text: x, y, text, fontSize?(默认18) （x,y 为文字基线位置）

示例（一个桌子图层）：
{"id":"table","name":"桌子","shapes":[
 {"type":"rect","x":200,"y":220,"width":240,"height":18,"rx":4,"fill":"#c89b6d"},
 {"type":"rect","x":215,"y":238,"width":12,"height":110,"fill":"#a6784c"},
 {"type":"rect","x":413,"y":238,"width":12,"height":110,"fill":"#a6784c"}
]}
工具执行后画布立即同步到用户界面；用户编辑后通过「发送给模型」或你在工具返回中看到的用户改动提示与你同步。`

function summarizeLayers(doc) {
  return doc.layers.map((l, i) => `${i + 1}. 「${l.name}」(${l.id})：${l.shapes.length} 个图形，偏移 (${round1(l.x)}, ${round1(l.y)})，缩放 (${round2(l.scaleX)}, ${round2(l.scaleY)})，旋转 ${round1(l.rotation)}°${l.visible ? '' : '（隐藏）'}`).join('\n') || '（画布暂无图层）'
}

function summarizeShapeTypes(shapes) {
  const counts = new Map()
  for (const s of shapes) {
    const label = TYPE_LABEL[s.type] || s.type
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  return counts.size ? `（构成：${[...counts.entries()].map(([k, n]) => `${k}×${n}`).join('、')}）` : '（空图层）'
}

/** 坐标 1 位小数精度（画板场景足够，显著减少数字字符串 token） */
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10

/** 单个图层精简序列化：省略默认值字段、坐标保留 1 位小数，减小模型上下文占用 */
function compactLayerForModel(l) {
  const o = { ...l }
  for (const [key,value] of Object.entries({x:0,y:0,rotation:0,scaleX:1,scaleY:1,visible:true,opacity:1})) {
    if (o[key] === value) delete o[key]
  }
  o.shapes = l.shapes.map(s => {
    const so = {...s}
    // 保留几何与颜色，包括默认端点为 80 的 x2/y2，以及随类型变化的填充和描边。
    for (const [key,value] of Object.entries({dx:0,dy:0,rotate:0,scaleX:1,scaleY:1,opacity:1,strokeWidth:2})) {
      if (so[key] === value) delete so[key]
    }
    return so
  })
  return o
}

function compactDocForModel(doc) {
  const layers = doc.layers.map((l) => compactLayerForModel(l))
  return JSON.stringify({ width: doc.width, height: doc.height, background: doc.background, layers })
}

function renderToolResult(_args, value) {
  const v = value || {}
  const parts = []
  parts.push(v.ok === false ? `操作失败：${v.message || '未知错误'}` : (v.message || '已完成'))
  if (v.userChanges) {
    parts.push(`\n【注意：用户在你上次查看画布后手动修改了画板】\n以下是尚未同步给你的用户改动详情：\n${v.userChanges}\n后续修改请基于当前真实画布进行，不要抹掉用户有意保留的改动。`)
  }
  if (v.layersSummary) {
    parts.push(`\n当前图层（从底层到顶层）：\n${v.layersSummary}`)
  }
  if (v.sceneJson) {
    parts.push(`\n完整画布精简 JSON：\n${v.sceneJson}`)
  }
  if (v.layersJson) {
    parts.push(`\n指定图层精简 JSON：\n${v.layersJson}`)
  }
  return [{ type: 'text', text: parts.join('\n') }]
}

async function runSketchTool(ctx, args, exec) {
  const agent = exec?.agent
  // 子代理（origin === 'subagent'）沿 session.header.parentSession 追溯到主会话画板，
  // 使子代理绘制的图层直接出现在用户和主代理看到的同一块画布上，方便主代理后续合成。
  const callerId = String(agent?.id || agent?.session?.header?.id || agent?.session?.id || '')
  const sessionId = resolveBoardSessionId(ctx, agent)
  if (!sessionId) return { ok: false, message: '当前调用不处于会话上下文中，无法定位画板。' }
  const shareNote = callerId && callerId !== sessionId
    ? `（已写入主会话共享画板，会话 ID：${sessionId}；用户和主代理均可直接查看并继续合成）`
    : ''

  return withBoard(ctx, sessionId, entry => executeSketch(ctx, sessionId, entry, args, shareNote))
}

async function executeSketch(ctx, sessionId, entry, args, shareNote) {
  const pendingDiff = diffDocs(entry.baseline, entry.doc)
  const action = args?.action

  const commitModel = (nextDoc, syncBaselineAll) => {
    validateBoard(nextDoc)
    entry.doc = normalizeDoc(nextDoc)
    if (syncBaselineAll) {
      entry.baseline = clone(entry.doc)
    }
    entry.lastModifiedBy = 'model'
    bump(entry)
    return persist(ctx, sessionId, entry)
  }

  switch (action) {
    case 'draw': {
      if (!Array.isArray(args.layers)) return { ok: false, message: 'draw 操作需要提供 layers 数组。' }
      const next = {
        width: num(args.width, entry.doc.width || 800),
        height: num(args.height, entry.doc.height || 600),
        background: str(args.background, entry.doc.background || DEFAULT_BG),
        layers: args.layers,
      }
      await commitModel(next, true)
      return {
        ok: true,
        message: `已在画板上绘制 ${entry.doc.layers.length} 个图层（画布 ${entry.doc.width}×${entry.doc.height}）。请提醒用户点击会话右上角或左侧边栏的「画板」按钮查看，可以直接拖动、缩放、旋转图层后点「发送给模型」与你协作。后续局部修改请优先使用 upsert_layer。${pendingDiff.isEmpty ? '' : '（注意：此前未同步给您的用户改动已被本次整图覆盖。）'}${shareNote}`,
        layersSummary: summarizeLayers(entry.doc),
      }
    }

    case 'upsert_layer': {
      if (!isObj(args.layer)) return { ok: false, message: 'upsert_layer 操作需要提供 layer 对象。' }
      const rawId = typeof args.layer.id === 'string' && args.layer.id.trim() ? args.layer.id : ''
      const rawName = typeof args.layer.name === 'string' ? args.layer.name : ''
      let idx = rawId ? entry.doc.layers.findIndex((l) => l.id === rawId) : -1
      if (!rawId.trim() && !rawName.trim()) problem(422, '请提供图层 id 或名称')
      if (!rawId && rawName) {
        const matches = entry.doc.layers.filter(l => l.name === rawName)
        if (matches.length > 1) problem(422, '存在同名图层，请按 id 更新')
        idx = entry.doc.layers.indexOf(matches[0])
      }

      // 冲突集合只统计“其它图层”的 id，允许被替换图层沿用原有图层 id 和图形 id（保证 Diff 连续）
      const targetId = idx >= 0 ? entry.doc.layers[idx].id : null
      const otherLayers = entry.doc.layers.filter((l) => l.id !== targetId)
      const usedLayerIds = new Set(otherLayers.map((l) => l.id))
      const usedShapeIds = new Set(otherLayers.flatMap((l) => l.shapes.map((s) => s.id)))
      const targetBefore = idx >= 0 ? entry.doc.layers[idx] : null
      // 省 token 的两种局部更新方式：
      // 1) 更新已有图层时省略 shapes：仅改图层变换/名称/显隐等属性，完整保留原图形；
      // 2) mergeShapes: true：按图形 id 局部合并传入零件（允许只传 { id, dx, dy } 等部分字段），未列出的零件原样保留。
      let shapesForLayer = args.layer.shapes
      if (shapesForLayer !== undefined && !Array.isArray(shapesForLayer)) problem(422, 'shapes 必须为数组')
      if (targetBefore && !Array.isArray(shapesForLayer)) {
        shapesForLayer = targetBefore.shapes
      } else if (targetBefore && args.mergeShapes === true && Array.isArray(shapesForLayer)) {
        const baseList = targetBefore.shapes.map((s) => clone(s))
        const idxById = new Map(baseList.map((s, i) => [s.id, i]))
        const additions = []
        const seen = new Set()
        for (const rawS of shapesForLayer) {
          if (!isObj(rawS)) problem(422, '图形补丁格式错误')
          if (rawS.id && seen.has(rawS.id)) problem(422, '零件补丁包含重复 id')
          if (rawS.id) seen.add(rawS.id)
          if (rawS.id && idxById.has(rawS.id)) {
            const at = idxById.get(rawS.id)
            baseList[at] = { ...baseList[at], ...rawS }
          } else if (rawS.type) {
            additions.push(rawS)
          } else problem(422, '新增图形必须指定 type，请检查图形 id')
        }
        shapesForLayer = [...baseList, ...additions]
      }
      const combined = { ...targetBefore, ...args.layer, shapes: shapesForLayer }
      validateBoard({layers:[combined]})
      if (targetId) combined.id = targetId
      const incoming = normalizeLayer(combined, usedLayerIds, usedShapeIds)
      const layerUserChanged = targetBefore && (entry.baseline.layers || []).some((l) => l.id === targetId && JSON.stringify(l) !== JSON.stringify(targetBefore))
      let overwrittenUserNote = ''
      if (layerUserChanged) {
        const oneDiff = diffDocs(
          { width: entry.doc.width, height: entry.doc.height, layers: (entry.baseline.layers || []).filter((l) => l.id === targetId) },
          { width: entry.doc.width, height: entry.doc.height, layers: [targetBefore] },
        )
        overwrittenUserNote = `【提醒：本次更新前，图层「${incoming.name}」已有以下手动修改，请核对更新结果】：\n${oneDiff.text}\n若用户希望保留那些手动调整，请据此在新图层中恢复。`
      }

      const next = { ...entry.doc, layers: entry.doc.layers.map((l) => ({ ...l })) }
      if (idx >= 0) next.layers[idx] = incoming
      else next.layers.push(incoming)

      // 仅确认补丁显式触及的字段。未发送的画布、排序及同层手改仍需保留。
      const baseline = clone(entry.baseline)
      const prior = baseline.layers.find(l => l.id === incoming.id)
      if (!targetBefore) {
        // 模型使用已被用户删除的 ID 重建图层时，同步该 ID 的整个基线。
        if (prior) baseline.layers.splice(baseline.layers.indexOf(prior),1)
        baseline.layers.push(incoming)
      } else if (prior) {
        for (const key of Object.keys(args.layer)) {
          if (key !== 'shapes' && Object.hasOwn(incoming,key)) prior[key] = incoming[key]
        }
        if (Array.isArray(args.layer.shapes)) {
          if (!args.mergeShapes) prior.shapes = incoming.shapes
          else {
            const beforeIds = new Set(targetBefore?.shapes.map(s => s.id))
            const original = new Map(prior.shapes.map(s => [s.id,s]))
            const patches = new Map(args.layer.shapes.map(s => [s.id,s]))
            for (const shape of incoming.shapes) {
              const old = original.get(shape.id)
              if (!beforeIds.has(shape.id)) {
                if (old) prior.shapes.splice(prior.shapes.indexOf(old),1)
                prior.shapes.push(shape)
                continue
              }
              const patch = patches.get(shape.id)
              if (!old || !patch) continue
              if (old.type !== shape.type) prior.shapes[prior.shapes.indexOf(old)] = shape
              else for (const key of Object.keys(patch)) {
                if (Object.hasOwn(shape,key)) old[key] = shape[key]
                else delete old[key]
              }
            }
          }
        }
      }
      validateBoard(baseline)
      entry.baseline = baseline
      await commitModel(next,false)

      const remainingDiff = diffDocs(entry.baseline, entry.doc)
      const result = {
        ok: true,
        message: `${idx >= 0 ? '已更新' : '已新增'}图层「${incoming.name}」(id: ${incoming.id})，当前共 ${entry.doc.layers.length} 个图层。画布已同步到画板。${shareNote}`,
        layersSummary: summarizeLayers(entry.doc),
      }
      const uc = [overwrittenUserNote, remainingDiff.isEmpty ? '' : remainingDiff.text].filter(Boolean).join('\n\n')
      if (uc) result.userChanges = uc
      return result
    }

    case 'remove_layer': {
      const key = String(args.layerId || args.name || '').trim()
      if (!key) return { ok: false, message: 'remove_layer 需要提供 layerId（图层 id 或名称）。' }
      let idx = entry.doc.layers.findIndex(l => l.id === key)
      if (idx < 0) {
        const matches = entry.doc.layers.filter(l => l.name === key)
        if (matches.length > 1) problem(422, '存在同名图层，请按 id 删除')
        idx = entry.doc.layers.indexOf(matches[0])
      }
      if (idx < 0) return { ok: false, message: `未找到图层「${key}」。当前图层：\n${summarizeLayers(entry.doc)}` }
      const removedName = entry.doc.layers[idx].name
      const removedId = entry.doc.layers[idx].id
      const next = { ...entry.doc, layers: entry.doc.layers.filter((l) => l.id !== removedId) }
      entry.baseline = { ...entry.baseline, layers: (entry.baseline.layers || []).filter((l) => l.id !== removedId) }
      await commitModel(next, false)
      const result = {
        ok: true,
        message: `已删除图层「${removedName}」(${removedId})。${shareNote}`,
        layersSummary: summarizeLayers(entry.doc),
      }
      const dc = diffDocs(entry.baseline, entry.doc).text
      if (dc) result.userChanges = dc
      return result
    }

    case 'read': {
      // 默认只返回图层摘要清单与未同步的用户改动 Diff（极省上下文）；
      // 传入 layerIds 时仅返回指定图层（按 id 或名称匹配）的精简几何 JSON；
      // 显式 includeShapes: true 时才返回整幅画布的精简 JSON。
      const changes = pendingDiff.isEmpty ? '' : pendingDiff.text
      const wantIds = Array.isArray(args.layerIds) ? args.layerIds.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []
      const includeAll = args.includeShapes === true
      if (!pendingDiff.isEmpty) {
        entry.baseline = clone(entry.doc)
        bump(entry)
      }
      await persist(ctx, sessionId, entry)
      let message
      const result = { ok: true, layersSummary: summarizeLayers(entry.doc) }
      if (wantIds.length) {
        const matched = entry.doc.layers.filter((l) => wantIds.some((w) => l.id === w || l.name === w || l.name.includes(w)))
        result.layersJson = JSON.stringify(matched.map((l) => compactLayerForModel(l)))
        message = matched.length
          ? `已按请求返回 ${matched.length} 个指定图层的精简几何 JSON（已省略默认字段，偏移/旋转/dx/dy 默认 0、scale 默认 1）。未列出的其它图层保持不变。${shareNote}`
          : `未找到匹配的图层（查找条件：${wantIds.join('、')}），请参考下方图层摘要清单中的准确 id 或名称。${shareNote}`
      } else if (includeAll) {
        result.sceneJson = compactDocForModel(entry.doc)
        message = `以下是画布精简 JSON（省略默认字段）及未同步的用户改动。${shareNote}`
      } else {
        message = `以下是当前图层摘要清单（默认不含顶点坐标以节省上下文；如需查看某几个图层内部几何，请传 layerIds: ["图层id或名称"] 单独读取，或在磁盘草稿 JSON 的 .doc 中查看完整数据：${storagePaths(ctx, sessionId).json}）。${shareNote}`
      }
      result.message = message
      if (changes) result.userChanges = changes
      return result
    }

    case 'clear': {
      await commitModel({ width: entry.doc.width, height: entry.doc.height, background: entry.doc.background, layers: [] }, true)
      return { ok: true, message: `已清空画布上的所有图层。${shareNote}`, layersSummary: summarizeLayers(entry.doc) }
    }

    default:
      return { ok: false, message: `不支持的 action: ${String(action)}。可选 draw / upsert_layer / remove_layer / read / clear。` }
  }
}

// ---------- 插件入口 ----------

export function apply(ctx) {
  // 0. 轻量触发引导：只说明“何时优先用画板画”，具体图层/图形格式仍由 sketch 工具描述承担（不重复）
  const systemPrompt = ctx.get('systemPrompt')
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    ctx.effect(() => systemPrompt.section({
      name: 'dsh-sketch-trigger',
      order: 240,
      text: '画板矢量草图协作：只要用户表达“想画图/绘图”且未明确要求导出文件或照片级写实图像——包括“画个矢量图 / 画矢量图 / 画个矢量插画 / 画个矢量草图 / 画草图 / 示意图 / 布局图 / 流程图”或日常口语“帮我画 / 画个 / 绘图 / 我要画图 / 画一下……”——必须优先调用 sketch 工具在「多图层矢量画板」中按物体分图层绘制，不要只回复 SVG/HTML 代码或另存 .svg 文件（用户说“画矢量图”默认就是要画到画板，不等于要导出 SVG 文件）。只有用户明确说“导出/保存 SVG 或 PNG 文件到路径给我”或要照片级写实摄影图时，才按用户指定方式处理（也可先画到画板再提供 SVG 导出）。若主代理委派子代理（subagent）参与绘图：子代理直接调用 sketch 工具即可，画板插件会自动把子代理绘制的图层写入主会话共享画板；主代理在子代理完成后直接用 sketch 的 read 查看全部图层并用 upsert_layer 继续合成，不要让子代理另存文件绕开画板。画完后提醒用户点会话右上角或左侧边栏的「画板」按钮查看、手动修改并发送回给你。',
    }), 'dsh-sketch: prompt trigger section')
  }

  // 1. 注册模型工具（全局兜底 + 每个 agent 自身 scope 注册）
  const definition = {
    name: 'sketch',
    description: TOOL_DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['draw', 'upsert_layer', 'remove_layer', 'read', 'clear'],
          description: 'draw=整幅替换/首次绘制（严禁用 draw 改局部，避免重发全部坐标）；upsert_layer=新增或按 id/name 更新单个图层（省略 shapes 可只改图层位置/旋转/缩放，mergeShapes:true 可局部合并零件）；remove_layer=删除图层；read=读取用户改动与图层清单（传 layerIds 按需读指定图层几何）；clear=清空画布',
        },
        width: { type: 'number', description: '画布宽度（像素），默认 800，仅 draw 生效' },
        height: { type: 'number', description: '画布高度（像素），默认 600，仅 draw 生效' },
        background: { type: 'string', description: '画布背景色，默认 #ffffff，仅 draw 生效' },
        layers: { type: 'array', items: LAYER_SCHEMA, description: '完整图层列表（仅 draw 时必填），按从底层到顶层排列' },
        layer: LAYER_SCHEMA,
        mergeShapes: { type: 'boolean', description: '仅 upsert_layer：为 true 且目标图层已存在时，layer.shapes 中的图形按 id 局部合并到原图形列表（允许只传部分字段如 {id, dx, dy}），未列出的原图形不变，避免重传整层零件' },
        layerId: { type: 'string', description: '要删除的图层 id 或名称（remove_layer 时必填）' },
        layerIds: { type: 'array', items: { type: 'string' }, description: '仅 read：只读取指定图层（按 id 精确或名称包含匹配）的精简几何 JSON；不传则只返回图层摘要清单与用户改动 Diff' },
        includeShapes: { type: 'boolean', description: '仅 read：显式设为 true 时返回整幅画布精简几何 JSON（默认 false 只回摘要清单，大画布慎用）' },
      },
      required: ['action'],
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: renderToolResult,
    },
    async execute(args, exec) {
      try { return await runSketchTool(ctx, args, exec) }
      catch (err) { return {ok:false, message:err.message} }
    },
  }
  const tools = ctx.get('tools')
  if (tools) ctx.effect(() => tools.register(definition), 'dsh-sketch: register sketch tool')

  // 关键：DSH 的 preset / vision-router 切换模型时会对会话调用 tools.restrict({ allow }) 白名单，
  // 该白名单只过滤“继承自外层的工具”；在 agent.ctx 自身 scope 注册的 own 工具豁免白名单过滤，
  // 从而避免会话中途切换模型或视觉路由后 sketch 从工具列表消失。
  const boundAgentScopes = new Set()
  const bindAgentScopeTool = (agent) => {
    if (!agent || !agent.ctx) return
    const aid = String(agent.id || '')
    if (!aid || boundAgentScopes.has(aid)) return
    const agentCtx = agent.ctx
    if (!agentCtx.tools || typeof agentCtx.tools.register !== 'function' || typeof agentCtx.effect !== 'function') return
    try {
      agentCtx.effect(() => {
        boundAgentScopes.add(aid)
        const dispose = agentCtx.tools.register(definition)
        return () => { boundAgentScopes.delete(aid); if (typeof dispose === 'function') dispose() }
      }, 'dsh-sketch: agent-scoped sketch tool')
    } catch { /* agent scope already has a conflicting registration */ }
  }
  ctx.effect(() => {
    const removers = []
    const onCreated = (payload) => bindAgentScopeTool(payload?.agent)
    const onDisposed = (payload) => {
      const aid = String(payload?.agent?.id || '')
      if (aid) boundAgentScopes.delete(aid)
    }
    const onPreset = (agentId) => {
      const agents = ctx.get('agents')
      const id = typeof agentId === 'string' ? agentId : agentId?.id || agentId?.agent?.id
      if (id && agents?.get) bindAgentScopeTool(agents.get(id))
    }
    if (typeof ctx.on === 'function') {
      removers.push(ctx.on('agent/created', onCreated))
      removers.push(ctx.on('agent/disposed', onDisposed))
      removers.push(ctx.on('agent-preset/selected', onPreset))
    }
    // 立即给当前所有在线会话绑定 agent scope 工具（含已打开的当前会话，下一回合即恢复 sketch）
    const agents = ctx.get('agents')
    if (agents && typeof agents.list === 'function') {
      for (const a of agents.list()) bindAgentScopeTool(a)
    }
    return () => {
      for (const off of removers) if (typeof off === 'function') off()
      boundAgentScopes.clear()
    }
  }, 'dsh-sketch: bind sketch tool to agent scopes')

  // 2. 注册浏览器画板与 Host 的 HTTP 接口
  ctx.inject(['webServer', 'agents'], (wsCtx) => {
    const server = wsCtx.get('webServer') || ctx.get('webServer')
    const getAgents = () => wsCtx.get('agents') || ctx.get('agents')
    if (!server) return

    const route = server.register({
      kind: 'exact',
      path: '/api/dsh-sketch',
      auth: 'required',
      async handler(req, res) {
        const sendJson = (status, payload) => {
          res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(JSON.stringify(payload))
        }
        if (req.method !== 'POST') {
          sendJson(405, { ok: false, message: 'Method Not Allowed' })
          return
        }
        try {
          const chunks = []
          let size = 0
          let tooLarge = false
          for await (const chunk of req) {
            size += chunk.length
            if (size > 32 * 1024 * 1024) { tooLarge = true; break }
            chunks.push(chunk)
          }
          if (tooLarge) {
            sendJson(413, { ok: false, message: '请求体过大（上限 32MB）' })
            try { req.destroy() } catch { /* ignore */ }
            return
          }
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
          if (!isObj(body)) {
            sendJson(400, { ok: false, message: '请求体必须是 JSON 对象' })
            return
          }
          const agents = getAgents()
          const sessionId = typeof body.sessionId === 'string' && body.sessionId ? body.sessionId : ''

          if (body.action === 'list_sessions') {
            const list = (agents?.list?.() || []).map((a) => ({
              id: a.id,
              status: a.status || 'idle',
              cwd: a.session?.header?.cwd || '',
              origin: a.session?.header?.origin || 'user',
            })).filter((s) => s.origin !== 'subagent')
            sendJson(200, { ok: true, sessions: list })
            return
          }

          if (!sessionId) {
            sendJson(400, { ok: false, message: '缺少 sessionId（当前会话 ID）。请从会话页面顶部的「画板」按钮进入，或在画板顶部选择会话。' })
            return
          }
          if (sessionId.length > 128 || /[\\/]|\.\./.test(sessionId)) {
            sendJson(400, { ok: false, message: 'sessionId 格式不合法' })
            return
          }

          await withBoard(ctx, sessionId, async (entry) => {
            if (body.action === 'get') {
              const agent = agents?.get?.(sessionId)
              const statusFields = { agentStatus: agent?.status || 'idle', agentOnline: Boolean(agent) }
              // 增量轮询：客户端已知最新 rev 时不重算 Diff、不回传整个大画布 JSON（仅回几十字节状态）
              if (typeof body.knownRev === 'number' && body.knownRev === entry.rev) {
                sendJson(200, { ok: true, rev: entry.rev, unchanged: true, lastModifiedBy: entry.lastModifiedBy, ...statusFields })
                return
              }
              sendJson(200, {
                ok: true,
                doc: entry.doc,
                rev: entry.rev,
                lastModifiedBy: entry.lastModifiedBy,
                updatedAt: entry.updatedAt,
                ...statusFields,
                diff: diffForClient(diffDocs(entry.baseline, entry.doc)),
                paths: storagePaths(ctx, sessionId),
              })
              return
            }

            if (body.action === 'save') {
              if (!isObj(body.doc)) {
                sendJson(400, { ok: false, message: '缺少 doc' })
                return
              }
              const mergeInfo = applyClientDoc(entry, body.doc, body.baseRev)
              // 高频草稿保存只写紧凑 JSON，不重生成多图层 SVG
              await persist(ctx, sessionId, entry, { writeSvg: false })
              const payload = {
                ok: true,
                rev: entry.rev,
                diff: diffForClient(diffDocs(entry.baseline, entry.doc)),
                persisted: true,
                ...mergeInfo,
              }
              // 仅在发生三方合并、Host 返回文档与客户端不一致时才回传完整 doc，避免每次保存多传输几百 KB
              if (mergeInfo.merged || mergeInfo.normalized) payload.doc = entry.doc
              sendJson(200, payload)
              return
            }

            if (body.action === 'export_svg') {
              if (isObj(body.doc)) validateBoard(body.doc)
              const doc = isObj(body.doc) ? normalizeDoc(body.doc) : entry.doc
              const svg = docToSvg(doc)
              const p = storagePaths(ctx, sessionId)
              const outFile = path.join(p.dir, `${safeName(sessionId)}-export.svg`)
              let svgSaved = false
              try {
                await fs.mkdir(p.dir, { recursive: true })
                await atomicWrite(outFile, svg)
                svgSaved = true
              } catch { /* ignore write error */ }
              sendJson(200, { ok: true, svg, path: svgSaved ? outFile : undefined })
              return
            }

            if (body.action === 'send') {
              if (!isObj(body.doc)) {
                sendJson(400, { ok: false, message: '缺少 doc' })
                return
              }
              const note = typeof body.note === 'string' ? body.note.trim() : ''
              const mergeInfo = applyClientDoc(entry, body.doc, body.baseRev)
              const diff = diffDocs(entry.baseline, entry.doc)
              // 消息内引用文件，先写入可读快照。投递失败时不推进认知基线。
              await persist(ctx, sessionId, entry)

              if (!note && diff.isEmpty) {
                sendJson(200, {
                  ok: false, nothingToSend: true, rev: entry.rev, doc: entry.doc, diff, ...mergeInfo,
                  message: '自模型上次查看以来画布没有新的改动，也没有填写附言。你可以先移动/新增图形，或写一句给模型的指令。',
                })
                return
              }

              const agent = agents?.get?.(sessionId)
              if (!agent || typeof agent.followup !== 'function') {
                sendJson(200, {
                  ok: false, offline: true, rev: entry.rev, doc: entry.doc, diff, ...mergeInfo,
                  message: '该会话当前未在线（模型未加载），修改已为你保存在画板草稿中。请先在 DSH 左侧会话列表里点击打开该会话使其上线，再回画板点击「发送给模型」。',
                })
                return
              }

              const p = storagePaths(ctx, sessionId)
              // Diff 过长时智能截断保护（正常手改 Diff 一般 1~5KB；完整数据已落盘可随时 read）
              const diffTextForPrompt = diff.text.length > 18000
                ? diff.text.slice(0, 18000) + '\n…（文字 Diff 超长已截断；可用 sketch read 按图层读取当前坐标，完整场景见磁盘 JSON）'
                : diff.text
              const promptParts = []
              if (note) promptParts.push(`【用户在画板上的附言】\n${note}`)
              promptParts.push('【用户在「画板」上手动调整了草图，以下是精确变更报告（已区分改了的和没改的）】')
              promptParts.push(diff.isEmpty
                ? '本次用户没有额外修改画布元素（仅发送附言），画布与上次一致。'
                : diffTextForPrompt)
              promptParts.push(`【当前图层概览（从底层到顶层）】\n${summarizeLayers(entry.doc)}`)
              promptParts.push(
                `【数据位置与低耗读取/修改方式（本条消息刻意不内联全部顶点坐标，为你节省上下文）】\n` +
                `- 完整场景 JSON 已保存：${p.json}（紧凑 JSON，画布数据位于 .doc 字段）；多图层 SVG 已同步至：${p.svg}\n` +
                `- 需要查看某几个图层的内部几何时，调用 sketch({ action: "read", layerIds: ["图层id或名称"] }) 只读所需图层（不要每次读全量坐标）。\n` +
                `- 修改画布时请严守局部更新：①只移动/旋转/缩放整层用 upsert_layer 传 { id, name, x, y, rotation, ... } 且省略 shapes（保留原图形）；②只改层内几个零件用 upsert_layer + mergeShapes: true 只传变动零件；③严禁用 draw 重发整幅坐标！请保留用户已改好的图层和未改属性，处理后简要说明你的调整。`
              )

              const message = {
                id: crypto.randomUUID(),
                role: 'user',
                content: [{ type: 'text', text: promptParts.join('\n\n') }],
                source: { kind: 'user' },
              }

              try {
                await agent.followup(message)
              } catch (err) {
                sendJson(502, { ok: false, rev: entry.rev, doc: entry.doc, diff, ...mergeInfo, message: `发送给模型失败：${err?.message || String(err)}` })
                return
              }

              // 消息已交付，二次写入失败时不能引导用户重复发送。
              let warn
              if (!diff.isEmpty) {
                entry.baseline = clone(entry.doc)
                bump(entry)
                try { await persist(ctx, sessionId, entry, {writeSvg:false}) }
                catch {
                  warn = '已发送，但同步标记未写入磁盘。请勿重复发送，重启后可能再次显示这次差异。'
                  entries.set(sessionId, entry)
                }
              }

              sendJson(200, {
                ok: true,
                rev: entry.rev,
                doc: entry.doc,
                ...mergeInfo,
                diffText: diff.text,
                warning: warn,
                message: agent.status === 'running'
                  ? '模型正在运行当前回合，你的修改已排队，本轮结束后模型会收到并处理。画板会自动刷新模型的修改。'
                  : '已发送给模型！模型正在阅读你的修改并处理，画板有更新会自动刷新。',
              })
              return
            }

            sendJson(400, { ok: false, message: `未知操作：${String(body.action)}` })
          })
        } catch (err) {
          sendJson(err.status || (err instanceof SyntaxError ? 400 : 500), { ok: false, conflict: err.status === 409, message: err?.message || String(err) })
        }
      },
    })
    wsCtx.effect(() => route, 'dsh-sketch: http route')
  })
}
