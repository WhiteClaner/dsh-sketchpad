window.__ModuleLoader__.load({
  id: 'dsh-sketchpad',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useMemo, useCallback } = React

    const PANEL_KEY = 'sketch-canvas'
    const LS_SESSION_KEY = 'dsh-sketch:lastSessionId'

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100
    const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n))
    const clone = typeof structuredClone === 'function' ? (v) => structuredClone(v) : (v) => JSON.parse(JSON.stringify(v))
    const uid = (p) => {
      const bytes = window.crypto.getRandomValues(new Uint8Array(10))
      return p + '_' + Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('')
    }
    const deg2rad = (d) => (d * Math.PI) / 180
    const stamp = () => {
      const d = new Date()
      const p = (n) => String(n).padStart(2, '0')
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
    }

    // ---------- 2D 矩阵工具（与 Host 的 transform 顺序严格一致） ----------
    // [a,b,c,d,e,f]: x' = a*x + c*y + e; y' = b*x + d*y + f
    function mul(m1, m2) {
      return [
        m1[0] * m2[0] + m1[2] * m2[1],
        m1[1] * m2[0] + m1[3] * m2[1],
        m1[0] * m2[2] + m1[2] * m2[3],
        m1[1] * m2[2] + m1[3] * m2[3],
        m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
        m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
      ]
    }
    function invert(m) {
      const det = m[0] * m[3] - m[1] * m[2] || 1e-9
      return [
        m[3] / det, -m[1] / det, -m[2] / det, m[0] / det,
        (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det,
      ]
    }
    function applyPt(m, x, y) {
      return { x: m[0] * x + m[2] * y + m[4], y: m[1] * x + m[3] * y + m[5] }
    }
    function applyVec(m, dx, dy) {
      return { x: m[0] * dx + m[2] * dy, y: m[1] * dx + m[3] * dy }
    }
    const T = (x, y) => [1, 0, 0, 1, x, y]
    const S = (sx, sy) => [sx, 0, 0, sy, 0, 0]
    function R(deg) {
      const r = deg2rad(deg)
      return [Math.cos(r), Math.sin(r), -Math.sin(r), Math.cos(r), 0, 0]
    }

    const _shapeBoundsCache = new WeakMap()
    const _shapeTransformCache = new WeakMap()
    const _layerBoundsCache = new WeakMap()
    const _layerTransformCache = new WeakMap()

    function shapeBaseBounds(s) {
      const hit = _shapeBoundsCache.get(s)
      if (hit) return hit
      const out = computeShapeBaseBounds(s)
      _shapeBoundsCache.set(s, out)
      return out
    }

    function computeShapeBaseBounds(s) {
      switch (s.type) {
        case 'rect': return { x: s.x || 0, y: s.y || 0, w: s.width || 1, h: s.height || 1 }
        case 'circle': return { x: (s.cx || 0) - (s.r || 1), y: (s.cy || 0) - (s.r || 1), w: 2 * (s.r || 1), h: 2 * (s.r || 1) }
        case 'ellipse': return { x: (s.cx || 0) - (s.rx || 1), y: (s.cy || 0) - (s.ry || 1), w: 2 * (s.rx || 1), h: 2 * (s.ry || 1) }
        case 'line': {
          const x1 = s.x1 || 0, y1 = s.y1 || 0, x2 = s.x2 || 0, y2 = s.y2 || 0
          return { x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.max(1, Math.abs(x2 - x1)), h: Math.max(1, Math.abs(y2 - y1)) }
        }
        case 'polyline':
        case 'polygon': {
          const pts = Array.isArray(s.points) ? s.points : []
          if (!pts.length) return { x: 0, y: 0, w: 40, h: 40 }
          const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1])
          const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys)
          return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
        }
        case 'path': {
          const pts = pathCoords(s.d)
          if (!pts.length) return { x: 0, y: 0, w: 40, h: 40 }
          return boundsOfCorners(pts)
        }
        case 'text': {
          let units = 0
          for (const ch of String(s.text || '')) units += (ch.codePointAt(0) || 0) > 255 ? 1 : 0.58
          const fs = s.fontSize || 18
          return { x: s.x || 0, y: (s.y || 0) - fs, w: Math.max(fs, units * fs), h: fs * 1.25 }
        }
        default: return { x: 0, y: 0, w: 20, h: 20 }
      }
    }

    function pathCoords(d) {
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
        const vals = rawVals.map((v) => clamp(v, -1e6, 1e6))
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

    function boundsOfCorners(pts) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
      for (const p of pts) {
        minX = Math.min(minX,p.x)
        minY = Math.min(minY,p.y)
        maxX = Math.max(maxX,p.x)
        maxY = Math.max(maxY,p.y)
      }
      return { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
    }

    function shapeMatrix(s) {
      const b = shapeBaseBounds(s)
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2
      return mul(T(s.dx || 0, s.dy || 0), mul(T(cx, cy), mul(R(s.rotate || 0), mul(S(s.scaleX ?? 1, s.scaleY ?? 1), T(-cx, -cy)))))
    }

    function layerLocalBounds(layer) {
      const hit = _layerBoundsCache.get(layer)
      if (hit) return hit
      const out = computeLayerLocalBounds(layer)
      _layerBoundsCache.set(layer, out)
      return out
    }

    function computeLayerLocalBounds(layer) {
      if (!layer.shapes || !layer.shapes.length) return { x: 0, y: 0, w: 80, h: 80 }
      let out = null
      for (const s of layer.shapes) {
        const b = shapeBaseBounds(s)
        const m = shapeMatrix(s)
        const pts = [applyPt(m, b.x, b.y), applyPt(m, b.x + b.w, b.y), applyPt(m, b.x + b.w, b.y + b.h), applyPt(m, b.x, b.y + b.h)]
        const sb = boundsOfCorners(pts)
        if (!out) out = { ...sb }
        else {
          const minX = Math.min(out.x, sb.x), minY = Math.min(out.y, sb.y)
          const maxX = Math.max(out.x + out.w, sb.x + sb.w), maxY = Math.max(out.y + out.h, sb.y + sb.h)
          out = { x: minX, y: minY, w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) }
        }
      }
      return out || { x: 0, y: 0, w: 80, h: 80 }
    }

    function layerMatrix(layer) {
      const b = layerLocalBounds(layer)
      const cx = typeof layer.pivotX === 'number' ? layer.pivotX : b.x + b.w / 2
      const cy = typeof layer.pivotY === 'number' ? layer.pivotY : b.y + b.h / 2
      return mul(T(layer.x || 0, layer.y || 0), mul(T(cx, cy), mul(R(layer.rotation || 0), mul(S(layer.scaleX ?? 1, layer.scaleY ?? 1), T(-cx, -cy)))))
    }

    function transformStr(x, y, cx, cy, rot, sx, sy) {
      const parts = []
      if (x || y) parts.push(`translate(${round2(x)} ${round2(y)})`)
      parts.push(`translate(${round2(cx)} ${round2(cy)})`)
      if (rot) parts.push(`rotate(${round2(rot)})`)
      if (sx !== 1 || sy !== 1) parts.push(`scale(${round2(sx)} ${round2(sy)})`)
      parts.push(`translate(${round2(-cx)} ${round2(-cy)})`)
      return parts.join(' ')
    }

    function shapeTransformStr(s) {
      const hit = _shapeTransformCache.get(s)
      if (hit) return hit
      const b = shapeBaseBounds(s)
      const out = transformStr(s.dx || 0, s.dy || 0, b.x + b.w / 2, b.y + b.h / 2, s.rotate || 0, s.scaleX ?? 1, s.scaleY ?? 1)
      _shapeTransformCache.set(s, out)
      return out
    }

    function layerTransformStr(layer) {
      const hit = _layerTransformCache.get(layer)
      if (hit) return hit
      const b = layerLocalBounds(layer)
      const cx = typeof layer.pivotX === 'number' ? layer.pivotX : b.x + b.w / 2
      const cy = typeof layer.pivotY === 'number' ? layer.pivotY : b.y + b.h / 2
      const out = transformStr(layer.x || 0, layer.y || 0, cx, cy, layer.rotation || 0, layer.scaleX ?? 1, layer.scaleY ?? 1)
      _layerTransformCache.set(layer, out)
      return out
    }

    // 把基于画布 world 坐标创建的图形转换为目标图层的局部坐标（防止图层已有变换时落点偏移）
    function worldShapeToLayerLocal(shape, layer) {
      if (!layer || (!layer.x && !layer.y && (layer.scaleX ?? 1) === 1 && (layer.scaleY ?? 1) === 1 && !layer.rotation)) return shape
      const inv = invert(layerMatrix(layer))
      const mapPt = (x, y) => applyPt(inv, x, y)
      const s = clone(shape)
      s.dx = 0; s.dy = 0; s.rotate = 0; s.scaleX = 1; s.scaleY = 1
      switch (s.type) {
        case 'rect': {
          const b = shapeBaseBounds(s)
          const corners = [mapPt(b.x, b.y), mapPt(b.x + b.w, b.y), mapPt(b.x + b.w, b.y + b.h), mapPt(b.x, b.y + b.h)]
          const axisAligned = Math.abs(corners[0].y - corners[1].y) < 0.01 && Math.abs(corners[1].x - corners[2].x) < 0.01
          if (axisAligned) {
            const xs = corners.map((p) => p.x), ys = corners.map((p) => p.y)
            const minX = Math.min(...xs), minY = Math.min(...ys)
            s.x = round2(minX); s.y = round2(minY)
            s.width = round2(Math.max(1, Math.max(...xs) - minX)); s.height = round2(Math.max(1, Math.max(...ys) - minY))
          } else {
            s.type = 'polygon'; s.points = corners.map((p) => [round2(p.x), round2(p.y)]); s.rx = undefined
          }
          return s
        }
        case 'circle': {
          const c = mapPt(s.cx, s.cy), k = Math.hypot(inv[0], inv[1])
          s.cx = round2(c.x); s.cy = round2(c.y); s.r = round2(Math.max(2, s.r * k)); return s
        }
        case 'ellipse': {
          const c = mapPt(s.cx, s.cy), kx = Math.hypot(inv[0], inv[1]), ky = Math.hypot(inv[2], inv[3])
          s.cx = round2(c.x); s.cy = round2(c.y); s.rx = round2(Math.max(2, s.rx * kx)); s.ry = round2(Math.max(2, s.ry * ky)); return s
        }
        case 'line': {
          const a = mapPt(s.x1, s.y1), b = mapPt(s.x2, s.y2)
          s.x1 = round2(a.x); s.y1 = round2(a.y); s.x2 = round2(b.x); s.y2 = round2(b.y); return s
        }
        case 'polygon': case 'polyline':
          s.points = s.points.map((p) => { const q = mapPt(p[0], p[1]); return [round2(q.x), round2(q.y)] }); return s
        case 'text': {
          const p = mapPt(s.x, s.y)
          const kx = Math.hypot(inv[0], inv[1])
          s.x = round2(p.x); s.y = round2(p.y)
          if (Math.abs(kx - 1) > 0.001) s.fontSize = round2(Math.max(8, (s.fontSize || 18) * kx))
          if (Math.abs(inv[1]) > 1e-6) s.rotate = round2((Math.atan2(inv[1], inv[0]) * 180) / Math.PI)
          return s
        }
        case 'path': {
          const b = shapeBaseBounds(s)
          const bcx = b.x + b.w / 2, bcy = b.y + b.h / 2
          const t = mapPt(bcx, bcy)
          s.dx = round2(t.x - bcx); s.dy = round2(t.y - bcy)
          // 仅轴对齐缩放时同步抵消图层缩放；有旋转时保持保守，避免错误拉伸
          if (Math.abs(inv[1]) < 1e-5 && Math.abs(inv[2]) < 1e-5) {
            s.scaleX = round2(clamp(inv[0], 0.05, 30))
            s.scaleY = round2(clamp(inv[3], 0.05, 30))
          }
          return s
        }
      }
      return s
    }

    // ---------- 通信 ----------

    const apiUrl = (() => {
      try {
        return new URL('api/dsh-sketch', document.baseURI || location.href).pathname
      } catch {
        return '/api/dsh-sketch'
      }
    })()

    function pngSize({width, height}) {
      const scale = Math.min(2, 8192 / width, 8192 / height, Math.sqrt(16000000 / (width * height)))
      return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) }
    }

    async function api(action, payload = {}, keepalive = false) {
      const body = JSON.stringify({ action, ...payload })
      const res = await fetch(apiUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body, keepalive: Boolean(keepalive && new Blob([body]).size < 60000),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok && !data.message) data.message = `HTTP ${res.status}`
      return { ...data, status: res.status }
    }

    // 跨组件共享“当前最近使用的会话”（仅用户主动点击右上角「画板」或手动选择时更新）
    const shared = {
      sessionId: null,
      explicitTargetId: null,
      listeners: new Set(),
      setSessionId(id) {
        if (id) {
          this.sessionId = id
          try { localStorage.setItem(LS_SESSION_KEY, id) } catch { /* ignore */ }
          for (const fn of [...this.listeners]) fn(id)
        }
      },
      requestSession(id) {
        if (!id) return
        this.explicitTargetId = id
        this.setSessionId(id)
      },
      subscribe(fn) {
        this.listeners.add(fn)
        return () => this.listeners.delete(fn)
      },
    }

    // ---------- 小部件 ----------

    function isHex(v) {
      return typeof v === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(v)
    }

    function safeColor(v, allowNone) {
      if (typeof v !== 'string') return null
      const s = v.trim()
      if (allowNone && s.toLowerCase() === 'none') return 'none'
      if (/^#[0-9a-fA-F]{3,4}$/.test(s)) return '#' + s.slice(1).split('').map((c) => c + c).join('')
      if (/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) return s.toLowerCase()
      if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(\s*,\s*(0|1|0?\.\d+))?\s*\)$/i.test(s)) return s
      return null
    }

    function NumField({ label, value, onChange, step = 1, min, onFocusStart }) {
      const [text, setText] = useState(String(round2(value)))
      const focused = useRef(false)
      useEffect(() => {
        if (!focused.current) setText(String(round2(value)))
      }, [value])
      return h('label', { className: 'sk-numfield' },
        h('span', { className: 'sk-field-label' }, label),
        h('input', {
          type: 'number', step, value: text, className: 'sk-input',
          onFocus: () => { focused.current = true; onFocusStart && onFocusStart() },
          onChange: (e) => {
            setText(e.target.value)
            const n = parseFloat(e.target.value)
            if (Number.isFinite(n) && (min === undefined || n >= min)) onChange(n)
          },
          onBlur: () => { focused.current = false; setText(String(round2(value))) },
        }),
      )
    }

    function ColorField({ label, value, onChange, allowNone, onFocusStart }) {
      const isNone = value === 'none'
      const [draft, setDraft] = useState(value || '')
      const lastColorRef = useRef('#dbeafe')
      useEffect(() => {
        if (!isNone && safeColor(value, allowNone)) lastColorRef.current = value
        setDraft(value || '')
      }, [value, isNone, allowNone])
      const swatchHex = safeColor(value, false)
      const swatchVal = swatchHex && swatchHex.startsWith('#') ? swatchHex.slice(0, 7) : '#2f3640'
      return h('div', { className: 'sk-colorfield' },
        h('span', { className: 'sk-field-label' }, label),
        h('div', { className: 'sk-color-row' },
          h('input', {
            type: 'color', value: swatchVal,
            className: 'sk-color-swatch', disabled: isNone,
            onFocus: () => onFocusStart && onFocusStart(),
            onChange: (e) => { lastColorRef.current = e.target.value; onChange(e.target.value) },
          }),
          h('input', {
            type: 'text', value: draft, className: 'sk-input sk-color-text',
            onFocus: () => onFocusStart && onFocusStart(),
            onChange: (e) => {
              const txt = e.target.value
              setDraft(txt)
              const valid = safeColor(txt, allowNone)
              if (valid) {
                if (valid !== 'none') lastColorRef.current = valid
                onChange(valid)
              }
            },
            onBlur: () => {
              const valid = safeColor(draft, allowNone)
              if (!valid) setDraft(value || '')
              else if (valid !== value) { onFocusStart && onFocusStart(); onChange(valid) }
            },
          }),
          allowNone ? h('button', {
            type: 'button', className: `sk-mini-btn ${isNone ? 'active' : ''}`,
            onClick: () => { onFocusStart && onFocusStart(); onChange(isNone ? lastColorRef.current : 'none') },
            title: isNone ? '恢复填充' : '设为无填充（空心）',
          }, '无') : null,
        ),
      )
    }

    const TYPE_SHORT = {
      rect: '矩形', circle: '圆', ellipse: '椭圆', line: '直线',
      polyline: '折线', polygon: '多边形', path: '路径', text: '文字',
    }

    function shapeLabel(s) {
      if (s.type === 'text') return `文字 "${String(s.text || '').slice(0, 10)}"`
      return TYPE_SHORT[s.type] || s.type
    }

    // 生成给豆包/多模态模型看的草图图注说明（帮助理解每个色块对应的真实物体）
    function buildDoubaoGuide(doc) {
      const lines = []
      lines.push('【草图内容说明：图中各色块与轮廓分别代表什么】')
      for (const layer of doc.layers) {
        if (!layer.visible) continue
        const b = layerLocalBounds(layer)
        const m = layerMatrix(layer)
        const c = applyPt(m, b.x + b.w / 2, b.y + b.h / 2)
        const horizLabel = c.x < doc.width * 0.33 ? '偏左' : c.x > doc.width * 0.67 ? '偏右' : '居中'
        const vertLabel = c.y < doc.height * 0.33 ? '偏上' : c.y > doc.height * 0.67 ? '偏下' : '居中'
        const colorCount = new Map()
        for (const s of layer.shapes) {
          if (s.fill && s.fill !== 'none') colorCount.set(s.fill, (colorCount.get(s.fill) || 0) + 1)
        }
        const mainColors = [...colorCount.entries()].sort((a, b2) => b2[1] - a[1]).slice(0, 2).map(([c2]) => c2)
        const colorText = mainColors.length ? mainColors.join('、') : '无填充描边'
        const texts = layer.shapes.filter((s) => s.type === 'text').map((s) => `标注文字"${s.text}"`)
        lines.push(`- 物体/部件「${layer.name}」：位置在画面${vertLabel}（上下）、水平${horizLabel}（坐标约 x=${round2(c.x)}, y=${round2(c.y)}），主色 ${colorText}，共 ${layer.shapes.length} 个几何部件${texts.length ? '，含' + texts.join('、') : ''}。`)
      }
      lines.push('')
      lines.push('【给豆包 / Seedream 的任务指令】')
      lines.push('请结合我上传的这张草图图片和上面的物体说明，理解画面的构图、物体数量、相对位置、大小比例与叠放关系。请调用 Seedream 进行图生图（参考图/草图细化）：以这张草图为布局与构图依据，保持各物体的位置、大小比例、数量和视角基本不变，把简单的几何色块和轮廓替换为真实材质、自然光影和精致细节，不要遗漏或擅自新增主要物体。')
      return lines.join('\n')
    }

    async function copyTextToClipboard(text) {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(text)
          return true
        }
      } catch { /* fallback */ }
      try {
        const ta = document.createElement('textarea')
        ta.value = text
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.focus()
        ta.select()
        const ok = document.execCommand && document.execCommand('copy')
        ta.remove()
        return Boolean(ok)
      } catch {
        return false
      }
    }

    // 自由画笔笔迹抽稀：去除过近抖动点、限制最大点数，避免单条笔迹 JSON 过大
    function simplifyStrokePoints(pts, minDist, maxPoints) {
      if (!Array.isArray(pts) || !pts.length) return [[0, 0], [0.6, 0.6]]
      const filtered = [pts[0]]
      const minD2 = minDist * minDist
      for (let i = 1; i < pts.length; i++) {
        const last = filtered[filtered.length - 1]
        const dx = pts[i][0] - last[0], dy = pts[i][1] - last[1]
        if (dx * dx + dy * dy >= minD2) filtered.push(pts[i])
      }
      // 保证终点保留
      const end = pts[pts.length - 1]
      const lastFiltered = filtered[filtered.length - 1]
      if (Math.hypot(end[0] - lastFiltered[0], end[1] - lastFiltered[1]) > 0.3) filtered.push(end)

      let out = filtered
      if (out.length > maxPoints) {
        const sampled = []
        const step = (out.length - 1) / (maxPoints - 1)
        for (let i = 0; i < maxPoints; i++) sampled.push(out[Math.round(i * step)])
        out = sampled
      }
      if (out.length === 1) {
        out = [out[0], [round2(out[0][0] + 0.6), round2(out[0][1] + 0.6)]]
      }
      return out.map((p) => [round2(p[0]), round2(p[1])])
    }

    // ---------- 单个 SVG 图形渲染 ----------

    function renderShapeSvg(s) {
      const common = {
        fill: s.fill ?? 'none',
        stroke: s.stroke ?? 'none',
        strokeWidth: s.strokeWidth ?? 2,
      }
      if (s.opacity !== undefined && s.opacity !== 1) common.opacity = s.opacity
      if (s.dash) common.strokeDasharray = s.dash

      switch (s.type) {
        case 'rect':
          return h('rect', { x: s.x, y: s.y, width: s.width, height: s.height, rx: s.rx || undefined, ...common })
        case 'circle':
          return h('circle', { cx: s.cx, cy: s.cy, r: s.r, ...common })
        case 'ellipse':
          return h('ellipse', { cx: s.cx, cy: s.cy, rx: s.rx, ry: s.ry, ...common })
        case 'line': {
          const nodes = [h('line', { key: 'l', x1: s.x1, y1: s.y1, x2: s.x2, y2: s.y2, strokeLinecap: 'round', ...common })]
          if (s.arrow) {
            const angle = Math.atan2((s.y2 || 0) - (s.y1 || 0), (s.x2 || 0) - (s.x1 || 0))
            const size = 8 + (s.strokeWidth || 2) * 2
            const p1 = `${s.x2},${s.y2}`
            const p2 = `${round2(s.x2 - size * Math.cos(angle - 0.42))},${round2(s.y2 - size * Math.sin(angle - 0.42))}`
            const p3 = `${round2(s.x2 - size * Math.cos(angle + 0.42))},${round2(s.y2 - size * Math.sin(angle + 0.42))}`
            nodes.push(h('polygon', { key: 'a', points: `${p1} ${p2} ${p3}`, fill: s.stroke, stroke: 'none' }))
          }
          return h(React.Fragment, null, ...nodes)
        }
        case 'polyline':
          return h('polyline', { points: (s.points || []).map((p) => `${p[0]},${p[1]}`).join(' '), strokeLinecap: 'round', strokeLinejoin: 'round', ...common })
        case 'polygon':
          return h('polygon', { points: (s.points || []).map((p) => `${p[0]},${p[1]}`).join(' '), strokeLinejoin: 'round', ...common })
        case 'path':
          return h('path', { d: s.d, strokeLinecap: 'round', strokeLinejoin: 'round', ...common })
        case 'text':
          return h('text', { x: s.x, y: s.y, fontSize: s.fontSize || 18, fontFamily: 'sans-serif', fill: s.fill || '#222', stroke: s.stroke === 'none' ? 'none' : s.stroke, strokeWidth: s.stroke === 'none' ? 0 : Math.min(s.strokeWidth || 1, 1.5) }, s.text || '')
        default:
          return null
      }
    }

    // 图形与图层渲染组件（React.memo）：配合结构共享更新，拖动单个图层/图形时其它未变图层与零件整层跳过渲染
    const ShapeSvgNode = React.memo(function ShapeSvgNode({ s, layerId, cursor, actions }) {
      return h('g', {
        transform: shapeTransformStr(s),
        'data-shape-id': s.id,
        'data-layer-id': layerId,
        style: { cursor },
        onContextMenu: (e) => actions.shapeCtx(e, layerId, s.id),
        onPointerDown: (e) => actions.shapeDown(e, layerId, s.id),
        onDoubleClick: (e) => actions.shapeDbl(e, layerId, s.id),
      }, renderShapeSvg(s))
    })

    const LayerSvgGroup = React.memo(function LayerSvgGroup({ layer, isLayerSelected, selectScope, toolMode, actions }) {
      const b = layerLocalBounds(layer)
      return h('g', {
        transform: layerTransformStr(layer),
        opacity: layer.opacity,
        'data-layer-group': layer.id,
        onContextMenu: (e) => actions.layerCtx(e, layer.id),
      },
        isLayerSelected && selectScope === 'layer' && toolMode === 'select'
          ? h('rect', {
              x: b.x - 4, y: b.y - 4, width: b.w + 8, height: b.h + 8,
              fill: 'transparent', stroke: 'none',
              style: { cursor: 'move' },
              onPointerDown: (e) => actions.layerDown(e, layer.id),
              onContextMenu: (e) => actions.layerCtx(e, layer.id),
            })
          : null,
        layer.shapes.map((s) => h(ShapeSvgNode, {
          key: s.id,
          s,
          layerId: layer.id,
          cursor: toolMode === 'select' ? 'move' : 'crosshair',
          actions,
        })),
      )
    })

    // ---------- 主面板：多图层矢量编辑器 ----------

    function SketchPanel(props) {
      const ctxLayout = ctxRef.layout
      const byId = typeof props?.useSessions === 'function' ? props.useSessions((s) => s.byId) : null
      const findMainViewId = () => {
        if (!byId) return ''
        for (const [id, item] of Object.entries(byId)) {
          if ((item?.retainedBy?.mainView || 0) > 0) return id
        }
        return ''
      }
      const userPickedRef = useRef(false)
      const lastMainViewRef = useRef(findMainViewId())
      const [sessionId, setSessionId] = useState(() => {
        const mv = findMainViewId()
        if (mv) return mv
        if (shared.sessionId) return shared.sessionId
        try { return localStorage.getItem(LS_SESSION_KEY) || '' } catch { return '' }
      })
      const [sessions, setSessions] = useState([])
      const [doc, setDoc] = useState(null)
      const [diff, setDiff] = useState({ isEmpty: true, text: '', counts: { changedSections: 0 } })
      const [agentStatus, setAgentStatus] = useState('idle')
      const [agentOnline, setAgentOnline] = useState(true)
      const [paths, setPaths] = useState(null)

      const [selected, setSelected] = useState({ layerId: null, shapeId: null })
      const [expanded, setExpanded] = useState({})
      const [addPanelOpen, setAddPanelOpen] = useState(() => {
        try { return localStorage.getItem('dsh-sketch:addPanelOpen') !== '0' } catch { return true }
      })
      const [leftW, setLeftW] = useState(() => {
        try { return clamp(Number(localStorage.getItem('dsh-sketch:leftW')) || 264, 210, 560) } catch { return 264 }
      })
      const [rightW, setRightW] = useState(() => {
        try { return clamp(Number(localStorage.getItem('dsh-sketch:rightW')) || 296, 250, 520) } catch { return 296 }
      })
      const [editingLayerName, setEditingLayerName] = useState(null)
      const [layerNameDraft, setLayerNameDraft] = useState('')
      const skipBlurRef = useRef(false)
      const [toolMode, setToolMode] = useState('select')
      const [selectScope, setSelectScope] = useState('layer') // 'layer' | 'shape'
      const [targetLayerId, setTargetLayerId] = useState('__selected__')

      const [zoom, setZoom] = useState(1)
      const [pan, setPan] = useState({ x: 60, y: 40 })
      const [note, setNote] = useState('')
      const [toast, setToast] = useState(null)
      const [sendFeedback, setSendFeedback] = useState(null)
      const [guideModal, setGuideModal] = useState(null)
      const [exportingDoubao, setExportingDoubao] = useState(false)
      const [exportMenuOpen, setExportMenuOpen] = useState(false)
      const exportMenuRef = useRef(null)
      const [ctxMenu, setCtxMenu] = useState(null) // { x, y, kind: 'shape'|'layer'|'canvas', layerId, shapeId, world }
      const ctxMenuRef = useRef(null)
      const [clipMeta, setClipMeta] = useState(null) // { kind: 'shape'|'layer', label: string } 仅用于菜单禁用态与提示
      const clipDataRef = useRef(null) // 存放深拷贝的图形/图层模板与来源图层信息
      const pasteCountRef = useRef(0)
      const clipboardActionsRef = useRef({ copy: () => {}, paste: () => {}, cut: () => {}, dup: () => {} })
      const [brushColor, setBrushColor] = useState(() => {
        try { return localStorage.getItem('dsh-sketch:brushColor') || '#ef4444' } catch { return '#ef4444' }
      })
      const [brushWidth, setBrushWidth] = useState(() => {
        try { return clamp(Number(localStorage.getItem('dsh-sketch:brushWidth')) || 3.5, 1, 24) } catch { return 3.5 }
      })
      const [blocked, setBlocked] = useState('')
      const blockedRef = useRef('')
      const canRetryRef = useRef(false)
      const sendingRef = useRef(false)
      const disposedRef = useRef(false)
      const switchRef = useRef(0)
      const [sending, setSending] = useState(false)
      const [drawPreview, setDrawPreview] = useState(null)
      const [historyTick, setHistoryTick] = useState(0)

      const docRef = useRef(doc)
      const sessionRef = useRef(sessionId)
      const revRef = useRef(0)
      const dirtyRef = useRef(false)
      const savingRef = useRef(false)
      const dragRef = useRef(null)
      const saveTimerRef = useRef(null)
      const svgRef = useRef(null)
      const stageRef = useRef(null)
      const fittedForRef = useRef('')
      const historyRef = useRef([])
      const redoRef = useRef([])
      const toastTimerRef = useRef(null)
      const saveAgainRef = useRef(false)
      const retryCountRef = useRef(0)
      const lastSaveWarnAtRef = useRef(0)
      const flushSaveRef = useRef(() => {})
      const savingPromiseRef = useRef(null)
      const rootRef = useRef(null)
      const resizeRef = useRef(null)
      const leftWRef = useRef(leftW)
      const rightWRef = useRef(rightW)
      const layerElsRef = useRef({})
      docRef.current = doc
      sessionRef.current = sessionId
      leftWRef.current = leftW
      rightWRef.current = rightW

      const showToast = useCallback((msg, kind = 'info') => {
        setToast({ msg, kind })
        if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
        toastTimerRef.current = setTimeout(() => setToast(null), 4200)
      }, [])

      const pushHistory = useCallback(() => {
        if (!docRef.current) return
        // 幂等：聚焦输入框但未改动任何值时不要入栈，也不清空重做栈
        if (historyRef.current.length) {
          const top = historyRef.current[historyRef.current.length - 1]
          if (JSON.stringify(top) === JSON.stringify(docRef.current)) return
        }
        historyRef.current = [...historyRef.current.slice(-49), clone(docRef.current)]
        redoRef.current = []
        setHistoryTick((n) => n + 1)
      }, [])

      const scheduleSave = useCallback(() => {
        dirtyRef.current = true
        if (blockedRef.current) return
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => { void flushSaveRef.current() }, 400)
      }, [])

      // 自动保存、离开、手动保存与发送共用同一条队列。只确认发出的快照。
      const flushSave = useCallback(async (options = {}) => {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
        if (savingPromiseRef.current) {
          saveAgainRef.current = true
          return savingPromiseRef.current
        }
        const sid = sessionRef.current
        const snap = docRef.current
        if (blockedRef.current) return false
        if (!sid || !snap || (!options.send && !dirtyRef.current)) return true
        const sentRev = revRef.current
        const pause = (message) => {
          blockedRef.current = message
          setBlocked(message)
          dirtyRef.current = true
        }
        const promise = (async () => {
          savingRef.current = true
          try {
            const res = await api(options.send ? 'send' : 'save',
              { sessionId: sid, doc: snap, baseRev: sentRev, note: options.note }, options.keepalive)
            if (sessionRef.current !== sid) return false
            if (options.send) {
              setSendFeedback({kind:res.ok ? 'success' : 'error', text:[res.message,res.warning].filter(Boolean).join('\n')})
              if (res.ok) setNote(current => current === options.note ? '' : current)
            }
            if (res.conflict || res.status === 422 || res.status === 413) {
              canRetryRef.current = !res.conflict
              pause(res.message || '请下载本地备份，检查画布大小和内容。')
              return false
            }
            if (!Number.isSafeInteger(res.rev) || res.rev < sentRev || res.persisted === false) {
              throw new Error(res.message || res.warning || '未收到有效的保存确认')
            }
            const edited = docRef.current !== snap
            if (edited && res.doc && (res.merged || res.normalized) && JSON.stringify(res.doc) !== JSON.stringify(snap)) {
              canRetryRef.current = false
              pause('保存期间本地和服务器都发生了变化。请下载本地备份，再载入最新画布。')
              return false
            }
            revRef.current = res.rev
            retryCountRef.current = 0
            dirtyRef.current = edited
            if (res.doc && !edited) {
              if (res.merged) {
                historyRef.current = []
                redoRef.current = []
                setHistoryTick(n => n + 1)
              }
              docRef.current = res.doc
              setDoc(res.doc)
            }
            if (res.diff) setDiff(res.diff)
            else if (options.send && res.ok) setDiff({isEmpty:true,text:'',counts:{changedSections:0}})
            if (res.warning) showToast(res.warning,'error')
            return res.ok === true
          } catch (err) {
            if (sessionRef.current !== sid) return false
            dirtyRef.current = true
            retryCountRef.current++
            const message = err?.message || '网络异常'
            if (options.send) setSendFeedback({kind:'error',text:'发送状态未确认，请先核对会话。只自动重试保存。' + message})
            if (Date.now() - lastSaveWarnAtRef.current > 10000) {
              lastSaveWarnAtRef.current = Date.now()
              showToast('草稿保存未确认，将重试。' + message, 'error')
            }
            return false
          } finally {
            savingRef.current = false
            savingPromiseRef.current = null
            const again = saveAgainRef.current
            saveAgainRef.current = false
            if ((dirtyRef.current || again) && sessionRef.current === sid && !blockedRef.current && !disposedRef.current) {
              const n = retryCountRef.current
              const delay = n ? Math.min(6000,600 * 2 ** (n-1)) : 100
              clearTimeout(saveTimerRef.current)
              saveTimerRef.current = setTimeout(() => { void flushSaveRef.current() }, delay)
            }
          }
        })()
        savingPromiseRef.current = promise
        return promise
      }, [showToast])
      flushSaveRef.current = flushSave

      const ensureSaved = useCallback(async () => {
        const sid = sessionRef.current
        while (savingPromiseRef.current || dirtyRef.current) {
          if (blockedRef.current || !docRef.current || !sid) return false
          const ok = await (savingPromiseRef.current || flushSave())
          if (!ok || sid !== sessionRef.current) return false
        }
        return true
      }, [flushSave])

      const updateDoc = useCallback((fn, record = false) => {
        if (!docRef.current) return
        if (record) pushHistory()
        const next = fn(clone(docRef.current))
        docRef.current = next
        setDoc(next)
        scheduleSave()
      }, [pushHistory, scheduleSave])

      // 拖拽高频更新：结构共享浅拷贝（只创建被改图层/图形的浅拷贝，其余上千个对象引用不动），
      // 配合 React.memo 使拖动时无需全量 JSON 深拷贝也无需重渲染其它图层。
      const updateLayerFields = useCallback((layerId, fields) => {
        const cur = docRef.current
        if (!cur) return
        const next = { ...cur, layers: cur.layers.map((l) => (l.id === layerId ? { ...l, ...fields } : l)) }
        docRef.current = next
        setDoc(next)
        scheduleSave()
      }, [scheduleSave])

      const updateShapeFields = useCallback((layerId, shapeId, fields) => {
        const cur = docRef.current
        if (!cur) return
        const next = {
          ...cur,
          layers: cur.layers.map((l) => (l.id !== layerId ? l : { ...l, shapes: l.shapes.map((s) => (s.id === shapeId ? { ...s, ...fields } : s)) })),
        }
        docRef.current = next
        setDoc(next)
        scheduleSave()
      }, [scheduleSave])

      const undo = useCallback(() => {
        if (!historyRef.current.length || !docRef.current) return
        const prev = historyRef.current[historyRef.current.length - 1]
        historyRef.current = historyRef.current.slice(0, -1)
        redoRef.current.push(clone(docRef.current))
        docRef.current = prev
        setDoc(prev)
        setHistoryTick((n) => n + 1)
        scheduleSave()
      }, [scheduleSave])

      const redo = useCallback(() => {
        if (!redoRef.current.length || !docRef.current) return
        const nxt = redoRef.current[redoRef.current.length - 1]
        redoRef.current = redoRef.current.slice(0, -1)
        historyRef.current.push(clone(docRef.current))
        docRef.current = nxt
        setDoc(nxt)
        setHistoryTick((n) => n + 1)
        scheduleSave()
      }, [scheduleSave])

      const flushBeforeLeave = useCallback(async () => {
        const sid = sessionRef.current
        if (savingPromiseRef.current) await savingPromiseRef.current
        if (sid === sessionRef.current && dirtyRef.current) await flushSave({keepalive:true})
      }, [flushSave])

      const byIdRef = useRef(byId)
      byIdRef.current = byId
      const refreshSessions = useCallback(async () => {
        try {
          const res = await api('list_sessions')
          if (res.ok && Array.isArray(res.sessions)) {
            setSessions(res.sessions)
            const onlineIds = new Set(res.sessions.map((s) => s.id))
            // 从宿主会话快照找当前主视图正在看的会话
            let activeId = null
            if (byIdRef.current) {
              for (const [id, item] of Object.entries(byIdRef.current)) {
                if ((item?.retainedBy?.mainView || 0) > 0 && onlineIds.has(id)) { activeId = id; break }
              }
            }
            if (!sessionRef.current || (!userPickedRef.current && activeId && sessionRef.current !== activeId) || !onlineIds.has(sessionRef.current)) {
              const pick = activeId || (res.sessions.find((s) => s.origin !== 'subagent') || res.sessions[0])?.id
              if (pick && pick !== sessionRef.current) {
                shared.setSessionId(pick)
              }
            }
          }
        } catch (err) {
          console.warn('[dsh-sketch] list_sessions failed', err)
        }
      }, [])

      // 仅在组件卸载时执行一次清理；卸载前 flush 最后一笔未保存的草稿
      useEffect(() => {
        disposedRef.current = false
        refreshSessions()
        const beforeUnload = event => {
          if (dirtyRef.current || savingRef.current) {
            event.preventDefault()
            event.returnValue = ''
          }
        }
        window.addEventListener('beforeunload', beforeUnload)
        const onPageHide = () => flushBeforeLeave()
        const onVisibility = () => { if (typeof document !== 'undefined' && document.visibilityState === 'hidden') flushBeforeLeave() }
        window.addEventListener('pagehide', onPageHide)
        if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
        const unsub = shared.subscribe(async (id) => {
          const seq = ++switchRef.current
          if (id && id !== sessionRef.current) {
            if (dirtyRef.current || savingPromiseRef.current) {
              if (!await ensureSaved() || dirtyRef.current || savingRef.current) {
                if (seq === switchRef.current) showToast('草稿未保存，已暂停切换会话。请先备份或重试。','error')
                return
              }
            }
            if (disposedRef.current || seq !== switchRef.current) return
            clearTimeout(saveTimerRef.current)
            dragRef.current = null
            docRef.current = null
            setDrawPreview(null)
            setNote('')
            setPaths(null)
            setSendFeedback(null)
            setEditingLayerName(null)
            setCtxMenu(null)
            setGuideModal(null)
            historyRef.current = []
            redoRef.current = []
            dirtyRef.current = false
            revRef.current = 0
            setHistoryTick((n) => n + 1)
            fittedForRef.current = ''
            setSelected({ layerId: null, shapeId: null })
            setDiff({ isEmpty: true, text: '', counts: { changedSections: 0 } })
            setDoc(null)
            sessionRef.current = id
            setSessionId(id)
          }
        })
        return () => {
          disposedRef.current = true
          ++switchRef.current
          window.removeEventListener('beforeunload', beforeUnload)
          unsub()
          // 卸载时延后一拍保存，避免同步 JSON.stringify 阻塞返回对话/切页面的首帧
          const timer = setTimeout(() => { flushBeforeLeave() }, 0)
          window.removeEventListener('pagehide', onPageHide)
          if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
          if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
          void timer
        }
      }, [refreshSessions, flushBeforeLeave, ensureSaved, showToast])

      // 主视图会话变化（用户切换了正在查看的主会话）时自动跟随到新会话画板；
      // 仅在主视图 id 字符串变化时触发，避免其它会话状态刷新导致反复跳走。
      const mainViewId = findMainViewId()
      useEffect(() => {
        if (!mainViewId) return
        if (lastMainViewRef.current !== mainViewId) {
          lastMainViewRef.current = mainViewId
          userPickedRef.current = false
          if (mainViewId !== sessionRef.current) {
            shared.setSessionId(mainViewId)
          }
        }
      }, [mainViewId])

      // 初次/切换会话加载 + 定时同步（模型画完自动出现）
      useEffect(() => {
        if (!sessionId) return
        let cancelled = false
        let firstLoad = true
        let pulling = false

        const pull = async () => {
          if (pulling || cancelled) return
          pulling = true
          const known = revRef.current
          try {
            // 轮询只请求增量：rev 未变时 Host 只回状态字节，不回传整个画布 JSON
            const res = await api('get', firstLoad ? { sessionId } : { sessionId, knownRev: revRef.current })
            if (cancelled || sessionRef.current !== sessionId || known !== revRef.current) return
            if (!res.ok) throw new Error(res.message || '加载失败')
            setAgentStatus((prev) => (prev === (res.agentStatus || 'idle') ? prev : (res.agentStatus || 'idle')))
            setAgentOnline(res.agentOnline !== false)
            if (res.unchanged) { firstLoad = false; return }
            if (res.paths) setPaths(res.paths)
            const revChanged = res.rev !== revRef.current
            if ((firstLoad || revChanged) && !dirtyRef.current && !savingRef.current && !dragRef.current) {
              revRef.current = res.rev
              const nextDoc = res.doc
              const previousDoc = docRef.current
              docRef.current = nextDoc
              setDoc(nextDoc)
              setDiff(res.diff || { isEmpty: true, text: '', counts: { changedSections: 0 } })
              dirtyRef.current = false
              // 仅当模型真正刷新过画布时清空撤销栈；自己保存后的 rev 变化不能清掉用户的撤销能力
              if (!firstLoad && (historyRef.current.length || redoRef.current.length) && JSON.stringify(previousDoc) !== JSON.stringify(nextDoc)) {
                historyRef.current = []
                redoRef.current = []
                setHistoryTick((n) => n + 1)
              }
              // 首次自适应画布到可视区域
              const fitKey = `${sessionId}:${res.lastModifiedBy === 'model' ? 'm' : 'u'}`
              if (firstLoad && fittedForRef.current !== sessionId) {
                fittedForRef.current = sessionId
                const el = stageRef.current
                if (el) {
                  const r = el.getBoundingClientRect()
                  const z = clamp(Math.min((r.width - 70) / nextDoc.width, (r.height - 70) / nextDoc.height), 0.15, 2)
                  setZoom(round2(z))
                  setPan({ x: Math.round((r.width - nextDoc.width * z) / 2), y: Math.round((r.height - nextDoc.height * z) / 2) })
                }
                void fitKey
              }
            }
            firstLoad = false
          } catch (err) {
            if (firstLoad && !cancelled) showToast(err?.message || '加载画布失败', 'error')
          } finally { pulling = false }
        }

        pull()
        const timer = setInterval(() => {
          // 始终拉取以更新模型状态/在线状态；只有本地干净且不在拖拽时才用远端覆盖画布
          pull()
        }, 1600)
        return () => { cancelled = true; clearInterval(timer) }
      }, [sessionId, showToast])

      // 快捷键：Esc 取消选中 / 回到选择模式，Ctrl+Z 撤销，Delete 删除选中（非输入状态）
      useEffect(() => {
        const onKey = (e) => {
          // 仅当焦点在画板内（或页面 body）时响应，避免在其它面板误触发画板快捷键
          const active = typeof document !== 'undefined' ? document.activeElement : null
          if (rootRef.current && active && active !== document.body && !rootRef.current.contains(active)) return
          const tag = (e.target && e.target.tagName) || ''
          if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
          if (e.target && e.target.isContentEditable) return
          if (e.key === 'Escape') {
            if (ctxMenu) setCtxMenu(null)
            else if (guideModal) setGuideModal(null)
            else if (exportMenuOpen) setExportMenuOpen(false)
            else if (editingLayerName) setEditingLayerName(null)
            else if (toolMode !== 'select') setToolMode('select')
            else if (selected.shapeId) { setSelectScope('layer'); setSelected({ layerId: selected.layerId, shapeId: null }) }
            else setSelected({ layerId: null, shapeId: null })
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
            e.preventDefault()
            clipboardActionsRef.current.copy()
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
            e.preventDefault()
            clipboardActionsRef.current.paste()
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'x') {
            e.preventDefault()
            clipboardActionsRef.current.cut()
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
            e.preventDefault()
            clipboardActionsRef.current.dup()
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
            e.preventDefault()
            if (e.shiftKey) redo()
            else undo()
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
            e.preventDefault()
            redo()
          } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
            e.preventDefault()
            void ensureSaved().then((ok) => { if (ok) showToast('草稿已保存', 'success') })
          } else if (e.key === 'Delete' || e.key === 'Backspace') {
            if (selected.shapeId) {
              e.preventDefault()
              deleteSelectedShape()
            } else if (selected.layerId) {
              e.preventDefault()
              deleteLayer(selected.layerId)
              showToast('已删除选中图层（Ctrl+Z 可撤销）', 'info')
            }
          } else if ((e.key === ']' || e.key === '[') && selected.layerId && selected.shapeId && toolMode === 'select') {
            e.preventDefault()
            moveShapeOrder(selected.layerId, selected.shapeId, e.key === ']' ? 'up' : 'down')
          }
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      })

      const fitCanvas = useCallback(() => {
        if (!docRef.current || !stageRef.current) return
        const r = stageRef.current.getBoundingClientRect()
        const d = docRef.current
        const z = clamp(Math.min((r.width - 70) / d.width, (r.height - 70) / d.height), 0.1, 4)
        setZoom(round2(z))
        setPan({ x: Math.round((r.width - d.width * z) / 2), y: Math.round((r.height - d.height * z) / 2) })
      }, [])

      // 坐标转换：clientX/Y -> 画布 world 坐标
      const clientToWorld = (cx, cy) => {
        const svg = svgRef.current
        if (!svg) return { x: 0, y: 0 }
        const r = svg.getBoundingClientRect()
        return { x: (cx - r.left - pan.x) / zoom, y: (cy - r.top - pan.y) / zoom }
      }

      const findLayer = (id) => docRef.current?.layers.find((l) => l.id === id)

      // ---------- 选中对象的矩阵与包围盒（供手柄渲染） ----------
      const getSelectionGeometry = () => {
        if (!doc || !selected.layerId) return null
        const layer = findLayer(selected.layerId)
        if (!layer) return null
        const lm = layerMatrix(layer)
        if (selected.shapeId) {
          const s = layer.shapes.find((sh) => sh.id === selected.shapeId)
          if (!s) return null
          const sb = shapeBaseBounds(s)
          const sm = shapeMatrix(s)
          const total = mul(lm, sm)
          const cx = sb.x + sb.w / 2, cy = sb.y + sb.h / 2
          const quad = [applyPt(total, sb.x, sb.y), applyPt(total, sb.x + sb.w, sb.y), applyPt(total, sb.x + sb.w, sb.y + sb.h), applyPt(total, sb.x, sb.y + sb.h)]
          return { kind: 'shape', layer, shape: s, bounds: sb, localCenter: { x: cx, y: cy }, total, invLocal: invert(mul(lm, sm)), invWorldOfLayer: invert(lm), centerWorld: applyPt(total, cx, cy), quad }
        }
        const b = layerLocalBounds(layer)
        const cx = typeof layer.pivotX === 'number' ? layer.pivotX : b.x + b.w / 2
        const cy = typeof layer.pivotY === 'number' ? layer.pivotY : b.y + b.h / 2
        const quad = [applyPt(lm, b.x, b.y), applyPt(lm, b.x + b.w, b.y), applyPt(lm, b.x + b.w, b.y + b.h), applyPt(lm, b.x, b.y + b.h)]
        return { kind: 'layer', layer, bounds: b, localCenter: { x: cx, y: cy }, total: lm, invLocal: invert(lm), centerWorld: applyPt(lm, cx, cy), quad }
      }

      // ---------- 指针拖拽统一处理 ----------
      const beginDrag = (e, dragState) => {
        e.stopPropagation()
        e.preventDefault()
        if (e.pointerId !== undefined && svgRef.current) {
          try { svgRef.current.setPointerCapture(e.pointerId) } catch { /* ignore */ }
        }
        dragRef.current = dragState
      }

      const onHandlePointerDown = (e, kind, extra = {}) => {
        if (e.button !== 0 || toolMode !== 'select' || !selected.layerId) return
        const g = getSelectionGeometry()
        if (!g) return
        const world = clientToWorld(e.clientX, e.clientY)
        beginDrag(e, {
          kind,
          layerId: selected.layerId,
          shapeId: selected.shapeId,
          startWorld: world,
          startLocal: applyPt(g.invLocal, world.x, world.y),
          invLocal: g.invLocal,
          origScaleX: g.kind === 'layer' ? (g.layer.scaleX ?? 1) : (g.shape.scaleX ?? 1),
          origScaleY: g.kind === 'layer' ? (g.layer.scaleY ?? 1) : (g.shape.scaleY ?? 1),
          origCenterWorld: g.centerWorld,
          origRot: g.kind === 'layer' ? (g.layer.rotation || 0) : (g.shape.rotate || 0),
          localCenter: g.localCenter,
          handleIndex: extra.handleIndex,
        })
      }

      const onShapePointerDown = (e, layerId, shapeId) => {
        if (toolMode !== 'select') return
        e.stopPropagation()
        if (e.button === 1 || e.button === 2) {
          beginDrag(e, { kind: 'pan', startClient: { x: e.clientX, y: e.clientY }, origPan: { ...pan } })
          return
        }
        const layer = findLayer(layerId)
        const shape = layer?.shapes.find((s) => s.id === shapeId)
        if (!shape || !layer) return

        const world = clientToWorld(e.clientX, e.clientY)

        // 双击：直接选中单个图形（不触发本次拖动，方便改属性）
        if (e.detail >= 2) {
          setSelectScope('shape')
          setSelected({ layerId, shapeId })
          return
        }

        if (selectScope === 'shape') {
          setSelected({ layerId, shapeId })
          beginDrag(e, {
            kind: 'move-shape',
            layerId, shapeId,
            startWorld: world,
            origShape: clone(shape),
            invLayerMat: invert(layerMatrix(layer)),
          })
        } else {
          setSelected({ layerId, shapeId: null })
          beginDrag(e, {
            kind: 'pending-layer', // 超过 3px 阈值才真正移动整层，避免双击选图形时误拖整层
            layerId, shapeId: null,
            startClient: { x: e.clientX, y: e.clientY },
            startWorld: world,
            origLayer: clone(layer),
          })
        }
      }

      const onLayerGroupPointerDown = (e, layerId) => {
        if (e.button !== 0 || toolMode !== 'select') return
        e.stopPropagation()
        if (selectScope === 'shape') return
        setSelected({ layerId, shapeId: null })
        const layer = findLayer(layerId)
        const world = clientToWorld(e.clientX, e.clientY)
        beginDrag(e, { kind: 'move-layer', layerId, shapeId: null, startWorld: world, origLayer: clone(layer) })
      }

      const onSvgPointerDown = (e) => {
        const world = clientToWorld(e.clientX, e.clientY)
        if (e.button === 1 || e.button === 2 || toolMode === 'pan') {
          beginDrag(e, { kind: 'pan', startClient: { x: e.clientX, y: e.clientY }, origPan: { ...pan } })
          return
        }
        if (toolMode !== 'select') {
          if (toolMode === 'text') {
            pushHistory()
            const s = makeDefaultShape('text', world.x, world.y)
            addShapeToTarget(s)
            setToolMode('select')
            setSelectScope('shape')
            setSelected({ layerId: lastAddedLayerId(), shapeId: s.id })
            return
          }
          if (toolMode === 'brush') {
            const pt = [round2(world.x), round2(world.y)]
            beginDrag(e, { kind: 'brush', points: [pt] })
            setDrawPreview({ type: 'brush', points: [pt], stroke: brushColor, strokeWidth: brushWidth })
            return
          }
          beginDrag(e, { kind: 'draw', shapeType: toolMode, startWorld: world, curWorld: world })
          setDrawPreview({ type: toolMode, startWorld: world, curWorld: world })
          return
        }
        // 选择模式下点击画布空白：取消选择并允许平移视图
        setSelected({ layerId: null, shapeId: null })
        beginDrag(e, { kind: 'pan', startClient: { x: e.clientX, y: e.clientY }, origPan: { ...pan } })
      }

      const onPointerMove = (e) => {
        const drag = dragRef.current
        if (!drag) return
        if (drag.kind === 'pan') {
          const dx = e.clientX - drag.startClient.x
          const dy = e.clientY - drag.startClient.y
          if (Math.abs(dx) > 4 || Math.abs(dy) > 4) setCtxMenu(null)
          setPan({ x: drag.origPan.x + dx, y: drag.origPan.y + dy })
          return
        }
        const world = clientToWorld(e.clientX, e.clientY)

        if (drag.kind === 'brush') {
          const last = drag.points[drag.points.length - 1]
          const minGap = 1.6 / zoom
          if (Math.hypot(world.x - last[0], world.y - last[1]) >= minGap && drag.points.length < 3000) {
            drag.points.push([round2(world.x), round2(world.y)])
            setDrawPreview({ type: 'brush', points: drag.points, stroke: brushColor, strokeWidth: brushWidth })
          }
          return
        }

        if (drag.kind === 'draw') {
          drag.curWorld = world
          setDrawPreview({ type: drag.shapeType, startWorld: drag.startWorld, curWorld: world })
          return
        }

        if (drag.kind === 'pending-layer') {
          // 超过 3px 阈值才升级为拖动；保留按下时的 startWorld，不丢起步位移
          if (Math.hypot(e.clientX - drag.startClient.x, e.clientY - drag.startClient.y) < 3) return
          drag.kind = 'move-layer'
        }

        if (!drag.historyPushed) {
          pushHistory()
          drag.historyPushed = true
        }

        if (drag.kind === 'move-layer') {
          const dx = world.x - drag.startWorld.x
          const dy = world.y - drag.startWorld.y
          updateLayerFields(drag.layerId, { x: round2(drag.origLayer.x + dx), y: round2(drag.origLayer.y + dy) })
          return
        }

        if (drag.kind === 'move-shape') {
          const worldDelta = { x: world.x - drag.startWorld.x, y: world.y - drag.startWorld.y }
          const localDelta = drag.invLayerMat ? applyVec(drag.invLayerMat, worldDelta.x, worldDelta.y) : worldDelta
          if (drag.origShape) updateShapeFields(drag.layerId, drag.shapeId, { dx: round2((drag.origShape.dx || 0) + localDelta.x), dy: round2((drag.origShape.dy || 0) + localDelta.y) })
          return
        }

        if (drag.kind === 'rotate-layer' || drag.kind === 'rotate-shape') {
          const c = drag.origCenterWorld
          const a0 = Math.atan2(drag.startWorld.y - c.y, drag.startWorld.x - c.x)
          const a1 = Math.atan2(world.y - c.y, world.x - c.x)
          let deg = round2(drag.origRot + ((a1 - a0) * 180) / Math.PI)
          if (e.shiftKey) deg = Math.round(deg / 15) * 15
          if (drag.kind === 'rotate-layer') {
            updateLayerFields(drag.layerId, { rotation: deg })
          } else {
            updateShapeFields(drag.layerId, drag.shapeId, { rotate: deg })
          }
          return
        }

        if (drag.kind === 'scale-layer' || drag.kind === 'scale-shape') {
          const c = drag.localCenter
          const dx0 = drag.startLocal.x - c.x
          const dy0 = drag.startLocal.y - c.y
          const curL = applyPt(drag.invLocal, world.x, world.y)
          const ratioX = Math.abs(dx0) > 1 ? (curL.x - c.x) / dx0 : 1
          const ratioY = Math.abs(dy0) > 1 ? (curL.y - c.y) / dy0 : 1
          const sx0 = drag.origScaleX, sy0 = drag.origScaleY
          const sx = clamp(sx0 * ratioX, 0.05, 30)
          const sy = clamp(sy0 * ratioY, 0.05, 30)
          if (drag.kind === 'scale-layer') {
            updateLayerFields(drag.layerId, { scaleX: round2(sx), scaleY: round2(sy) })
          } else {
            updateShapeFields(drag.layerId, drag.shapeId, { scaleX: round2(sx), scaleY: round2(sy) })
          }
        }
      }

      const onPointerUp = (e) => {
        const drag = dragRef.current
        if (!drag) return
        dragRef.current = null
        if (drag.kind === 'brush') {
          // 把松手时的最终位置也收进笔迹，保持画笔模式方便连续画下一笔（Esc 退出）
          const world = clientToWorld(e.clientX, e.clientY)
          drag.points.push([world.x, world.y])
          setDrawPreview(null)
          addBrushStroke(drag.points)
          scheduleSave()
        } else if (drag.kind === 'draw') {
          const world = clientToWorld(e.clientX, e.clientY)
          const s = buildDrawnShape(drag.shapeType, drag.startWorld, world)
          setDrawPreview(null)
          if (s) {
            pushHistory()
            const added = addShapeToTarget(s)
            setToolMode('select')
            setSelectScope('shape')
            setSelected({ layerId: added.layerId, shapeId: added.shapeId })
          }
        } else if (drag.kind !== 'pan') {
          // 拖动结束后立即触发一次保存（缩短防抖等待）
          scheduleSave()
        }
        if (e.pointerId !== undefined && svgRef.current) {
          try { svgRef.current.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
        }
      }

      // 指针取消/捕获丢失/窗口失焦：清理拖拽态，防止鼠标未按下仍持续移动图形
      const cancelDrag = () => {
        if (!dragRef.current && !drawPreview) return
        dragRef.current = null
        setDrawPreview(null)
      }
      useEffect(() => {
        const onBlur = () => cancelDrag()
        window.addEventListener('blur', onBlur)
        return () => window.removeEventListener('blur', onBlur)
      })

      const onWheel = (e) => {
        e.preventDefault()
        if (dragRef.current) return // 拖动期间不缩放，避免 startWorld 与新坐标系混算导致跳位
        const factor = e.deltaY < 0 ? 1.1 : 0.9
        if (!svgRef.current) return
        const r = svgRef.current.getBoundingClientRect()
        zoomBy(factor, e.clientX - r.left, e.clientY - r.top)
      }

      // 以指定视口坐标为锚点缩放，保证内容不因缩放突然跑出视野
      const zoomBy = (factor, mx, my) => {
        const nextZoom = clamp(round2(zoom * factor), 0.1, 8)
        const k = nextZoom / zoom
        setPan({ x: round2(mx - (mx - pan.x) * k), y: round2(my - (my - pan.y) * k) })
        setZoom(nextZoom)
      }

      // 注意：onWheel 用 passive 监听时 preventDefault 会警告，绑定非 passive 原生监听
      useEffect(() => {
        const el = stageRef.current
        if (!el) return
        const handler = (ev) => onWheel(ev)
        el.addEventListener('wheel', handler, { passive: false })
        return () => el.removeEventListener('wheel', handler)
      })

      // ---------- 创建图形与图层操作 ----------

      const makeDefaultShape = (type, cx, cy) => {
        const id = uid('s')
        switch (type) {
          case 'rect': return { id, type: 'rect', x: round2(cx - 60), y: round2(cy - 40), width: 120, height: 80, rx: 6, fill: '#bfdbfe', stroke: '#2563eb', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'circle': return { id, type: 'circle', cx: round2(cx), cy: round2(cy), r: 40, fill: '#fecaca', stroke: '#dc2626', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'ellipse': return { id, type: 'ellipse', cx: round2(cx), cy: round2(cy), rx: 60, ry: 36, fill: '#bbf7d0', stroke: '#16a34a', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'line': return { id, type: 'line', x1: round2(cx - 50), y1: round2(cy), x2: round2(cx + 50), y2: round2(cy), fill: 'none', stroke: '#334155', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'arrow': return { id, type: 'line', x1: round2(cx - 50), y1: round2(cy), x2: round2(cx + 50), y2: round2(cy), arrow: true, fill: 'none', stroke: '#334155', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'triangle': return { id, type: 'polygon', points: [[round2(cx), round2(cy - 45)], [round2(cx + 50), round2(cy + 35)], [round2(cx - 50), round2(cy + 35)]], fill: '#fef08a', stroke: '#ca8a04', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'star': return { id, type: 'polygon', points: starPoints(cx, cy, 46, 20), fill: '#fde047', stroke: '#ca8a04', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'path': return { id, type: 'path', d: `M ${round2(cx - 50)} ${round2(cy + 10)} Q ${round2(cx - 20)} ${round2(cy - 40)} ${round2(cx + 10)} ${round2(cy + 5)} T ${round2(cx + 60)} ${round2(cy - 5)}`, fill: 'none', stroke: '#7c3aed', strokeWidth: 3, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
          case 'text': default: return { id, type: 'text', x: round2(cx - 30), y: round2(cy), text: '新文字', fontSize: 22, fill: '#222222', stroke: 'none', strokeWidth: 0, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
        }
      }

      const buildDrawnShape = (type, p0, p1) => {
        const x = Math.min(p0.x, p1.x), y = Math.min(p0.y, p1.y)
        const w = Math.abs(p1.x - p0.x), h = Math.abs(p1.y - p0.y)
        if (w < 5 && h < 5) return makeDefaultShape(type === 'line' ? 'line' : type, (p0.x + p1.x) / 2, (p0.y + p1.y) / 2)
        if (type === 'line') return { ...makeDefaultShape('line', 0, 0), x1: round2(p0.x), y1: round2(p0.y), x2: round2(p1.x), y2: round2(p1.y) }
        if (type === 'ellipse' || type === 'circle') {
          return { id: uid('s'), type: 'ellipse', cx: round2(x + w / 2), cy: round2(y + h / 2), rx: round2(Math.max(4, w / 2)), ry: round2(Math.max(4, h / 2)), fill: '#bbf7d0', stroke: '#16a34a', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
        }
        return { id: uid('s'), type: 'rect', x: round2(x), y: round2(y), width: round2(Math.max(4, w)), height: round2(Math.max(4, h)), rx: 4, fill: '#bfdbfe', stroke: '#2563eb', strokeWidth: 2, opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0 }
      }

      const starPoints = (cx, cy, r1, r2) => {
        const pts = []
        for (let i = 0; i < 10; i++) {
          const r = i % 2 === 0 ? r1 : r2
          const a = (Math.PI / 5) * i - Math.PI / 2
          pts.push([round2(cx + r * Math.cos(a)), round2(cy + r * Math.sin(a))])
        }
        return pts
      }

      const lastAddedLayerIdRef = useRef(null)
      const lastAddedLayerId = () => lastAddedLayerIdRef.current || targetLayerId

      // 返回 { layerId, shapeId }，内部同步更新 docRef（避免连续 setState 读旧值）
      const addShapeToTarget = (shape, historyAlreadyPushed = false) => {
        const cur = docRef.current
        if (!cur) return { layerId: '', shapeId: '' }
        let layerId = null
        if (targetLayerId === '__selected__') layerId = selected.layerId || null
        else if (targetLayerId && targetLayerId !== '__new__') layerId = targetLayerId
        let next = clone(cur)
        if (!layerId || !next.layers.some((l) => l.id === layerId)) {
          const baseName = `新增图层 ${next.layers.length + 1}`
          let name = baseName, n = 2
          while (next.layers.some((l) => l.name === name)) name = `${baseName} (${n++})`
          const nl = { id: uid('layer'), name, x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, visible: true, shapes: [], pivotX: 0, pivotY: 0 }
          next.layers.push(nl)
          layerId = nl.id
        }
        next.layers = next.layers.map((l) => {
          if (l.id !== layerId) return l
          const localShape = worldShapeToLayerLocal(shape, l)
          const merged = { ...l, shapes: [...l.shapes, localShape] }
          // 图层无旋转缩放时更新支点到最新内容中心（identity 下屏幕零跳动）；有旋转缩放时保持支点不动避免其它零件漂移
          if (!merged.rotation && (merged.scaleX ?? 1) === 1 && (merged.scaleY ?? 1) === 1) {
            const b = layerLocalBounds(merged)
            merged.pivotX = round2(b.x + b.w / 2)
            merged.pivotY = round2(b.y + b.h / 2)
          }
          return merged
        })
        docRef.current = next
        setDoc(next)
        setExpanded((prev) => ({ ...prev, [layerId]: true }))
        lastAddedLayerIdRef.current = layerId
        scheduleSave()
        void historyAlreadyPushed
        return { layerId, shapeId: shape.id }
      }

      // 画笔笔迹落图：优先遵循「放入图层」设置；未指定具体图层时归入同一个「手绘笔迹」图层，避免一笔建一个新图层
      const addBrushStroke = (rawPoints) => {
        const cur = docRef.current
        if (!cur || !Array.isArray(rawPoints) || !rawPoints.length) return
        const cleanPts = simplifyStrokePoints(rawPoints, 2.2, 200)
        const shape = {
          id: uid('s'), type: 'polyline', points: cleanPts,
          fill: 'none', stroke: brushColor, strokeWidth: brushWidth,
          opacity: 1, dx: 0, dy: 0, scaleX: 1, scaleY: 1, rotate: 0,
        }
        let targetId = null
        if (targetLayerId && targetLayerId !== '__selected__' && targetLayerId !== '__new__') {
          if (cur.layers.some((l) => l.id === targetLayerId)) targetId = targetLayerId
        } else if (targetLayerId === '__selected__' && selected.layerId && cur.layers.some((l) => l.id === selected.layerId)) {
          targetId = selected.layerId
        }

        const next = clone(cur)
        if (!targetId) {
          const existing = next.layers.find((l) => l.name === '手绘笔迹')
          if (existing) {
            targetId = existing.id
          } else {
            const first = cleanPts[0]
            const nl = { id: uid('layer'), name: '手绘笔迹', x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, visible: true, shapes: [], pivotX: first[0], pivotY: first[1] }
            next.layers.push(nl)
            targetId = nl.id
          }
        }

        next.layers = next.layers.map((l) => {
          if (l.id !== targetId) return l
          const localShape = worldShapeToLayerLocal(shape, l)
          const merged = { ...l, shapes: [...l.shapes, localShape] }
          if (!merged.rotation && (merged.scaleX ?? 1) === 1 && (merged.scaleY ?? 1) === 1) {
            const b = layerLocalBounds(merged)
            merged.pivotX = round2(b.x + b.w / 2)
            merged.pivotY = round2(b.y + b.h / 2)
          }
          return merged
        })
        pushHistory()
        docRef.current = next
        setDoc(next)
        setExpanded((prev) => ({ ...prev, [targetId]: true }))
        lastAddedLayerIdRef.current = targetId
        scheduleSave()
      }

      const addQuickShape = (kind) => {
        if (!docRef.current) return
        pushHistory()
        // 画布可视中心对应的 world 坐标
        const stage = stageRef.current
        let cx = docRef.current.width / 2, cy = docRef.current.height / 2
        if (stage && svgRef.current) {
          const r = svgRef.current.getBoundingClientRect()
          const sr = stage.getBoundingClientRect()
          cx = (sr.left - r.left + sr.width / 2 - pan.x) / zoom
          cy = (sr.top - r.top + sr.height / 2 - pan.y) / zoom
        }
        const s = makeDefaultShape(kind, cx, cy)
        const res = addShapeToTarget(s)
        setSelectScope('shape')
        setSelected({ layerId: res.layerId, shapeId: res.shapeId })
      }

      const createEmptyLayer = () => {
        if (!docRef.current) return
        pushHistory()
        const id = uid('layer')
        updateDoc((d) => {
          let name = `新图层 ${d.layers.length + 1}`
          let n = 2
          while (d.layers.some((l) => l.name === name)) name = `新图层 ${d.layers.length}-${n++}`
          d.layers.push({ id, name, x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, visible: true, shapes: [], pivotX: d.width / 2, pivotY: d.height / 2 })
          return d
        }, false)
        setSelected({ layerId: id, shapeId: null })
        setExpanded((prev) => ({ ...prev, [id]: true }))
      }

      const moveLayerOrder = (layerId, dir) => {
        updateDoc((d) => {
          const idx = d.layers.findIndex((l) => l.id === layerId)
          const to = idx + dir
          if (idx < 0 || to < 0 || to >= d.layers.length) return d
          const arr = [...d.layers]
          const [item] = arr.splice(idx, 1)
          arr.splice(to, 0, item)
          d.layers = arr
          return d
        }, true)
      }

      // 调整图层内部单个图形的堆叠顺序（shapes 数组越靠后越在画布上层）
      // action: 'up' 上移一层 | 'down' 下移一层 | 'top' 置于顶层 | 'bottom' 置于底层
      const moveShapeOrder = (layerId, shapeId, action) => {
        updateDoc((d) => {
          const l = d.layers.find((x) => x.id === layerId)
          if (!l || !Array.isArray(l.shapes)) return d
          const idx = l.shapes.findIndex((s) => s.id === shapeId)
          if (idx < 0) return d
          const n = l.shapes.length
          let to = idx
          if (action === 'up') to = Math.min(n - 1, idx + 1)
          else if (action === 'down') to = Math.max(0, idx - 1)
          else if (action === 'top') to = n - 1
          else if (action === 'bottom') to = 0
          if (to === idx) return d
          const arr = [...l.shapes]
          const [item] = arr.splice(idx, 1)
          arr.splice(to, 0, item)
          l.shapes = arr
          return d
        }, true)
      }

      // ---------- 复制 / 剪切 / 粘贴 / 右键菜单 ----------

      // 求图形在当前图层变换下的世界视觉中心
      const shapeCenterWorld = (layer, shape) => {
        const b = shapeBaseBounds(shape)
        const m = mul(layerMatrix(layer), shapeMatrix(shape))
        return applyPt(m, b.x + b.w / 2, b.y + b.h / 2)
      }
      const layerCenterWorld = (layer) => {
        const b = layerLocalBounds(layer)
        return applyPt(layerMatrix(layer), b.x + b.w / 2, b.y + b.h / 2)
      }

      const copyObject = (kind, layerId, shapeId) => {
        const cur = docRef.current
        if (!cur) return
        const layer = cur.layers.find((l) => l.id === layerId)
        if (!layer) return
        if (kind === 'shape') {
          const s = layer.shapes.find((x) => x.id === shapeId)
          if (!s) return
          clipDataRef.current = { kind: 'shape', shape: clone(s), fromLayerId: layer.id }
          setClipMeta({ kind: 'shape', label: shapeLabel(s) })
          setSelectScope('shape')
          setSelected({ layerId: layer.id, shapeId: s.id })
          showToast(`已复制图形（${shapeLabel(s)}）`, 'success')
        } else {
          clipDataRef.current = { kind: 'layer', layer: clone(layer) }
          setClipMeta({ kind: 'layer', label: layer.name })
          setSelectScope('layer')
          setSelected({ layerId: layer.id, shapeId: null })
          showToast(`已复制图层「${layer.name}」`, 'success')
        }
      }

      const copySelection = () => {
        if (!selected.layerId) { showToast('请先点击选中要复制的图形或图层', 'info'); return }
        const kind = selected.shapeId ? 'shape' : 'layer'
        copyObject(kind, selected.layerId, selected.shapeId)
      }

      // 粘贴到目标图层（图形）或插入新图层（整层）。atWorld 为空时以递增偏移粘贴，避免完全重叠
      const pasteObject = (atWorld = null, preferLayerId = null) => {
        const data = clipDataRef.current
        const cur = docRef.current
        if (!data || !cur) return
        if (data.kind === 'shape') {
          const template = data.shape
          // 目标图层：优先指定图层 > 剪贴板来源图层（仍在） > 当前选中图层 > 第一个可见图层
          let targetId = preferLayerId
          if (!targetId || !cur.layers.some((l) => l.id === targetId)) targetId = data.fromLayerId
          if (!targetId || !cur.layers.some((l) => l.id === targetId)) targetId = selected.layerId
          let targetLayer = cur.layers.find((l) => l.id === targetId) || cur.layers[0]
          if (!targetLayer) {
            const nl = { id: uid('layer'), name: '粘贴图形', x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0, opacity: 1, visible: true, shapes: [], pivotX: 0, pivotY: 0 }
            pushHistory()
            const sCopy = { ...clone(template), id: uid('s') }
            updateDoc((d) => { nl.shapes.push(sCopy); nl.pivotX = 0; nl.pivotY = 0; d.layers.push(nl); return d })
            setExpanded((prev) => ({ ...prev, [nl.id]: true }))
            setSelectScope('shape')
            setSelected({ layerId: nl.id, shapeId: sCopy.id })
            showToast('已粘贴为新图层上的图形', 'success')
            return
          }

          const step = (pasteCountRef.current % 8) + 1
          pasteCountRef.current += 1
          const srcLayer = cur.layers.find((l) => l.id === data.fromLayerId) || { ...targetLayer, x: 0, y: 0, scaleX: 1, scaleY: 1, rotation: 0 }
          const origCenterW = shapeCenterWorld(srcLayer, template)
          const offsetW = atWorld ? { x: atWorld.x - origCenterW.x, y: atWorld.y - origCenterW.y } : { x: 26 * step, y: 26 * step }
          const invMat = invert(layerMatrix(targetLayer))
          const localDelta = applyVec(invMat, offsetW.x, offsetW.y)

          const newShape = clone(template)
          newShape.id = uid('s')
          newShape.dx = round2((newShape.dx || 0) + localDelta.x)
          newShape.dy = round2((newShape.dy || 0) + localDelta.y)
          pushHistory()
          updateDoc((d) => {
            const l = d.layers.find((x) => x.id === targetLayer.id)
            if (l) l.shapes.push(newShape)
            return d
          })
          setExpanded((prev) => ({ ...prev, [targetLayer.id]: true }))
          setSelectScope('shape')
          setSelected({ layerId: targetLayer.id, shapeId: newShape.id })
          showToast('已粘贴图形到图层「' + targetLayer.name + '」', 'success')
        } else if (data.kind === 'layer') {
          const template = data.layer
          const step = (pasteCountRef.current % 8) + 1
          pasteCountRef.current += 1
          const origCenterW = layerCenterWorld(template)
          const offsetW = atWorld ? { x: atWorld.x - origCenterW.x, y: atWorld.y - origCenterW.y } : { x: 40 * step, y: 40 * step }
          const nl = clone(template)
          nl.id = uid('layer')
          const baseName = String(template.name || '图层').replace(/ 副本( \d+)?$/, '')
          const usedNames = new Set(cur.layers.map((l) => l.name))
          let newName = `${baseName} 副本`, n = 2
          while (usedNames.has(newName)) newName = `${baseName} 副本 (${n++})`
          nl.name = newName
          nl.x = round2((nl.x || 0) + offsetW.x)
          nl.y = round2((nl.y || 0) + offsetW.y)
          nl.shapes = nl.shapes.map((s) => ({ ...s, id: uid('s') }))
          pushHistory()
          updateDoc((d) => {
            // 插在源图层紧邻上方（原图层之后），保持叠放直觉
            let insertAt = d.layers.length
            const srcIdx = d.layers.findIndex((l) => l.id === data.layer.id)
            if (srcIdx >= 0) insertAt = srcIdx + 1
            d.layers.splice(insertAt, 0, nl)
            return d
          })
          setExpanded((prev) => ({ ...prev, [nl.id]: true }))
          setSelectScope('layer')
          setSelected({ layerId: nl.id, shapeId: null })
          showToast(`已粘贴为新图层「${newName}」（位于原图层上方）`, 'success')
        }
      }

      const cutSelection = () => {
        if (!selected.layerId) return
        if (selected.shapeId) {
          copyObject('shape', selected.layerId, selected.shapeId)
          updateDoc((d) => {
            const l = d.layers.find((x) => x.id === selected.layerId)
            if (l) l.shapes = l.shapes.filter((s) => s.id !== selected.shapeId)
            return d
          }, true)
          setSelected({ layerId: selected.layerId, shapeId: null })
          showToast('已剪切图形', 'info')
        } else {
          copyObject('layer', selected.layerId, null)
          deleteLayer(selected.layerId)
          showToast('已剪切图层', 'info')
        }
      }

      clipboardActionsRef.current = {
        copy: copySelection,
        paste: () => pasteObject(null, null),
        cut: cutSelection,
        dup: () => {
          if (!selected.layerId) return
          const kind = selected.shapeId ? 'shape' : 'layer'
          // 直接复制当前选中项（不覆盖用户已有剪贴板）并粘贴偏移副本
          const savedClip = clipDataRef.current
          const savedMeta = clipMeta
          const cur = docRef.current
          const layer = cur?.layers.find((l) => l.id === selected.layerId)
          if (!layer) return
          if (kind === 'shape') {
            const s = layer.shapes.find((x) => x.id === selected.shapeId)
            if (!s) return
            clipDataRef.current = { kind: 'shape', shape: clone(s), fromLayerId: layer.id }
          } else {
            clipDataRef.current = { kind: 'layer', layer: clone(layer) }
          }
          pasteObject(null, kind === 'shape' ? layer.id : null)
          clipDataRef.current = savedClip
          setClipMeta(savedMeta)
        },
      }

      const openCtxMenu = (e, kind, layerId, shapeId) => {
        e.preventDefault()
        e.stopPropagation()
        if (!doc) return
        // 若右键点中的是未选中对象，自动选中它（与常规设计软件一致）
        if (kind === 'shape' && layerId && shapeId) {
          setSelectScope('shape')
          setSelected({ layerId, shapeId })
        } else if (kind === 'layer' && layerId) {
          setSelectScope('layer')
          setSelected({ layerId, shapeId: null })
        }
        const world = clientToWorld(e.clientX, e.clientY)
        const rootEl = rootRef.current
        const rr = rootEl ? rootEl.getBoundingClientRect() : { left: 0, top: 0, width: 1000, height: 700 }
        const MENU_W = 210
        let x = e.clientX - rr.left
        let y = e.clientY - rr.top
        if (x + MENU_W > rr.width - 8) x = Math.max(8, x - MENU_W)
        x = Math.max(8, x)
        setCtxMenu({ x, y, world, kind, layerId, shapeId, menuW: MENU_W, rootH: rr.height })
      }

      // 点击菜单外部或滚轮时关闭右键菜单
      useEffect(() => {
        if (!ctxMenu) return
        const onDown = (e) => { if (ctxMenuRef.current && !ctxMenuRef.current.contains(e.target)) setCtxMenu(null) }
        const onResize = () => setCtxMenu(null)
        document.addEventListener('pointerdown', onDown, true)
        window.addEventListener('blur', onResize)
        return () => {
          document.removeEventListener('pointerdown', onDown, true)
          window.removeEventListener('blur', onResize)
        }
      }, [ctxMenu])

      const deleteLayer = (layerId) => {
        updateDoc((d) => {
          d.layers = d.layers.filter((l) => l.id !== layerId)
          return d
        }, true)
        if (selected.layerId === layerId) setSelected({ layerId: null, shapeId: null })
      }

      const deleteSelectedShape = () => {
        if (!selected.layerId || !selected.shapeId) return
        const lid = selected.layerId
        updateDoc((d) => {
          const l = d.layers.find((x) => x.id === lid)
          if (l) l.shapes = l.shapes.filter((s) => s.id !== selected.shapeId)
          return d
        }, true)
        setSelected({ layerId: lid, shapeId: null })
      }

      const resetLayerTransform = (layerId) => {
        updateDoc((d) => {
          const l = d.layers.find((x) => x.id === layerId)
          if (l) {
            l.x = 0; l.y = 0; l.scaleX = 1; l.scaleY = 1; l.rotation = 0; l.opacity = 1
            const b = layerLocalBounds(l)
            l.pivotX = round2(b.x + b.w / 2); l.pivotY = round2(b.y + b.h / 2)
          }
          return d
        }, true)
      }

      const resetShapeTransform = (layerId, shapeId) => {
        updateDoc((d) => {
          const l = d.layers.find((x) => x.id === layerId)
          const s = l && l.shapes.find((x) => x.id === shapeId)
          if (s) { s.dx = 0; s.dy = 0; s.scaleX = 1; s.scaleY = 1; s.rotate = 0 }
          return d
        }, true)
      }

      const updateShapeGeom = (layerId, shapeId, field, value) => {
        updateDoc((d) => {
          const l = d.layers.find((x) => x.id === layerId)
          const s = l && l.shapes.find((y) => y.id === shapeId)
          if (s) s[field] = value
          return d
        })
      }

      // 画布选中某图层时，左侧列表自动平滑滚动到该图层卡片
      useEffect(() => {
        const id = selected.layerId
        if (!id) return
        const el = layerElsRef.current[id]
        if (el && typeof el.scrollIntoView === 'function') {
          try { el.scrollIntoView({ block: 'nearest', behavior: 'smooth' }) } catch { /* ignore */ }
        }
      }, [selected.layerId])

      const expandAllLayers = (open) => {
        if (!docRef.current) return
        const next = {}
        for (const l of docRef.current.layers) next[l.id] = open
        setExpanded(next)
      }

      // 左右面板宽度拖拽（自动记忆，双击把手恢复默认宽度）
      const beginPanelResize = (e, side) => {
        e.preventDefault()
        e.stopPropagation()
        try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
        resizeRef.current = {
          side,
          startX: e.clientX,
          origW: side === 'left' ? leftWRef.current : rightWRef.current,
        }
      }
      const movePanelResize = (e) => {
        const r = resizeRef.current
        if (!r) return
        const maxW = Math.min(560, Math.max(320, (window.innerWidth || 1440) * 0.42))
        if (r.side === 'left') {
          const w = Math.round(clamp(r.origW + (e.clientX - r.startX), 210, maxW))
          leftWRef.current = w
          setLeftW(w)
        } else {
          const w = Math.round(clamp(r.origW - (e.clientX - r.startX), 250, Math.min(520, maxW)))
          rightWRef.current = w
          setRightW(w)
        }
      }
      const endPanelResize = (e) => {
        if (!resizeRef.current) return
        resizeRef.current = null
        try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
        try {
          localStorage.setItem('dsh-sketch:leftW', String(leftWRef.current))
          localStorage.setItem('dsh-sketch:rightW', String(rightWRef.current))
        } catch { /* ignore */ }
      }
      const resetPanelWidth = (side) => {
        if (side === 'left') {
          setLeftW(264)
          try { localStorage.setItem('dsh-sketch:leftW', '264') } catch { /* ignore */ }
        } else {
          setRightW(296)
          try { localStorage.setItem('dsh-sketch:rightW', '296') } catch { /* ignore */ }
        }
      }

      // ---------- 导出与发送给模型 ----------

      const exportSvg = async () => {
        if (!docRef.current || !sessionId) return
        try {
          const saved = await ensureSaved()
          if (sessionRef.current !== sessionId || !docRef.current) return
          if (!saved) {
            setSendFeedback({ kind: 'error', text: '草稿尚未保存成功，已按当前画布导出；请留意顶部保存提示并稍后重试。' })
          }
          const res = await api('export_svg', { sessionId, doc: docRef.current })
          if (res.ok && res.svg) {
            const blob = new Blob([res.svg], { type: 'image/svg+xml;charset=utf-8' })
            const url = URL.createObjectURL(blob)
            const a = document.createElement('a')
            a.href = url
            a.download = `sketch-${sessionId.slice(0, 8)}-${stamp()}.svg`
            document.body.appendChild(a)
            a.click()
            a.remove()
            setTimeout(() => URL.revokeObjectURL(url), 5000)
            setSendFeedback({ kind: saved && res.path ? 'success' : 'info', text: `SVG 已下载${res.path ? `，并已保存到 ${res.path}` : ''}${saved ? '' : '（草稿保存待重试）'}` })
            showToast('SVG 已导出下载', 'success')
          } else {
            setSendFeedback({ kind: 'error', text: res.message || '导出失败' })
            showToast(res.message || '导出失败', 'error')
          }
        } catch (err) {
          const msg = `导出 SVG 失败：${err?.message || '网络异常'}`
          setSendFeedback({ kind: 'error', text: msg })
          showToast(msg, 'error')
        }
      }

      // 导出最高 2x 高清 PNG（位图供豆包视觉/Seedream 图生图使用）+ 自动生成并复制图层含义说明
      const exportForDoubao = async () => {
        if (!docRef.current || !sessionId || exportingDoubao) return
        setExportingDoubao(true)
        try {
          const saved = await ensureSaved()
          if (sessionRef.current !== sessionId || !docRef.current) return
          const d = clone(docRef.current)
          const res = await api('export_svg', { sessionId, doc: d })
          if (!res.ok || !res.svg) throw new Error(res.message || '生成矢量图失败')

          const size = pngSize(d)
          const pngBlob = await new Promise((resolve, reject) => {
            const svgBlob = new Blob([res.svg], { type: 'image/svg+xml;charset=utf-8' })
            const url = URL.createObjectURL(svgBlob)
            const img = new Image()
            const timer = setTimeout(() => { URL.revokeObjectURL(url); reject(new Error('PNG 渲染超时')) }, 15000)
            img.onload = () => {
              clearTimeout(timer)
              try {
                const canvas = document.createElement('canvas')
                canvas.width = size.width
                canvas.height = size.height
                const c2d = canvas.getContext('2d')
                if (!c2d) throw new Error('浏览器无法分配画布，请改用 SVG 导出')
                c2d.fillStyle = d.background && d.background !== 'none' ? d.background : '#ffffff'
                c2d.fillRect(0, 0, canvas.width, canvas.height)
                c2d.drawImage(img, 0, 0, canvas.width, canvas.height)
                canvas.toBlob((b) => {
                  URL.revokeObjectURL(url)
                  if (b) resolve(b)
                  else reject(new Error('生成 PNG 数据失败'))
                }, 'image/png')
              } catch (err) {
                URL.revokeObjectURL(url)
                reject(err)
              }
            }
            img.onerror = () => {
              clearTimeout(timer)
              URL.revokeObjectURL(url)
              reject(new Error('SVG 转 PNG 加载失败'))
            }
            img.src = url
          })

          const fileName = `sketch-doubao-${sessionId.slice(0, 6)}-${stamp()}.png`
          const pngUrl = URL.createObjectURL(pngBlob)
          const a = document.createElement('a')
          a.href = pngUrl
          a.download = fileName
          document.body.appendChild(a)
          a.click()
          a.remove()
          setTimeout(() => URL.revokeObjectURL(pngUrl), 8000)

          const guide = buildDoubaoGuide(d)
          const copied = await copyTextToClipboard(guide)
          setSendFeedback({
            kind: 'success',
            text: `已下载 PNG（${size.width}×${size.height}，${fileName}）${copied ? '，给豆包的说明也已自动复制到剪贴板！' : '，说明已生成（请点击查看说明复制）！'}${saved ? '' : '（草稿保存待重试）'}去豆包上传图片并粘贴说明即可。`,
          })
          setGuideModal({ fileName, text: guide, copied, isSvg: false, saved })
        } catch (err) {
          setSendFeedback({ kind: 'error', text: `导出失败：${err?.message || String(err)}` })
        } finally {
          setExportingDoubao(false)
        }
      }

      // 备选：复制 SVG XML 源码（供需要分析代码文本的模型使用）
      const copySvgCode = async () => {
        if (!docRef.current || !sessionId) return
        try {
          const res = await api('export_svg', { sessionId, doc: docRef.current })
          if (!res.ok || !res.svg) throw new Error(res.message || '获取 SVG 失败')
          const copied = await copyTextToClipboard(res.svg)
          setGuideModal({ fileName: 'SVG 矢量源码', text: res.svg, copied, isSvg: true })
        } catch (err) {
          setSendFeedback({ kind: 'error', text: `获取 SVG 代码失败：${err?.message || String(err)}` })
        }
      }

      const sendToModel = async () => {
        if (!sessionId || !docRef.current || sendingRef.current || blockedRef.current) return
        sendingRef.current = true
        setSending(true)
        setSendFeedback({kind:'info',text:'正在提交画布和附言…'})
        try {
          while (savingPromiseRef.current) await savingPromiseRef.current
          if (sessionRef.current !== sessionId || disposedRef.current || blockedRef.current) return
          await flushSave({send:true,note})
        } finally {
          sendingRef.current = false
          setSending(false)
        }
      }

      const backupLocal = () => {
        if (!docRef.current) return
        const json = JSON.stringify({version:1,sessionId,baseRev:revRef.current,doc:docRef.current,note})
        const url = URL.createObjectURL(new Blob([json],{type:'application/json'}))
        const link = document.createElement('a')
        link.href = url
        link.download = `sketch-local-${stamp()}.json`
        document.body.appendChild(link)
        link.click()
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url),5000)
      }

      const reloadLatest = async () => {
        if (!window.confirm('载入会舍弃当前未保存的内容。请确认已下载本地备份。继续吗？')) return
        const snap = docRef.current
        try {
          const res = await api('get',{sessionId})
          if (sessionRef.current !== sessionId || docRef.current !== snap || !blockedRef.current) return
          if (!res.ok || !res.doc) throw new Error(res.message || '载入失败')
          historyRef.current = []
          redoRef.current = []
          revRef.current = res.rev
          docRef.current = res.doc
          dirtyRef.current = false
          blockedRef.current = ''
          setBlocked('')
          setSelected({layerId:null,shapeId:null})
          setDoc(res.doc)
          setDiff(res.diff)
          setSendFeedback(null)
        } catch (e) { showToast(e.message,'error') }
      }

      // ---------- 渲染 ----------

      const selectedLayer = doc && selected.layerId ? doc.layers.find((l) => l.id === selected.layerId) : null
      const selectedShape = selectedLayer && selected.shapeId ? selectedLayer.shapes.find((s) => s.id === selected.shapeId) : null
      const selGeo = getSelectionGeometry()
      const hr = 5 / zoom // 手柄屏幕恒定视觉半径

      const renderSelectionOverlay = () => {
        if (!selGeo || selGeo.layer.visible === false) return null
        const q = selGeo.quad
        const ptsStr = q.map((p) => `${p.x},${p.y}`).join(' ')
        // 绘制/画笔模式下只显示虚线参考框，手柄不参与命中，避免起笔误触缩放/旋转
        if (toolMode !== 'select') {
          return h('g', { key: 'selection-overlay', 'data-sketch-overlay': '1' },
            h('polygon', { points: ptsStr, fill: 'none', stroke: 'var(--dsw-alias-brand-primary, #247bbf)', strokeWidth: 1 / zoom, strokeDasharray: `${4 / zoom} ${4 / zoom}`, opacity: 0.45, style: { pointerEvents: 'none' } }),
          )
        }
        const topMid = { x: (q[0].x + q[1].x) / 2, y: (q[0].y + q[1].y) / 2 }
        const cx = selGeo.centerWorld.x, cy = selGeo.centerWorld.y
        // 旋转手柄沿中心->上边中点方向向外伸出
        let vx = topMid.x - cx, vy = topMid.y - cy
        const len = Math.hypot(vx, vy) || 1
        const ext = 26 / zoom
        const rotPos = { x: topMid.x + (vx / len) * ext, y: topMid.y + (vy / len) * ext }

        const handles = q.map((p, i) =>
          h('rect', {
            key: `h${i}`,
            x: p.x - hr * 0.9, y: p.y - hr * 0.9, width: hr * 1.8, height: hr * 1.8,
            fill: 'var(--dsw-alias-bg-base, #fff)', stroke: 'var(--dsw-alias-brand-primary, #247bbf)', strokeWidth: 1.5 / zoom,
            style: { cursor: i === 0 || i === 2 ? 'nwse-resize' : 'nesw-resize' },
            onPointerDown: (e) => onHandlePointerDown(e, selGeo.kind === 'layer' ? 'scale-layer' : 'scale-shape', { handleIndex: i }),
          }),
        )
        return h('g', { key: 'selection-overlay', 'data-sketch-overlay': '1' },
          h('polygon', { points: ptsStr, fill: 'none', stroke: 'var(--dsw-alias-brand-primary, #247bbf)', strokeWidth: 1.5 / zoom, strokeDasharray: `${5 / zoom} ${4 / zoom}`, style: { pointerEvents: 'none' } }),
          h('line', { x1: topMid.x, y1: topMid.y, x2: rotPos.x, y2: rotPos.y, stroke: 'var(--dsw-alias-brand-primary, #247bbf)', strokeWidth: 1.2 / zoom, style: { pointerEvents: 'none' } }),
          h('circle', {
            cx: rotPos.x, cy: rotPos.y, r: hr * 1.25,
            fill: 'var(--dsw-alias-brand-primary, #247bbf)', stroke: 'var(--dsw-alias-bg-base, #fff)', strokeWidth: 1.5 / zoom,
            style: { cursor: 'grab' },
            onPointerDown: (e) => {
              if (e.button !== 0) return
              const world = clientToWorld(e.clientX, e.clientY)
              beginDrag(e, {
                kind: selGeo.kind === 'layer' ? 'rotate-layer' : 'rotate-shape',
                layerId: selected.layerId,
                shapeId: selected.shapeId,
                startWorld: world,
                origCenterWorld: selGeo.centerWorld,
                origRot: selGeo.kind === 'layer' ? (selGeo.layer.rotation || 0) : (selGeo.shape.rotate || 0),
              })
            },
          }, h('title', null, '拖动旋转（按住 Shift 吸附 15°）')),
          ...handles,
        )
      }

      const renderDrawPreview = () => {
        if (!drawPreview) return null
        if (drawPreview.type === 'brush') {
          const pts = drawPreview.points || []
          if (!pts.length) return null
          const dStr = pts.length === 1
            ? `M ${pts[0][0]} ${pts[0][1]} L ${round2(pts[0][0] + 0.5)} ${round2(pts[0][1] + 0.5)}`
            : `M ${pts.map((p) => `${p[0]} ${p[1]}`).join(' L ')}`
          return h('path', {
            d: dStr, fill: 'none', stroke: drawPreview.stroke || brushColor, strokeWidth: drawPreview.strokeWidth || brushWidth,
            strokeLinecap: 'round', strokeLinejoin: 'round', style: { pointerEvents: 'none' },
          })
        }
        const { type, startWorld: p0, curWorld: p1 } = drawPreview
        const x = Math.min(p0.x, p1.x), y = Math.min(p0.y, p1.y)
        const w = Math.abs(p1.x - p0.x), ht = Math.abs(p1.y - p0.y)
        const styleProps = { fill: 'rgba(37,99,235,0.14)', stroke: '#2563eb', strokeWidth: 1.5 / zoom, strokeDasharray: `${5 / zoom} ${3 / zoom}`, pointerEvents: 'none' }
        if (type === 'line') return h('line', { x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y, ...styleProps, fill: 'none' })
        if (type === 'ellipse' || type === 'circle') return h('ellipse', { cx: x + w / 2, cy: y + ht / 2, rx: w / 2, ry: ht / 2, ...styleProps })
        return h('rect', { x, y, width: w, height: ht, ...styleProps })
      }

      // 画笔颜色与粗细控件（紧凑版）
      const renderBrushSettings = (compact = false) => h('div', { className: `sk-brush-bar ${compact ? 'compact' : ''}` },
        h('label', { className: 'sk-brush-color-label', title: '画笔颜色' },
          h('input', {
            type: 'color', className: 'sk-color-swatch', value: isHex(brushColor) ? brushColor.slice(0, 7) : '#ef4444',
            onChange: (e) => {
              const c = e.target.value
              setBrushColor(c)
              try { localStorage.setItem('dsh-sketch:brushColor', c) } catch { /* ignore */ }
            },
          }),
          compact ? null : h('span', null, '笔色'),
        ),
        !compact && h('div', { className: 'sk-brush-presets' },
          ['#ef4444', '#1f2937', '#2563eb', '#16a34a', '#d97706'].map((c) => h('button', {
            key: c, type: 'button', className: `sk-color-dot ${brushColor.toLowerCase() === c ? 'active' : ''}`,
            style: { background: c }, title: `画笔颜色 ${c}`,
            onClick: () => { setBrushColor(c); try { localStorage.setItem('dsh-sketch:brushColor', c) } catch { /* ignore */ } },
          })),
        ),
        h('span', { className: 'sk-brush-size-label' }, `${round2(brushWidth)}px`),
        h('input', {
          type: 'range', min: 1, max: 20, step: 0.5, value: brushWidth, className: 'sk-brush-range', title: '画笔粗细',
          onChange: (e) => {
            const w = Number(e.target.value)
            setBrushWidth(w)
            try { localStorage.setItem('dsh-sketch:brushWidth', String(w)) } catch { /* ignore */ }
          },
        }),
        compact && h('button', { type: 'button', className: 'sk-mini-btn', onClick: () => setToolMode('select'), title: '退出画笔模式，回到选择（或按 Esc）' }, '完成'),
      )

      // 点击导出菜单外部时收起二级菜单
      useEffect(() => {
        if (!exportMenuOpen) return
        const onDocDown = (e) => {
          if (exportMenuRef.current && !exportMenuRef.current.contains(e.target)) setExportMenuOpen(false)
        }
        document.addEventListener('pointerdown', onDocDown)
        return () => document.removeEventListener('pointerdown', onDocDown)
      }, [exportMenuOpen])

      const canUndo = historyRef.current.length > 0 && historyTick >= 0
      const canRedo = redoRef.current.length > 0 && historyTick >= 0

      // 返回对话前等待保存确认
      const handleBackToChat = async () => {
        if (!await ensureSaved() || dirtyRef.current || savingRef.current) {
          showToast('尚未保存，请先重试或下载本地备份。','error')
          return
        }
        let switched = false
        if (ctxLayout && typeof ctxLayout.selectPanel === 'function') {
          try { ctxLayout.selectPanel(null); switched = true } catch { /* fallback */ }
        }
        if (!switched) openPanelById(null)
      }

      const buildContextMenuItems = () => {
        if (!ctxMenu || !doc) return []
        const pasteLabel = clipMeta ? `粘贴（${clipMeta.label}）` : '粘贴'
        const items = []
        if (ctxMenu.kind === 'shape') {
          const layer = doc.layers.find((l) => l.id === ctxMenu.layerId)
          const shape = layer && layer.shapes.find((s) => s.id === ctxMenu.shapeId)
          if (!layer || !shape) return []
          const oi = layer.shapes.findIndex((s) => s.id === shape.id)
          const ln = layer.shapes.length - 1
          items.push(
            { label: '复制图形', shortcut: 'Ctrl+C', onClick: () => copyObject('shape', layer.id, shape.id) },
            {
              label: '剪切图形', shortcut: 'Ctrl+X', onClick: () => {
                copyObject('shape', layer.id, shape.id)
                updateDoc((d) => { const l = d.layers.find((x) => x.id === layer.id); if (l) l.shapes = l.shapes.filter((s) => s.id !== shape.id); return d }, true)
                showToast('已剪切图形', 'info')
              },
            },
            { label: pasteLabel, shortcut: 'Ctrl+V', disabled: !clipMeta, onClick: () => pasteObject(ctxMenu.world, layer.id) },
            {
              label: '快速复制副本', shortcut: 'Ctrl+D', onClick: () => {
                copyObject('shape', layer.id, shape.id)
                pasteObject(null, layer.id)
              },
            },
            { divider: true },
            { label: '上移一层', shortcut: ']', disabled: oi >= ln, onClick: () => moveShapeOrder(layer.id, shape.id, 'up') },
            { label: '下移一层', shortcut: '[', disabled: oi <= 0, onClick: () => moveShapeOrder(layer.id, shape.id, 'down') },
            { label: '置于顶层', disabled: oi >= ln, onClick: () => moveShapeOrder(layer.id, shape.id, 'top') },
            { label: '置于底层', disabled: oi <= 0, onClick: () => moveShapeOrder(layer.id, shape.id, 'bottom') },
            { divider: true },
            { label: `复制整个图层「${layer.name}」`, onClick: () => copyObject('layer', layer.id) },
            {
              label: '删除图形', shortcut: 'Delete', danger: true, onClick: () => {
                updateDoc((d) => { const l = d.layers.find((x) => x.id === layer.id); if (l) l.shapes = l.shapes.filter((s) => s.id !== shape.id); return d }, true)
                if (selected.shapeId === shape.id) setSelected({ layerId: layer.id, shapeId: null })
                showToast('已删除图形（Ctrl+Z 可撤销）', 'info')
              },
            },
          )
        } else if (ctxMenu.kind === 'layer') {
          const layer = doc.layers.find((l) => l.id === ctxMenu.layerId)
          if (!layer) return []
          const idx = doc.layers.findIndex((l) => l.id === layer.id)
          items.push(
            { label: '复制整个图层', shortcut: 'Ctrl+C', onClick: () => copyObject('layer', layer.id) },
            { label: pasteLabel, shortcut: 'Ctrl+V', disabled: !clipMeta, onClick: () => pasteObject(ctxMenu.world, layer.id) },
            { divider: true },
            { label: '图层上移一层', disabled: idx >= doc.layers.length - 1, onClick: () => moveLayerOrder(layer.id, 1) },
            { label: '图层下移一层', disabled: idx <= 0, onClick: () => moveLayerOrder(layer.id, -1) },
            { label: '重命名图层', onClick: () => { setEditingLayerName(layer.id); setLayerNameDraft(layer.name) } },
            {
              label: layer.visible ? '隐藏图层' : '显示图层', onClick: () => {
                updateDoc((d) => { const x = d.layers.find((y) => y.id === layer.id); if (x) x.visible = !x.visible; return d }, true)
              },
            },
            { divider: true },
            { label: '删除图层', shortcut: 'Delete', danger: true, onClick: () => deleteLayer(layer.id) },
          )
        } else {
          items.push(
            { label: pasteLabel, shortcut: 'Ctrl+V', disabled: !clipMeta, onClick: () => pasteObject(ctxMenu.world, selected.layerId) },
            { divider: true },
            { label: '在此处添加矩形', onClick: () => { pushHistory(); addShapeToTarget(makeDefaultShape('rect', ctxMenu.world.x, ctxMenu.world.y)) } },
            { label: '在此处添加圆形', onClick: () => { pushHistory(); addShapeToTarget(makeDefaultShape('circle', ctxMenu.world.x, ctxMenu.world.y)) } },
            { label: '在此处添加文字', onClick: () => { pushHistory(); addShapeToTarget(makeDefaultShape('text', ctxMenu.world.x, ctxMenu.world.y)) } },
            { divider: true },
            { label: '撤销', shortcut: 'Ctrl+Z', disabled: !canUndo, onClick: undo },
            { label: '重做', shortcut: 'Ctrl+Y', disabled: !canRedo, onClick: redo },
            { label: '适应画布窗口', onClick: fitCanvas },
          )
        }
        return items
      }
      const ctxItems = buildContextMenuItems()
      let ctxMenuY = ctxMenu ? ctxMenu.y : 0
      if (ctxMenu) {
        const estH = ctxItems.reduce((acc, it) => acc + (it.divider ? 9 : 32), 12)
        if (ctxMenuY + estH > ctxMenu.rootH - 8) ctxMenuY = Math.max(8, ctxMenu.rootH - estH - 8)
      }

      // 传给 React.memo 图层/图形组件的稳定回调分发器（引用永不变，避免击穿 memo）
      const svgActionsRef = useRef(null)
      svgActionsRef.current = {
        shapeDown: (e, lid, sid) => { if (toolMode !== 'select') return; onShapePointerDown(e, lid, sid) },
        shapeDbl: (e, lid, sid) => { if (toolMode !== 'select') return; e.stopPropagation(); setSelectScope('shape'); setSelected({ layerId: lid, shapeId: sid }) },
        layerDown: onLayerGroupPointerDown,
        shapeCtx: (e, lid, sid) => openCtxMenu(e, 'shape', lid, sid),
        layerCtx: (e, lid) => openCtxMenu(e, 'layer', lid, null),
      }
      const svgActions = useMemo(() => ({
        shapeDown: (e, lid, sid) => svgActionsRef.current.shapeDown(e, lid, sid),
        shapeDbl: (e, lid, sid) => svgActionsRef.current.shapeDbl(e, lid, sid),
        layerDown: (e, lid) => svgActionsRef.current.layerDown(e, lid),
        shapeCtx: (e, lid, sid) => svgActionsRef.current.shapeCtx(e, lid, sid),
        layerCtx: (e, lid) => svgActionsRef.current.layerCtx(e, lid),
      }), [])

      return h('div', { className: 'sk-root', ref: rootRef, tabIndex: -1 },
        h('style', null, STYLES),
        // 顶栏
        h('div', { className: 'sk-topbar' },
          h('div', { className: 'sk-topbar-left' },
            h('button', { type: 'button', className: 'sk-btn sk-btn-ghost', onClick: handleBackToChat, title: '保存草稿后返回当前对话' }, '← 返回对话'),
            h('div', { className: 'sk-brand' },
              h('span', { className: 'sk-brand-dot' }),
              h('span', null, '矢量草图协作画板'),
            ),
            h('select', {
              className: 'sk-input sk-session-select', value: sessionId || '',
              title: '画板绑定的会话（模型画到这里、也发给这个会话的模型）',
              onChange: (e) => { userPickedRef.current = true; shared.setSessionId(e.target.value) },
            },
              !sessionId && h('option', { value: '' }, '请选择会话…'),
              sessionId && !sessions.some((s) => s.id === sessionId) && h('option', { value: sessionId }, `会话 ${sessionId.slice(0, 8)}…`),
              sessions.map((s) => {
                const title = byId?.[s.id]?.displayTitle || byId?.[s.id]?.title || `${s.id.slice(0, 8)}`
                return h('option', { key: s.id, value: s.id }, `${title} · ${s.id.slice(0, 6)}${s.status === 'running' ? ' (运行中)' : ''}`)
              }),
            ),
            h('button', { type: 'button', className: 'sk-mini-btn', onClick: refreshSessions, title: '刷新会话列表' }, '⟳'),
            h('span', { className: 'sk-binding-label' }, `绑定：${(byId?.[sessionId]?.displayTitle || byId?.[sessionId]?.title || sessionId.slice(0, 8))}`),
          ),
          h('div', { className: 'sk-topbar-right' },
            h('span', { className: `sk-status-pill ${agentStatus === 'running' ? 'running' : diff.isEmpty ? 'clean' : 'dirty'}` },
              h('i', { className: 'sk-dot' }),
              blocked ? '保存已暂停' : dirtyRef.current ? '本地改动待保存' : !agentOnline ? '会话未在线（去左侧列表打开该会话）' : agentStatus === 'running' ? '模型正在工作…' : diff.isEmpty ? '与模型认知一致' : `有 ${diff.counts?.changedSections ?? 1} 处手改未发给模型`,
            ),
            h('div', { className: 'sk-export-menu', ref: exportMenuRef },
              h('button', {
                type: 'button', className: `sk-btn ${exportMenuOpen ? 'active-export' : ''}`, disabled: !doc,
                onClick: () => setExportMenuOpen((v) => !v),
                title: '展开导出选项：下载多图层 SVG、导出豆包细化包（PNG+说明）或复制 SVG 代码',
              }, `导出 SVG ${exportMenuOpen ? '▴' : '▾'}`),
              exportMenuOpen && h('div', { className: 'sk-export-dropdown', role: 'menu' },
                h('button',{type:'button',className:'sk-export-item',onClick:()=>{setExportMenuOpen(false); backupLocal()}},'下载本地 JSON 备份（含附言）'),
                h('button', {
                  type: 'button', className: 'sk-export-item', disabled: exportingDoubao,
                  onClick: () => { setExportMenuOpen(false); void exportForDoubao() },
                },
                  h('div', { className: 'sk-export-item-title' }, exportingDoubao ? '正在生成豆包细化包…' : '导出豆包细化包 (PNG+说明)'),
                  h('div', { className: 'sk-export-item-desc' }, '推荐喂给豆包/Seedream：下载高清 PNG 并复制物体说明'),
                ),
                h('button', {
                  type: 'button', className: 'sk-export-item',
                  onClick: () => { setExportMenuOpen(false); void exportSvg() },
                },
                  h('div', { className: 'sk-export-item-title' }, '下载多图层 SVG 矢量文件'),
                  h('div', { className: 'sk-export-item-desc' }, '保存 .svg 文件，保留图层结构，适合 Inkscape 等软件编辑'),
                ),
                h('button', {
                  type: 'button', className: 'sk-export-item',
                  onClick: () => { setExportMenuOpen(false); void copySvgCode() },
                },
                  h('div', { className: 'sk-export-item-title' }, '复制 SVG 源码代码'),
                  h('div', { className: 'sk-export-item-desc' }, '复制 SVG XML 文本到剪贴板，供模型做代码分析'),
                ),
              ),
            ),
            h('button', { type: 'button', className: 'sk-btn sk-btn-sk-primary', onClick: sendToModel, disabled: !!blocked || sending || !sessionId || !doc || !agentOnline }, sending ? '发送中…' : '发送给模型'),
          ),
        ),

        blocked && h('div', {role:'alert',style:{background:'#fff1d5',color:'#643c00',padding:8}},
          '自动保存已暂停。' + blocked + ' ',
          h('button',{type:'button',className:'sk-btn',onClick:backupLocal},'下载本地 JSON'),
          canRetryRef.current && h('button',{type:'button',className:'sk-btn',onClick:()=>{
            blockedRef.current = ''
            setBlocked('')
            void flushSave()
          }},'修正后重试保存'),
          h('button',{type:'button',className:'sk-btn',onClick:reloadLatest},'载入最新画布'),
        ),
        // 主体三栏
        h('div', { className: 'sk-body' },
          // 左栏：图层 + 快速添加
          h('aside', { className: 'sk-leftbar', style: { width: leftW } },
            h('div', { className: `sk-section sk-add-section ${addPanelOpen ? '' : 'collapsed'}` },
              h('div', {
                className: `sk-section-head sk-collapsible-head ${addPanelOpen ? '' : 'no-margin'}`,
                onClick: () => {
                  const next = !addPanelOpen
                  setAddPanelOpen(next)
                  try { localStorage.setItem('dsh-sketch:addPanelOpen', next ? '1' : '0') } catch { /* ignore */ }
                },
                title: addPanelOpen ? '点击收起「新增图形」面板，把更多空间留给图层列表' : '点击展开「新增图形」面板',
              },
                h('span', null, `${addPanelOpen ? '▾' : '▸'} 新增图形`),
                h('span', { className: 'sk-hint-sm' }, addPanelOpen ? '点击直接加 / 或选工具拖画' : '已收起，点击展开'),
              ),
              addPanelOpen && h('div', { className: 'sk-field' },
                h('span', { className: 'sk-field-label' }, '放入图层'),
                h('select', { className: 'sk-input', value: targetLayerId, onChange: (e) => setTargetLayerId(e.target.value) },
                  h('option', { value: '__selected__' }, '当前选中图层（无选中则新建）'),
                  h('option', { value: '__new__' }, '＋ 新建独立图层'),
                  doc ? doc.layers.map((l) => h('option', { key: l.id, value: l.id }, `图层：${l.name}`)) : null,
                ),
              ),
              addPanelOpen && h('div', { className: 'sk-shape-grid' },
                [
                  ['rect', '▭ 矩形'], ['circle', '● 圆形'], ['ellipse', '⬭ 椭圆'],
                  ['arrow', '→ 箭头'], ['triangle', '△ 三角'], ['star', '☆ 星形'],
                  ['line', '╱ 直线'], ['path', '∿ 曲线'], ['text', 'T 文字'],
                  ['brush', '✎ 自由画笔'],
                ].map(([kind, label]) => {
                  const isBrush = kind === 'brush'
                  const active = isBrush && toolMode === 'brush'
                  return h('button', {
                    key: kind, type: 'button', disabled: !doc,
                    className: `sk-shape-btn ${active ? 'active' : ''}`,
                    onClick: () => {
                      if (isBrush) setToolMode(toolMode === 'brush' ? 'select' : 'brush')
                      else addQuickShape(kind)
                    },
                    title: isBrush ? '开启自由画笔，在画布上按住鼠标直接手绘（按 Esc 退出）' : `在视口中心添加一个${label}`,
                  }, label)
                }),
              ),
              addPanelOpen && toolMode === 'brush' && h('div', { className: 'sk-brush-panel-wrap' },
                renderBrushSettings(false),
                h('div', { className: 'sk-brush-tip' }, '画笔已开启：在画布按住左键手绘，笔迹自动归入「手绘笔迹」图层；按 Esc 或点「✎ 自由画笔」退出。'),
              ),
            ),
            h('div', { className: 'sk-section sk-layers-section' },
              h('div', { className: 'sk-section-head' },
                h('span', { className: 'sk-layer-count-label' }, `图层 (${doc ? doc.layers.length : 0})`),
                h('div', { className: 'sk-layer-head-btns' },
                  h('button', { type: 'button', className: 'sk-mini-btn', disabled: !doc || !doc.layers.length, onClick: () => expandAllLayers(false), title: '收起所有图层内部的图形列表，方便浏览和滚动' }, '全收起'),
                  h('button', { type: 'button', className: 'sk-mini-btn', disabled: !doc || !doc.layers.length, onClick: () => expandAllLayers(true), title: '展开所有图层内部的图形列表' }, '全展开'),
                  h('button', { type: 'button', className: 'sk-mini-btn', disabled: !doc, onClick: createEmptyLayer, title: '新建一个空白图层' }, '+ 图层'),
                ),
              ),
              h('div', { className: 'sk-hint-block' }, '点 ▸ 展开零件（默认收起更流畅），双击名字重命名。'),
              !doc && h('div', { className: 'sk-empty' }, '加载中…'),
              doc && doc.layers.length === 0 && h('div', { className: 'sk-empty' }, '还没有图层。在对话里让模型“画个…”，或点上方按钮自己添加图形。'),
              h('div', { className: 'sk-layer-list sk-scrollable' },
                doc ? doc.layers.map((l, i) => ({ l, i })).reverse().map(({ l, i }) => {
                  const isSel = selected.layerId === l.id
                  const isExpanded = expanded[l.id] === true
                  return h('div', {
                    key: l.id,
                    ref: (node) => { if (node) layerElsRef.current[l.id] = node; else delete layerElsRef.current[l.id] },
                    className: `sk-layer-card ${isSel ? 'selected' : ''} ${!l.visible ? 'hidden-layer' : ''}`,
                  },
                    h('div', { className: 'sk-layer-row', onClick: () => { setSelectScope('layer'); setSelected({ layerId: l.id, shapeId: null }) } },
                      h('button', {
                        type: 'button', className: 'sk-icon-btn',
                        onClick: (e) => { e.stopPropagation(); setExpanded((p) => ({ ...p, [l.id]: !isExpanded })) },
                        title: isExpanded ? '收起图形列表' : '展开内部图形',
                      }, isExpanded ? '▾' : '▸'),
                      h('button', {
                        type: 'button', className: 'sk-icon-btn',
                        onClick: (e) => {
                          e.stopPropagation()
                          updateDoc((d) => { const x = d.layers.find((y) => y.id === l.id); if (x) x.visible = !x.visible; return d }, true)
                        },
                        title: l.visible ? '隐藏图层' : '显示图层',
                      }, l.visible ? '👁' : '—'),
                      editingLayerName === l.id
                        ? h('input', {
                          className: 'sk-input sk-layer-name-input', autoFocus: true, value: layerNameDraft,
                          onClick: (e) => e.stopPropagation(),
                          onChange: (e) => setLayerNameDraft(e.target.value),
                          onKeyDown: (e) => {
                            if (e.key === 'Enter') {
                              skipBlurRef.current = true
                              if (layerNameDraft.trim() && layerNameDraft.trim() !== l.name) {
                                updateDoc((d) => { const x = d.layers.find((y) => y.id === l.id); if (x) x.name = layerNameDraft.trim(); return d }, true)
                              }
                              setEditingLayerName(null)
                            } else if (e.key === 'Escape') { skipBlurRef.current = true; setEditingLayerName(null) }
                          },
                          onBlur: () => {
                            if (skipBlurRef.current) { skipBlurRef.current = false; return }
                            if (layerNameDraft.trim() && layerNameDraft.trim() !== l.name) {
                              updateDoc((d) => { const x = d.layers.find((y) => y.id === l.id); if (x) x.name = layerNameDraft.trim(); return d }, true)
                            }
                            setEditingLayerName(null)
                          },
                        })
                        : h('span', {
                          className: 'sk-layer-name', title: `${l.name}（双击重命名）`,
                          onDoubleClick: (e) => { e.stopPropagation(); setEditingLayerName(l.id); setLayerNameDraft(l.name) },
                        }, l.name),
                      h('span', { className: 'sk-badge' }, l.shapes.length),
                    ),
                    isSel && h('div', { className: 'sk-layer-tools' },
                      h('button', { type: 'button', className: 'sk-mini-btn', disabled: i >= doc.layers.length - 1, onClick: () => moveLayerOrder(l.id, 1), title: '上移一层（更靠近顶层）' }, '上移'),
                      h('button', { type: 'button', className: 'sk-mini-btn', disabled: i <= 0, onClick: () => moveLayerOrder(l.id, -1), title: '下移一层' }, '下移'),
                      h('button', { type: 'button', className: 'sk-mini-btn danger', onClick: () => deleteLayer(l.id), title: '删除此图层（可 Ctrl+Z 撤销）' }, '删除'),
                    ),
                    isExpanded && h('div', { className: 'sk-shape-sublist sk-scrollable' },
                      l.shapes.length > 1 && h('div', { className: 'sk-sublist-tip' }, '叠放顺序：越靠上越在顶层（点选图形可调上下）'),
                      [...l.shapes].reverse().map((s) => {
                        const sSel = isSel && selected.shapeId === s.id
                        const origIdx = l.shapes.findIndex((x) => x.id === s.id)
                        const lastIdx = l.shapes.length - 1
                        return h('div', { key: s.id, className: 'sk-shape-subwrap' },
                          h('div', {
                            className: `sk-shape-subitem ${sSel ? 'selected' : ''}`,
                            onClick: (e) => { e.stopPropagation(); setSelectScope('shape'); setSelected({ layerId: l.id, shapeId: s.id }) },
                            title: `id: ${s.id}（选中后可单独移动/缩放/改色/调堆叠顺序）`,
                          },
                            h('span', { className: 'sk-mini-swatch', style: { background: s.fill && s.fill !== 'none' ? s.fill : (s.stroke || '#888') } }),
                            h('span', { className: 'sk-shape-subname' }, shapeLabel(s)),
                            h('span', { className: 'sk-shape-id' }, s.id.slice(-4)),
                          ),
                          sSel && l.shapes.length > 1 && h('div', { className: 'sk-shape-tools' },
                            h('button', { type: 'button', className: 'sk-mini-btn', disabled: origIdx >= lastIdx, onClick: (e) => { e.stopPropagation(); moveShapeOrder(l.id, s.id, 'up') }, title: '向上移一层（更靠上遮挡后面的图形，快捷键 ]）' }, '上移'),
                            h('button', { type: 'button', className: 'sk-mini-btn', disabled: origIdx <= 0, onClick: (e) => { e.stopPropagation(); moveShapeOrder(l.id, s.id, 'down') }, title: '向下移一层（移到别的图形下面，快捷键 [）' }, '下移'),
                            h('button', { type: 'button', className: 'sk-mini-btn', disabled: origIdx >= lastIdx, onClick: (e) => { e.stopPropagation(); moveShapeOrder(l.id, s.id, 'top') }, title: '直接移到本图层最顶层' }, '置顶'),
                            h('button', { type: 'button', className: 'sk-mini-btn', disabled: origIdx <= 0, onClick: (e) => { e.stopPropagation(); moveShapeOrder(l.id, s.id, 'bottom') }, title: '直接移到本图层最底层' }, '置底'),
                          ),
                        )
                      }),
                    ),
                  )
                }) : null,
              ),
            ),
          ),

          // 左栏宽度拖拽把手（双击恢复默认宽度）
          h('div', {
            className: 'sk-resizer', role: 'separator', 'aria-orientation': 'vertical',
            title: '左右拖动调整图层面板宽度；双击恢复默认宽度',
            onPointerDown: (e) => beginPanelResize(e, 'left'),
            onPointerMove: movePanelResize,
            onPointerUp: endPanelResize,
            onPointerCancel: endPanelResize,
            onDoubleClick: () => resetPanelWidth('left'),
          }),

          // 中栏：工具条 + 画布
          h('main', { className: 'sk-center' },
            h('div', { className: 'sk-toolbar' },
              h('button', { type: 'button', className: `sk-tool-btn ${toolMode === 'select' && selectScope === 'layer' ? 'active' : ''}`, onClick: () => { setToolMode('select'); setSelectScope('layer') }, title: '单击移动/缩放/旋转整个图层（桌子、椅子整体）' }, '↖ 选整层'),
              h('button', { type: 'button', className: `sk-tool-btn ${toolMode === 'select' && selectScope === 'shape' ? 'active' : ''}`, onClick: () => { setToolMode('select'); setSelectScope('shape') }, title: '单击只移动/缩放/旋转图层里的某一个图形（Esc 返回整层）' }, '· 选单图形'),
              h('span', { className: 'sk-divider' }),
              h('button', { type: 'button', disabled: !doc, className: `sk-tool-btn ${toolMode === 'rect' ? 'active' : ''}`, onClick: () => setToolMode('rect'), title: '在画布上按住拖出矩形（放入目标图层）' }, '▭ 画矩形'),
              h('button', { type: 'button', disabled: !doc, className: `sk-tool-btn ${toolMode === 'ellipse' ? 'active' : ''}`, onClick: () => setToolMode('ellipse'), title: '在画布上按住拖出椭圆' }, '⬭ 画椭圆'),
              h('button', { type: 'button', disabled: !doc, className: `sk-tool-btn ${toolMode === 'line' ? 'active' : ''}`, onClick: () => setToolMode('line'), title: '在画布上按住拖出直线' }, '╱ 画直线'),
              h('button', { type: 'button', disabled: !doc, className: `sk-tool-btn ${toolMode === 'text' ? 'active' : ''}`, onClick: () => setToolMode('text'), title: '点击画布放置文字' }, 'T 放文字'),
              h('button', { type: 'button', disabled: !doc, className: `sk-tool-btn ${toolMode === 'brush' ? 'active' : ''}`, onClick: () => setToolMode(toolMode === 'brush' ? 'select' : 'brush'), title: '自由画笔：在画布上按住鼠标手绘线条（Esc 退出）' }, '✎ 自由画笔'),
              toolMode === 'brush' && h('span', { className: 'sk-brush-inline-hint' }, '画笔中 · 在左栏调色/粗细 · Esc 退出'),
              h('span', { className: 'sk-divider' }),
              h('button', { type: 'button', className: 'sk-tool-btn', onClick: undo, disabled: !canUndo, title: '撤销 Ctrl+Z' }, '↶'),
              h('button', { type: 'button', className: 'sk-tool-btn', onClick: redo, disabled: !canRedo, title: '重做 Ctrl+Y' }, '↷'),
              h('span', { className: 'sk-flex-spacer' }),
              h('div', { className: 'sk-zoom-group' },
                h('button', { type: 'button', className: 'sk-tool-btn', title: '以画布中心缩小', onClick: () => {
                  const r = svgRef.current?.getBoundingClientRect()
                  zoomBy(1 / 1.2, (r?.width || 600) / 2, (r?.height || 400) / 2)
                } }, '−'),
                h('button', { type: 'button', className: 'sk-tool-btn sk-zoom-label', onClick: fitCanvas, title: '点击适应窗口' }, `${Math.round(zoom * 100)}%`),
                h('button', { type: 'button', className: 'sk-tool-btn', title: '以画布中心放大', onClick: () => {
                  const r = svgRef.current?.getBoundingClientRect()
                  zoomBy(1.2, (r?.width || 600) / 2, (r?.height || 400) / 2)
                } }, '+'),
                h('button', { type: 'button', className: 'sk-tool-btn', onClick: fitCanvas }, '适应'),
              ),
            ),
            h('div', { className: 'sk-stage', ref: stageRef },
              doc ? h('svg', {
                ref: svgRef, width: '100%', height: '100%',
                onPointerDown: onSvgPointerDown, onPointerMove: onPointerMove, onPointerUp: onPointerUp,
                onPointerCancel: cancelDrag, onLostPointerCapture: cancelDrag,
                onContextMenu: (e) => openCtxMenu(e, 'canvas', null, null),
                onDoubleClick: (e) => {
                  // 双击图层内部空白处选中图层；双击某个图形上面已处理
                  e.stopPropagation()
                },
                style: { cursor: toolMode === 'brush' ? 'crosshair' : toolMode !== 'select' ? 'crosshair' : 'default', touchAction: 'none', display: 'block' },
              },
                h('defs', null,
                  h('pattern', { id: 'sk-grid-pattern', width: 20, height: 20, patternUnits: 'userSpaceOnUse' },
                    h('path', { d: 'M 20 0 L 0 0 0 20', fill: 'none', stroke: 'rgba(120,130,150,0.13)', strokeWidth: 1, vectorEffect: 'non-scaling-stroke' }),
                  ),
                ),
                h('g', { transform: `translate(${pan.x} ${pan.y}) scale(${zoom})` },
                  h('rect', { x: 0, y: 0, width: doc.width, height: doc.height, fill: doc.background || '#ffffff', stroke: 'rgba(120,130,150,0.35)', strokeWidth: 1 / zoom }),
                  h('rect', { x: 0, y: 0, width: doc.width, height: doc.height, fill: 'url(#sk-grid-pattern)', style: { pointerEvents: 'none' } }),
                  doc.layers.map((layer) => layer.visible ? h(LayerSvgGroup, {
                    key: layer.id,
                    layer,
                    isLayerSelected: selected.layerId === layer.id,
                    selectScope,
                    toolMode,
                    actions: svgActions,
                  }) : null),
                  renderDrawPreview(),
                  renderSelectionOverlay(),
                ),
              ) : h('div', { className: 'sk-stage-placeholder' }, sessionId ? '正在加载画布…' : '请先选择一个会话（或从对话页顶部「画板」按钮进入）'),
              doc && h('div', { className: 'sk-stage-hint' },
                toolMode === 'brush'
                  ? '✎ 画笔绘制中：按住左键自由手绘 · 右键拖动平移画布 · 滚轮缩放 · Esc 退出画笔'
                  : '右键菜单 · Ctrl+C/V 复制粘贴 · 滚轮缩放 · 拖空白平移 · 双击编辑零件',
              ),
              toast && h('div', { className: `sk-toast ${toast.kind}` }, toast.msg),
            ),
          ),

          // 右栏：属性 + 回传给模型
          // 右栏宽度拖拽把手
          h('div', {
            className: 'sk-resizer', role: 'separator', 'aria-orientation': 'vertical',
            title: '左右拖动调整属性面板宽度；双击恢复默认宽度',
            onPointerDown: (e) => beginPanelResize(e, 'right'),
            onPointerMove: movePanelResize,
            onPointerUp: endPanelResize,
            onPointerCancel: endPanelResize,
            onDoubleClick: () => resetPanelWidth('right'),
          }),
          h('aside', { className: 'sk-rightbar', style: { width: rightW } },
            h('div', { className: 'sk-right-scroll sk-scrollable' },
              !selectedLayer && h('div', { className: 'sk-prop-card' },
                h('div', { className: 'sk-prop-title' }, '画布与操作说明'),
                doc && h(React.Fragment, null,
                  h('div', { className: 'sk-field-row' },
                    h('div', { className: 'sk-field' }, h(NumField, { label: '画布宽', value: doc.width, min: 100, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { d.width = v; return d }) })),
                    h('div', { className: 'sk-field' }, h(NumField, { label: '画布高', value: doc.height, min: 100, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { d.height = v; return d }) })),
                  ),
                  h('div', { className: 'sk-field' }, h(ColorField, { label: '背景色', value: doc.background, allowNone: false, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { d.background = v; return d }) })),
                ),
                h('div', { className: 'sk-guide' },
                  h('p', null, h('b', null, '1. 模型画：'), '直接对模型说「画一个…的草图」，桌子、椅子等会各自成为独立图层。'),
                  h('p', null, h('b', null, '2. 你手改：'), '拖动图层整体移动；拖动蓝框角点缩放、顶部圆点旋转；在左侧展开图层点选单个图形单独改。'),
                  h('p', null, h('b', null, '3. 发回模型：'), '下方点「发送给模型」，模型会收到精确清单——你改了什么、什么没改，一目了然。'),
                 h('p', null, h('b', null, '小技巧：'), '右键任意图形/图层可打开菜单（复制、粘贴、置顶、删除等）；Ctrl+C/V/X/D 对应复制、粘贴、剪切、快速副本。'),
                ),
              ),

              selectedLayer && !selectedShape && h('div', { className: 'sk-prop-card' },
                h('div', { className: 'sk-prop-title' }, `图层属性 · ${selectedLayer.name}`),
                h('div', { className: 'sk-field' },
                  h('span', { className: 'sk-field-label' }, '图层名称'),
                  h('input', {
                    className: 'sk-input', value: selectedLayer.name,
                    onFocus: pushHistory,
                    onChange: (e) => {
                      const val = e.target.value
                      updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.name = val; return d })
                    },
                  }),
                ),
                h('div', { className: 'sk-field-row' },
                  h('div', { className: 'sk-field' }, h(NumField, { label: '水平偏移 X', value: selectedLayer.x, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.x = v; return d }) })),
                  h('div', { className: 'sk-field' }, h(NumField, { label: '垂直偏移 Y', value: selectedLayer.y, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.y = v; return d }) })),
                ),
                h('div', { className: 'sk-field-row' },
                  h('div', { className: 'sk-field' }, h(NumField, { label: '水平缩放', value: selectedLayer.scaleX, step: 0.05, min: 0.05, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.scaleX = v; return d }) })),
                  h('div', { className: 'sk-field' }, h(NumField, { label: '垂直缩放', value: selectedLayer.scaleY, step: 0.05, min: 0.05, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.scaleY = v; return d }) })),
                ),
                h('div', { className: 'sk-field-row' },
                  h('div', { className: 'sk-field' }, h(NumField, { label: '旋转角度(°)', value: selectedLayer.rotation, step: 5, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.rotation = v; return d }) })),
                  h('div', { className: 'sk-field' }, h(NumField, { label: '不透明度', value: selectedLayer.opacity, step: 0.1, min: 0.05, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); if (l) l.opacity = clamp(v, 0.05, 1); return d }) })),
                ),
                h('div', { className: 'sk-btn-row' },
                  h('button', { type: 'button', className: 'sk-btn sk-btn-sm', onClick: () => resetLayerTransform(selectedLayer.id) }, '还原图层变换'),
                  selectedLayer.shapes.length > 0 && h('button', {
                    type: 'button', className: 'sk-btn sk-btn-sm',
                    onClick: () => { setSelectScope('shape'); setSelected({ layerId: selectedLayer.id, shapeId: selectedLayer.shapes[0].id }) },
                  }, '编辑首个图形'),
                ),
                h('div', { className: 'sk-sub-label' }, `内部图形（${selectedLayer.shapes.length}）— 点击单独编辑：`),
                h('div', { className: 'sk-quick-shapes' },
                  selectedLayer.shapes.map((s) => h('button', {
                    key: s.id, type: 'button', className: 'sk-chip',
                    onClick: () => { setSelectScope('shape'); setSelected({ layerId: selectedLayer.id, shapeId: s.id }) },
                  }, `${shapeLabel(s)} (${s.id.slice(-4)})`)),
                ),
              ),

              selectedLayer && selectedShape && h('div', { className: 'sk-prop-card' },
                h('div', { className: 'sk-prop-title' },
                  h('span', null, `图形属性 · ${TYPE_SHORT[selectedShape.type] || selectedShape.type}`),
                  h('button', { type: 'button', className: 'sk-mini-btn', onClick: () => setSelected({ layerId: selectedLayer.id, shapeId: null }) }, '返回图层'),
                ),
                h('div', { className: 'sk-muted-id' }, `所属图层：${selectedLayer.name} · id: ${selectedShape.id}`),
                h('div', { className: 'sk-field-row' },
                  h('div', { className: 'sk-field' }, h(NumField, { label: '位移 Δx', value: selectedShape.dx || 0, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); const s = l?.shapes.find((y) => y.id === selectedShape.id); if (s) s.dx = v; return d }) })),
                  h('div', { className: 'sk-field' }, h(NumField, { label: '位移 Δy', value: selectedShape.dy || 0, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); const s = l?.shapes.find((y) => y.id === selectedShape.id); if (s) s.dy = v; return d }) })),
                ),
                h('div', { className: 'sk-field-row' },
                  h('div', { className: 'sk-field' }, h(NumField, { label: '自身缩放 X', value: selectedShape.scaleX ?? 1, step: 0.05, min: 0.05, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); const s = l?.shapes.find((y) => y.id === selectedShape.id); if (s) s.scaleX = v; return d }) })),
                  h('div', { className: 'sk-field' }, h(NumField, { label: '自身缩放 Y', value: selectedShape.scaleY ?? 1, step: 0.05, min: 0.05, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); const s = l?.shapes.find((y) => y.id === selectedShape.id); if (s) s.scaleY = v; return d }) })),
                ),
                h('div', { className: 'sk-field-row' },
                  h('div', { className: 'sk-field' }, h(NumField, { label: '自转角度(°)', value: selectedShape.rotate || 0, step: 5, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); const s = l?.shapes.find((y) => y.id === selectedShape.id); if (s) s.rotate = v; return d }) })),
                  h('div', { className: 'sk-field' }, h(NumField, { label: '不透明度', value: selectedShape.opacity ?? 1, step: 0.1, min: 0.05, onFocusStart: pushHistory, onChange: (v) => updateDoc((d) => { const l = d.layers.find((x) => x.id === selectedLayer.id); const s = l?.shapes.find((y) => y.id === selectedShape.id); if (s) s.opacity = clamp(v, 0.05, 1); return d }) })),
                ),

                // 类型专属几何属性微调
                selectedShape.type === 'rect' && h(React.Fragment, null,
                  h('div', { className: 'sk-field-row' },
                    h('div', { className: 'sk-field' }, h(NumField, { label: '宽', value: selectedShape.width, min: 1, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'width', v) })),
                    h('div', { className: 'sk-field' }, h(NumField, { label: '高', value: selectedShape.height, min: 1, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'height', v) })),
                  ),
                ),
                (selectedShape.type === 'circle' || selectedShape.type === 'ellipse') && h('div', { className: 'sk-field-row' },
                  selectedShape.type === 'circle'
                    ? h('div', { className: 'sk-field' }, h(NumField, { label: '半径 r', value: selectedShape.r, min: 1, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'r', v) }))
                    : h(React.Fragment, null,
                      h('div', { className: 'sk-field' }, h(NumField, { label: 'rx', value: selectedShape.rx, min: 1, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'rx', v) })),
                      h('div', { className: 'sk-field' }, h(NumField, { label: 'ry', value: selectedShape.ry, min: 1, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'ry', v) })),
                    ),
                ),
                selectedShape.type === 'text' && h('div', { className: 'sk-field' },
                  h('span', { className: 'sk-field-label' }, '文字内容'),
                  h('input', { className: 'sk-input', value: selectedShape.text, onFocus: pushHistory, onChange: (e) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'text', e.target.value) }),
                ),
                selectedShape.type === 'text' && h('div', { className: 'sk-field' }, h(NumField, { label: '字号', value: selectedShape.fontSize || 18, min: 8, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'fontSize', v) })),

                h(ColorField, { label: '填充色 (fill)', value: selectedShape.fill, allowNone: true, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'fill', v) }),
                h(ColorField, { label: '描边色 (stroke)', value: selectedShape.stroke, allowNone: true, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'stroke', v) }),
                h('div', { className: 'sk-field' }, h(NumField, { label: '描边宽度', value: selectedShape.strokeWidth ?? 2, step: 0.5, min: 0, onFocusStart: pushHistory, onChange: (v) => updateShapeGeom(selectedLayer.id, selectedShape.id, 'strokeWidth', v) })),

                h('div', { className: 'sk-field sk-order-box' },
                  h('div', { className: 'sk-order-head' },
                    h('span', { className: 'sk-field-label' }, '图层内堆叠顺序'),
                    h('span', { className: 'sk-order-pos' }, `第 ${selectedLayer.shapes.findIndex((x) => x.id === selectedShape.id) + 1} / ${selectedLayer.shapes.length} 层（数字大在上层）`),
                  ),
                  selectedLayer.shapes.length > 1
                    ? h('div', { className: 'sk-btn-row' },
                        (() => {
                          const oi = selectedLayer.shapes.findIndex((x) => x.id === selectedShape.id)
                          const ln = selectedLayer.shapes.length - 1
                          return [
                            h('button', { key: 'up', type: 'button', className: 'sk-btn sk-btn-sm', disabled: oi >= ln, onClick: () => moveShapeOrder(selectedLayer.id, selectedShape.id, 'up'), title: '向上移一层（快捷键 ]）' }, '↑ 上移'),
                            h('button', { key: 'down', type: 'button', className: 'sk-btn sk-btn-sm', disabled: oi <= 0, onClick: () => moveShapeOrder(selectedLayer.id, selectedShape.id, 'down'), title: '向下移一层（快捷键 [）' }, '↓ 下移'),
                            h('button', { key: 'top', type: 'button', className: 'sk-btn sk-btn-sm', disabled: oi >= ln, onClick: () => moveShapeOrder(selectedLayer.id, selectedShape.id, 'top') }, '置顶'),
                            h('button', { key: 'bottom', type: 'button', className: 'sk-btn sk-btn-sm', disabled: oi <= 0, onClick: () => moveShapeOrder(selectedLayer.id, selectedShape.id, 'bottom') }, '置底'),
                          ]
                        })(),
                      )
                    : h('div', { className: 'sk-hint-sm' }, '本图层只有 1 个图形，无需调整堆叠'),
                ),

                h('div', { className: 'sk-btn-row' },
                  h('button', { type: 'button', className: 'sk-btn sk-btn-sm', onClick: () => resetShapeTransform(selectedLayer.id, selectedShape.id) }, '还原位置缩放'),
                  h('button', { type: 'button', className: 'sk-btn sk-btn-sm danger', onClick: deleteSelectedShape }, '删除图形'),
                ),
              ),
            ),

            // 固定在右栏底部的“回传给模型”卡片
            h('div', { className: 'sk-send-card' },
              h('div', { className: 'sk-send-head' },
                h('span', null, diff.isEmpty ? '✅ 与模型上次看到的一致' : `🔔 ${diff.counts?.changedSections || 0} 组未发送改动`),
              ),
              !diff.isEmpty && h('div', { className: 'sk-diff-preview' },
                (diff.text || '').split('\n').slice(0, 8).join('\n'),
                (diff.text || '').split('\n').length > 8 ? `\n…（发送时会包含全部完整清单）` : '',
              ),
              h('textarea', {
                className: 'sk-textarea', rows: 2, value: note,
                placeholder: '给模型捎句话（可选），例如：椅子再往桌边靠拢一点',
                onChange: (e) => setNote(e.target.value),
              }),
              h('button', { type: 'button', className: 'sk-btn sk-btn-sk-primary sk-send-btn', disabled: !!blocked || sending || !sessionId || !doc || !agentOnline, onClick: sendToModel },
                sending ? '正在发送…' : !agentOnline ? '会话未在线（请先打开会话）' : '📤 发送修改给模型',
              ),
              sendFeedback && h('div', { className: `sk-send-feedback ${sendFeedback.kind}` }, sendFeedback.text),
              h('div', { className: 'sk-send-foot' }, '模型将收到精确 Diff 和最新 JSON，未改部分不会被误改。'),
            ),
          ),
        ),

        // 画板右键菜单（限制在画板面板内，靠近边缘自动翻转）
        ctxMenu && ctxItems.length > 0 && h('div', {
          ref: ctxMenuRef,
          className: 'sk-ctxmenu',
          style: { left: ctxMenu.x, top: ctxMenuY, width: ctxMenu.menuW },
          role: 'menu',
          onContextMenu: (e) => e.preventDefault(),
        },
          ctxItems.map((item, i) => item.divider
            ? h('div', { key: `d${i}`, className: 'sk-ctx-sep' })
            : h('button', {
                key: i, type: 'button',
                className: `sk-ctx-item ${item.danger ? 'danger' : ''}`,
                disabled: !!item.disabled,
                onClick: (e) => { e.stopPropagation(); setCtxMenu(null); item.onClick() },
              },
                h('span', { className: 'sk-ctx-label' }, item.label),
                item.shortcut ? h('span', { className: 'sk-ctx-key' }, item.shortcut) : null,
              )),
        ),

        // 导出给豆包/复制 SVG 代码后的说明弹窗（限制在画板面板内）
        guideModal && h('div', {
          className: 'sk-modal-mask',
          onClick: (e) => { if (e.target === e.currentTarget) setGuideModal(null) },
        },
          h('div', { className: 'sk-modal', role: 'dialog', 'aria-label': '导出结果与使用说明' },
            h('div', { className: 'sk-modal-title' },
              h('span', null, guideModal.isSvg ? 'SVG 源码已准备好' : '豆包 / Seedream 细化材料已准备好'),
              h('button', { type: 'button', className: 'sk-mini-btn', onClick: () => setGuideModal(null) }, '关闭'),
            ),
            !guideModal.isSvg && h('div', { className: 'sk-guide-steps' },
              h('p', null, h('b', null, `1. 图片已下载：`), `请到浏览器下载目录找到 ${guideModal.fileName}，上传到豆包对话（直接拖进去或点图片上传）。`),
              h('p', null, h('b', null, '2. 说明文字：'), guideModal.copied ? '下方这段「物体含义说明」已自动复制到你的剪贴板，在豆包输入框 Ctrl+V 粘贴即可；也可以手动复制下面的文本。' : '浏览器未允许自动写剪贴板，请点击下方「复制说明文字」或全选文本复制。'),
              h('p', null, h('b', null, '3. 发送给豆包：'), '直接发送，让豆包按说明调用 Seedream 以这张 PNG 作为参考图做图生图细化。'),
            ),
            guideModal.isSvg && h('div', { className: 'sk-guide-steps' },
              guideModal.copied
                ? h('p', null, 'SVG XML 源码已复制到剪贴板，可直接 Ctrl+V 粘贴给支持文本分析的模型。')
                : h('p', null, '未自动写入剪贴板，请全选下方代码手动复制。'),
              h('p', { className: 'sk-muted-id' }, '小提示：Seedream 图生图细化认的是位图参考图，优先用「导出豆包细化包」导出的 PNG 效果更好。'),
            ),
            h('textarea', { className: 'sk-textarea sk-modal-text', readOnly: true, rows: 9, value: guideModal.text, onFocus: (e) => e.target.select() }),
            h('div', { className: 'sk-btn-row', style: { justifyContent: 'flex-end' } },
              h('button', { type: 'button', className: 'sk-btn', onClick: () => setGuideModal(null) }, '关闭'),
              h('button', {
                type: 'button', className: 'sk-btn sk-btn-sk-primary',
                onClick: async () => {
                  const ok = await copyTextToClipboard(guideModal.text)
                  setGuideModal({ ...guideModal, copied: ok })
                  if (ok) showToast('已复制到剪贴板', 'success')
                },
              }, guideModal.copied ? '✓ 已复制（再复制一次）' : (guideModal.isSvg ? '复制 SVG 代码' : '复制说明文字')),
            ),
          ),
        ),
      )
    }

    const ctxRef = { layout: null }

    // 切换主面板：优先走 layout 服务，缺失时回退点击侧边栏原生对应按钮，保证入口永远可用
    function openPanelById(panelId) {
      const layout = ctxRef.layout
      if (layout && typeof layout.selectPanel === 'function') {
        try { layout.selectPanel(panelId); return true } catch { /* fallback */ }
      }
      try {
        if (panelId === null) {
          const candidates = [...document.querySelectorAll('button, [role="button"]')]
          const back = candidates.find((b) => !b.closest('.sk-root') && /会话面板|对话/.test(b.getAttribute('aria-label') || b.textContent || '') && b.offsetParent !== null)
          if (back) { back.click(); return true }
        } else {
          const candidates = [...document.querySelectorAll('button, [role="button"]')]
          const sideBtn = candidates.find((b) =>
            !b.classList.contains('sk-header-btn') &&
            !b.closest('.sk-root') &&
            (b.getAttribute('aria-label') === '画板' || (b.textContent || '').trim() === '画板' || (b.getAttribute('title') || '').includes('画板')) &&
            b.offsetParent !== null,
          )
          if (sideBtn) { sideBtn.click(); return true }
        }
      } catch { /* ignore */ }
      return false
    }

    function HeaderButton(props) {
      // 注意：不在 useEffect 里写 shared.sessionId，避免多个保留会话的后台按钮互相覆盖全局绑定；
      // 只在用户实际点击时显式指定目标会话。
      const onClick = () => {
        const sid = props?.sessionId || props?.session?.id
        if (sid) shared.requestSession(sid)
        openPanelById(PANEL_KEY)
      }
      return h('button', {
        type: 'button',
        className: 'sk-header-btn',
        onClick,
        title: '打开矢量草图画板：查看模型画的图层，手动修改后一键发回给模型',
      },
        h('style', null, `.sk-header-btn{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 10px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));background:var(--dsw-alias-bg-layer-1,transparent);color:var(--dsw-alias-label-primary,inherit);font-size:12px;cursor:pointer;white-space:nowrap}.sk-header-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));border-color:var(--dsw-alias-brand-primary,#247bbf)}`),
        h('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, 'aria-hidden': true },
          h('path', { d: 'M12 3 3 8l9 5 9-5-9-5Z' }),
          h('path', { d: 'm3 13 9 5 9-5' }),
          h('path', { d: 'm3 17.5 9 5 9-5', opacity: 0.6 }),
        ),
        h('span', null, '画板'),
      )
    }

    function PanelIcon({ size = 20, active }) {
      return h('svg', {
        width: size || 20, height: size || 20, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round',
        style: { display: 'block', color: active ? 'var(--dsw-alias-brand-primary, #247bbf)' : 'inherit' },
        'aria-hidden': true,
      },
        h('path', { d: 'M12 3 3 8l9 5 9-5-9-5Z' }),
        h('path', { d: 'm3 13 9 5 9-5' }),
        h('path', { d: 'm3 17.5 9 5 9-5', opacity: 0.55 }),
      )
    }

    const STYLES = `
.sk-root{position:relative;display:flex;flex-direction:column;height:100%;width:100%;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#222);font-size:12px;font-family:inherit;overflow:hidden}
.sk-root *{box-sizing:border-box}
.sk-topbar{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 14px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-1,#fff);flex-wrap:wrap}
.sk-topbar-left,.sk-topbar-right{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sk-brand{display:flex;align-items:center;gap:7px;font-weight:600;font-size:13px}
.sk-brand-dot{width:9px;height:9px;border-radius:50%;background:var(--dsw-alias-brand-primary,#247bbf);display:inline-block}
.sk-session-select{max-width:230px;height:30px}
.sk-status-pill{display:inline-flex;align-items:center;gap:6px;padding:4px 10px;border-radius:999px;font-size:11px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-secondary,#666)}
.sk-status-pill .sk-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-state-success-primary,#2da44e)}
.sk-status-pill.dirty .sk-dot{background:var(--dsw-alias-state-warn-primary,#d97706)}
.sk-status-pill.dirty{color:var(--dsw-alias-label-primary,#222)}
.sk-status-pill.running .sk-dot{animation:sk-pulse 1.2s infinite;background:var(--dsw-alias-brand-primary,#247bbf)}
@keyframes sk-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(1.35)}}
.sk-body{flex:1 1 0;display:flex;min-height:0;height:100%;overflow:hidden}
.sk-leftbar{width:264px;flex-shrink:0;height:100%;max-height:100%;overflow:hidden;border-right:none;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;min-height:0}
.sk-rightbar{width:296px;flex-shrink:0;height:100%;max-height:100%;overflow:hidden;border-left:none;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;min-height:0}
.sk-right-scroll{flex:1 1 0;min-height:0;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:10px}
.sk-section{padding:10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.16));flex-shrink:0}
.sk-add-section.collapsed{padding:8px 10px}
.sk-collapsible-head{cursor:pointer;user-select:none;justify-content:flex-start;gap:8px}
.sk-collapsible-head:hover{color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-collapsible-head.no-margin{margin-bottom:0}
.sk-section-head{display:flex;align-items:center;justify-content:space-between;font-weight:600;margin-bottom:8px;font-size:12px}
.sk-hint-sm{font-weight:400;font-size:10px;color:var(--dsw-alias-label-secondary,#888)}
.sk-hint-block{font-size:10px;color:var(--dsw-alias-label-secondary,#888);padding:0 10px 8px;line-height:1.4;flex-shrink:0}
.sk-layers-section{flex:1 1 0;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:10px 0;border-bottom:none}
.sk-layers-section .sk-section-head{padding:0 10px;gap:6px;flex-wrap:nowrap}
.sk-layer-count-label{white-space:nowrap;flex-shrink:0}
.sk-layer-head-btns{display:flex;gap:4px;flex-shrink:0}
.sk-layer-list{flex:1 1 0;min-height:0;overflow-y:auto;overflow-x:hidden;padding:0 8px 20px;display:flex;flex-direction:column;gap:5px;overscroll-behavior:contain}
.sk-scrollable{scrollbar-width:thin;scrollbar-color:color-mix(in srgb,var(--dsw-alias-label-secondary,#999) 35%,transparent) transparent}
.sk-scrollable::-webkit-scrollbar{width:8px;height:8px}
.sk-scrollable::-webkit-scrollbar-track{background:transparent}
.sk-scrollable::-webkit-scrollbar-thumb{background:color-mix(in srgb,var(--dsw-alias-label-secondary,#999) 32%,transparent);border-radius:4px;border:2px solid transparent;background-clip:padding-box}
.sk-scrollable::-webkit-scrollbar-thumb:hover{background:var(--dsw-alias-brand-primary,#247bbf);background-clip:padding-box}
.sk-resizer{width:6px;flex-shrink:0;cursor:col-resize;background:var(--dsw-alias-border-l1,rgba(128,128,128,.16));transition:background .15s;touch-action:none;position:relative;z-index:5}
.sk-resizer:hover,.sk-resizer:active{background:var(--dsw-alias-brand-primary,#247bbf)}
.sk-layer-card{border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.18));border-radius:7px;background:var(--dsw-alias-bg-base,#fff);overflow:hidden;flex-shrink:0}
.sk-layer-card.selected{border-color:var(--dsw-alias-brand-primary,#247bbf);box-shadow:0 0 0 1px var(--dsw-alias-brand-primary,#247bbf) inset}
.sk-layer-card.hidden-layer{opacity:.62}
.sk-layer-row{display:flex;align-items:center;gap:4px;padding:5px 6px;cursor:pointer;min-width:0}
.sk-layer-row:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.06))}
.sk-layer-name{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:500;font-size:12px}
.sk-layer-name-input{height:24px;font-size:12px;padding:0 4px;flex:1;min-width:0}
.sk-badge{font-size:10px;padding:1px 6px;border-radius:9px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.1));color:var(--dsw-alias-label-secondary,#777);flex-shrink:0}
.sk-layer-tools{display:flex;gap:4px;padding:4px 8px 6px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.15));flex-wrap:wrap}
.sk-shape-sublist{padding:2px 6px 5px 20px;display:flex;flex-direction:column;gap:1px;max-height:220px;overflow-y:auto;overscroll-behavior:contain}
.sk-shape-subitem{display:flex;align-items:center;gap:6px;padding:3px 6px;border-radius:5px;cursor:pointer;font-size:11px;color:var(--dsw-alias-label-secondary,#666)}
.sk-shape-subitem:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.sk-shape-subitem.selected{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 14%,transparent);color:var(--dsw-alias-label-primary,#111)}
.sk-mini-swatch{width:9px;height:9px;border-radius:2px;border:1px solid rgba(0,0,0,.18);flex-shrink:0}
.sk-shape-subname{flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sk-shape-id{font-size:10px;opacity:.55}
.sk-shape-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:5px;margin-top:6px}
.sk-shape-btn{padding:6px 2px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));border-radius:6px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font-size:11px;cursor:pointer}
.sk-shape-btn:hover{border-color:var(--dsw-alias-brand-primary,#247bbf);color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-center{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--dsw-specific-sidebar-fill,var(--dsw-alias-bg-layer-2,#f2f4f7))}
.sk-toolbar{display:flex;align-items:center;gap:4px;padding:6px 10px;border-bottom:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-1,#fff);flex-wrap:wrap}
.sk-tool-btn{border:1px solid transparent;background:transparent;color:inherit;padding:4px 8px;border-radius:6px;font-size:11px;cursor:pointer;min-height:26px}
.sk-tool-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.sk-tool-btn.active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 15%,transparent);color:var(--dsw-alias-brand-primary,#247bbf);border-color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-tool-btn:disabled{opacity:.35;cursor:default}
.sk-zoom-label{min-width:46px;text-align:center;font-variant-numeric:tabular-nums}
.sk-divider{width:1px;height:18px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.25));margin:0 4px}
.sk-flex-spacer{flex:1}
.sk-stage{flex:1;position:relative;min-height:0;overflow:hidden}
.sk-stage-placeholder{display:flex;align-items:center;justify-content:center;height:100%;color:var(--dsw-alias-label-secondary,#888)}
.sk-stage-hint{position:absolute;left:10px;bottom:8px;font-size:10px;color:var(--dsw-alias-label-secondary,#777);background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 85%,transparent);padding:3px 8px;border-radius:6px;pointer-events:none}
.sk-toast{position:absolute;top:14px;left:50%;transform:translateX(-50%);padding:8px 16px;border-radius:8px;font-size:12px;box-shadow:0 4px 20px rgba(0,0,0,.14);background:var(--dsw-alias-bg-overlay,#fff);color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));z-index:20;max-width:80%;line-height:1.5}
.sk-toast.success{border-color:var(--dsw-alias-state-success-primary,#2da44e)}
.sk-toast.error{border-color:var(--dsw-alias-state-error-primary,#d1242f)}
.sk-btn{display:inline-flex;align-items:center;justify-content:center;gap:5px;height:30px;padding:0 12px;border-radius:7px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.sk-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.sk-btn:disabled{opacity:.45;cursor:default}
.sk-btn-primary,.sk-btn-sk-primary{background:#247bbf;border-color:#247bbf;color:#fff}
.sk-btn-primary:hover,.sk-btn-sk-primary:hover{filter:brightness(1.06);background:#2b86cc;color:#fff}
.sk-btn-sk-primary:disabled{opacity:.5;cursor:default}
.sk-btn-ghost{border-color:transparent;background:transparent}
.sk-btn-sm{height:27px;font-size:11px;padding:0 9px}
.sk-btn.danger,.sk-mini-btn.danger{color:var(--dsw-alias-state-error-primary,#d1242f)}
.sk-mini-btn{padding:2px 7px;border-radius:5px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-secondary,#666);font-size:10px;cursor:pointer;line-height:1.4}
.sk-mini-btn:hover{border-color:var(--dsw-alias-brand-primary,#247bbf);color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-mini-btn.active{background:color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 14%,transparent);color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-mini-btn:disabled{opacity:.4;cursor:default}
.sk-icon-btn{border:none;background:transparent;color:inherit;cursor:pointer;padding:3px 5px;border-radius:4px;font-size:12px;line-height:1;flex-shrink:0}
.sk-icon-btn:hover{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.12))}
.sk-prop-card{padding:10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-base,#fff);display:flex;flex-direction:column;gap:8px}
.sk-prop-title{font-weight:600;font-size:12px;display:flex;align-items:center;justify-content:space-between}
.sk-muted-id{font-size:10px;color:var(--dsw-alias-label-secondary,#888);word-break:break-all}
.sk-field{display:flex;flex-direction:column;gap:3px;min-width:0;flex:1}
.sk-field-row{display:flex;gap:8px}
.sk-field-label{font-size:11px;color:var(--dsw-alias-label-secondary,#777)}
.sk-input{height:28px;padding:0 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#222);font-size:12px;width:100%;outline:none}
.sk-input:focus{border-color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-color-row{display:flex;align-items:center;gap:5px}
.sk-color-swatch{width:28px;height:28px;padding:2px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));border-radius:6px;background:transparent;cursor:pointer;flex-shrink:0}
.sk-color-text{flex:1;font-size:11px}
.sk-sub-label{font-size:11px;color:var(--dsw-alias-label-secondary,#777);margin-top:4px}
.sk-quick-shapes{display:flex;flex-wrap:wrap;gap:4px}
.sk-chip{font-size:10px;padding:3px 7px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.2));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;cursor:pointer}
.sk-chip:hover{border-color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-btn-row{display:flex;gap:6px;flex-wrap:wrap}
.sk-guide p{margin:4px 0;font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary,#666)}
.sk-send-card{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.25));padding:10px;background:var(--dsw-alias-bg-layer-1,#fff);display:flex;flex-direction:column;gap:7px;flex-shrink:0}
.sk-send-head{font-weight:600;font-size:12px}
.sk-diff-preview{font-size:10px;line-height:1.45;white-space:pre-wrap;max-height:120px;overflow-y:auto;padding:6px 7px;border-radius:6px;background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-secondary,#555);font-family:inherit;overflow-wrap:anywhere;word-break:break-word}
.sk-textarea{resize:none;padding:6px 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.28));background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#222);font-size:11px;font-family:inherit;line-height:1.45;outline:none}
.sk-textarea:focus{border-color:var(--dsw-alias-brand-primary,#247bbf)}
.sk-send-btn{height:36px;font-size:13px;font-weight:600;width:100%}
.sk-send-foot{font-size:10px;color:var(--dsw-alias-label-secondary,#888);text-align:center}
.sk-empty{padding:12px 10px;font-size:11px;color:var(--dsw-alias-label-secondary,#888);line-height:1.5}
.sk-binding-label{font-size:11px;color:var(--dsw-alias-label-secondary,#777);max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sk-zoom-group{display:inline-flex;gap:4px;align-items:center;flex-shrink:0}
.sk-shape-btn:disabled{opacity:.45;cursor:not-allowed}
.sk-send-feedback{font-size:11px;line-height:1.45;padding:6px 8px;border-radius:6px;word-break:break-word;overflow-wrap:anywhere}
.sk-send-feedback.info{background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08));color:var(--dsw-alias-label-secondary,#555)}
.sk-send-feedback.success{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#2da44e) 12%,transparent);color:var(--dsw-alias-state-success-primary,#2da44e)}
.sk-send-feedback.error{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#d1242f) 12%,transparent);color:var(--dsw-alias-state-error-primary,#d1242f)}
.sk-btn-doubao{border-color:var(--dsw-alias-brand-primary,#247bbf);color:var(--dsw-alias-brand-primary,#247bbf);background:color-mix(in srgb,var(--dsw-alias-brand-primary,#247bbf) 8%,var(--dsw-alias-bg-layer-1,#fff));font-weight:600}
.sk-modal-mask{position:absolute;inset:0;background:rgba(15,23,42,0.28);display:flex;align-items:center;justify-content:center;z-index:50;padding:20px}
.sk-modal{width:min(580px,92%);max-height:88%;overflow-y:auto;background:var(--dsw-alias-bg-overlay,var(--dsw-alias-bg-layer-1,#fff));color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));border-radius:12px;box-shadow:0 16px 48px rgba(0,0,0,.22);padding:16px;display:flex;flex-direction:column;gap:10px}
.sk-modal-title{display:flex;align-items:center;justify-content:space-between;font-size:14px;font-weight:600}
.sk-guide-steps p{margin:4px 0;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-primary,#333)}
.sk-modal-text{max-height:240px;overflow-y:auto;font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:11px}
.sk-export-menu{position:relative}
.sk-export-dropdown{position:absolute;top:calc(100% + 5px);right:0;min-width:248px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.3));border-radius:9px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:5px;display:flex;flex-direction:column;gap:2px;z-index:40}
.sk-export-item{display:flex;flex-direction:column;align-items:flex-start;gap:3px;text-align:left;padding:8px 10px;border:none;border-radius:6px;background:transparent;color:inherit;cursor:pointer;font-family:inherit}
.sk-export-item:hover{background:rgba(128,128,128,.12)}
.sk-export-item:disabled{opacity:.5;cursor:default}
.sk-export-item-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#222)}
.sk-export-item-desc{font-size:10px;line-height:1.4;color:var(--dsw-alias-label-secondary,#888)}
.sk-btn.active-export{border-color:#247bbf;color:#247bbf}
.sk-shape-btn.active{background:rgba(36,123,191,.15);color:#247bbf;border-color:#247bbf;font-weight:600}
.sk-brush-bar{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:6px 8px;background:rgba(128,128,128,.07);border-radius:6px}
.sk-brush-bar.compact{padding:2px 6px;gap:4px}
.sk-brush-color-label{display:inline-flex;align-items:center;gap:4px;font-size:11px;cursor:pointer}
.sk-brush-presets{display:flex;gap:4px;align-items:center}
.sk-color-dot{width:15px;height:15px;border-radius:50%;border:2px solid rgba(255,255,255,.8);box-shadow:0 0 0 1px rgba(128,128,128,.4);cursor:pointer;padding:0}
.sk-color-dot.active{box-shadow:0 0 0 2px #247bbf}
.sk-brush-size-label{font-size:11px;min-width:32px;color:var(--dsw-alias-label-secondary,#777)}
.sk-brush-range{width:76px;cursor:pointer}
.sk-brush-bar.compact .sk-brush-range{width:56px}
.sk-brush-panel-wrap{margin-top:6px;display:flex;flex-direction:column;gap:4px}
.sk-brush-tip{font-size:10px;line-height:1.45;color:var(--dsw-alias-label-secondary,#888)}
.sk-brush-inline-hint{font-size:10px;color:#247bbf;padding:3px 6px;border-radius:5px;background:rgba(36,123,191,.1);white-space:nowrap}
.sk-sublist-tip{font-size:9px;color:var(--dsw-alias-label-secondary,#888);padding:2px 6px 4px;line-height:1.35}
.sk-shape-subwrap{display:flex;flex-direction:column;gap:2px}
.sk-shape-tools{display:flex;gap:4px;flex-wrap:wrap;padding:1px 6px 4px 24px}
.sk-order-box{padding-top:2px;border-top:1px dashed var(--dsw-alias-border-l1,rgba(128,128,128,.2))}
.sk-order-head{display:flex;flex-direction:column;gap:2px;margin-bottom:4px}
.sk-order-pos{font-size:10px;color:var(--dsw-alias-label-secondary,#888)}
.sk-ctxmenu{position:absolute;z-index:60;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#222);border:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,.32));border-radius:9px;box-shadow:0 10px 32px rgba(0,0,0,.22);padding:5px;display:flex;flex-direction:column;gap:1px;max-height:calc(100% - 12px);overflow-y:auto}
.sk-ctx-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:6px 10px;border:none;border-radius:5px;background:transparent;color:var(--dsw-alias-label-primary,#222);font-size:12px;cursor:pointer;text-align:left;font-family:inherit;white-space:nowrap}
.sk-ctx-item:hover:not(:disabled){background:rgba(36,123,191,.13);color:#247bbf}
.sk-ctx-item:disabled{opacity:.4;cursor:default}
.sk-ctx-item.danger{color:#d1242f}
.sk-ctx-item.danger:hover:not(:disabled){background:rgba(209,36,47,.12);color:#d1242f}
.sk-ctx-label{overflow:hidden;text-overflow:ellipsis;max-width:155px}
.sk-ctx-key{font-size:10px;color:var(--dsw-alias-label-secondary,#888);flex-shrink:0}
.sk-ctx-sep{height:1px;background:var(--dsw-alias-border-l1,rgba(128,128,128,.22));margin:3px 6px}
`

    return {
      inject: ['slots', 'layout'],
      apply(ctx) {
        ctxRef.layout = ctx.get('layout') || ctx.layout || (ctx.root && ctx.root.get && ctx.root.get('layout')) || null
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: PANEL_KEY, label: () => '画板',
        }, SketchPanel))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: PANEL_KEY, order: 28, label: () => '画板',
        }, PanelIcon))
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities', id: 'sketch-open-button', order: 20, label: () => '画板',
        }, HeaderButton))
      },
    }
  },
})
