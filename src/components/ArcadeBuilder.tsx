import { useEffect, useMemo, useRef, useState } from 'react'
import { audio } from '../audio'
import { ARCADE_PART_IDS, ARCADE_PART_INFO, GRID_H, GRID_W, LOOT_PRESETS, partDef } from '../game/data'
import { bump, saveGame, sim, useActiveGame } from '../game/store'
import type { PartInst } from '../game/types'
import { canPlace, components, engineClearanceOk, engineClearanceViolations, momentOfInertia, partAt, touchesParts, vesselStats } from '../game/vessel'
import { getLocalMpDesign, sendMpCommand, setLocalMpDesign, useMultiplayer } from '../flight/mpClient'
import { ARCADE_TORQUE, RCS_TORQUE } from '../flight/physics'
import { launchDesign, validateDesign } from '../flight/world'
import { drawMounts, drawPart } from '../render/partArt'
import PartIcon from './PartIcon'

/**
 * Sade arcade montaj ekranı.
 * - Paletten parçayı tutup ızgaraya sürükle; yerleşik parçayı tutup taşı.
 * - Parçayı çöp kutusuna sürükle ya da sağ tıkla / Delete ile sil (mobilde de sürükle-sil çalışır).
 * - Parçalar yalnızca gemiye değerek eklenebilir; gövdeden kopan parça kırmızı görünür, gemi fırlatılamaz.
 * - Sağdaki panel parçaların oyundaki etkisini (hız, dönüş, enerji, kargo, ateş gücü) sade sayılarla gösterir.
 */

/** Montaj alanı (ızgara karesi). Genel GRID içinde ortalanmış bir pencere. */
const AW = 14
const AH = 18
const OX = Math.floor((GRID_W - AW) / 2)
const OY = GRID_H - AH - 1

const fmt = (n: number) => Math.round(n).toLocaleString('tr-TR')
const GROUPS = ['Gövde', 'Hareket', 'Savunma', 'Silah'] as const

interface Props {
  onBack: () => void
  onFly: () => void
}

interface Drag {
  def: string
  /** yerleşik bir parça taşınıyorsa, bırakılamazsa geri dönülecek tasarım */
  original: PartInst[] | null
  px: number
  py: number
}

/** Tasarımı montaj alanının ortasına, motor tarafı aşağıda kalacak şekilde taşır. */
function fitToArea(design: PartInst[]): PartInst[] {
  if (!design.length) return design
  let x0 = Infinity
  let x1 = -Infinity
  let y0 = Infinity
  let y1 = -Infinity
  for (const p of design) {
    const d = partDef(p.def)
    x0 = Math.min(x0, p.x)
    x1 = Math.max(x1, p.x + d.w)
    y0 = Math.min(y0, p.y)
    y1 = Math.max(y1, p.y + d.h)
  }
  const dx = OX + Math.round((AW - (x1 - x0)) / 2) - x0
  const dy = OY + Math.max(0, Math.round((AH - (y1 - y0)) / 2)) - y0
  if (!dx && !dy) return design
  return design.map((p) => ({ ...p, x: p.x + dx, y: p.y + dy }))
}

function inArea(def: string, x: number, y: number) {
  const d = partDef(def)
  return x >= OX && y >= OY && x + d.w <= OX + AW && y + d.h <= OY + AH
}

/** Kokpite bağlı olmayan (havada kalan) parçaların indeksleri. */
function floatingParts(design: PartInst[]): Set<number> {
  const out = new Set<number>()
  if (!design.length) return out
  const g = components(design)
  const cmd = design.findIndex((p) => partDef(p.def).kind === 'command')
  // Kokpit yoksa en büyük bileşen "gövde" sayılır.
  let main = cmd >= 0 ? g[cmd]! : -1
  if (main < 0) {
    const n = new Map<number, number>()
    for (const x of g) n.set(x, (n.get(x) ?? 0) + 1)
    main = [...n.entries()].sort((a, b) => b[1] - a[1])[0]![0]
  }
  g.forEach((x, i) => x !== main && out.add(i))
  return out
}

/** Oyundaki etkiler: ivme, 180° dönüş süresi, enerji dengesi, ateş gücü. */
function arcadeStats(design: PartInst[]) {
  const st = vesselStats(design)
  let thrust = 0
  let ecUsePerSec = 0
  const weapons: Record<string, number> = {}
  for (const p of design) {
    const d = partDef(p.def)
    if (d.kind === 'engine') thrust += d.thrust ?? 0
    if (d.weapon) {
      weapons[p.def] = (weapons[p.def] ?? 0) + 1
      if (d.weapon.ecUse) ecUsePerSec += d.weapon.ecUse / Math.max(0.05, d.weapon.cooldown)
    }
    if (d.kind === 'shield') ecUsePerSec += 2
  }
  const accel = st.mass > 0 ? thrust / st.mass : 0
  const I = design.length ? momentOfInertia(design, st) : 1
  const angAcc = Math.max(0.2, Math.min(10, (ARCADE_TORQUE + RCS_TORQUE * st.rcs) / I))
  const maxVel = Math.min(3.6, 0.8 + angAcc * 0.55)
  // Hızlan-yavaşla ile π radyan: tepe hıza ulaşamazsa 2·√(π/a), ulaşırsa π/v + v/a
  const turn = Math.sqrt(Math.PI / angAcc) * angAcc > maxVel ? Math.PI / maxVel + maxVel / angAcc : 2 * Math.sqrt(Math.PI / angAcc)
  let ecGen = 0
  for (const p of design) ecGen += partDef(p.def).ecGen ?? 0
  return { st, accel, turn, ecGen, ecUsePerSec, weapons }
}

export default function ArcadeBuilder({ onBack, onFly }: Props) {
  const gs = useActiveGame()
  const mp = useMultiplayer()
  const inMp = mp.active && mp.inMatch
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const trashRef = useRef<HTMLDivElement>(null)
  const [cell, setCell] = useState(28)
  const [drag, setDrag] = useState<Drag | null>(null)
  const [hoverCell, setHoverCell] = useState<{ x: number; y: number } | null>(null)
  const [trashHot, setTrashHot] = useState(false)
  const [mirror, setMirror] = useState(true)
  const [msg, setMsg] = useState<{ text: string; bad: boolean } | null>(null)
  const [, force] = useState(0)

  useEffect(() => {
    audio.music('build')
  }, [])

  const localMp = inMp ? getLocalMpDesign() : null
  const rawDesign = localMp ? localMp.design : gs.design
  const design = useMemo(() => fitToArea(rawDesign), [rawDesign])
  const setDesign = (next: PartInst[]) => {
    setMsg(null)
    if (inMp) setLocalMpDesign(next, {}, {})
    else {
      sim.gs.design = next
      sim.gs.designCargo = {}
      void saveGame()
      bump()
    }
    force((n) => n + 1)
  }
  // Eski (büyük ızgaralı) tasarımlar ilk açılışta montaj alanına taşınır.
  useEffect(() => {
    if (design !== rawDesign) setDesign(design)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const fit = () => setCell(Math.max(16, Math.floor(Math.min((el.clientHeight - 8) / AH, (el.clientWidth - 8) / AW))))
    fit()
    const ro = new ResizeObserver(fit)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const floating = useMemo(() => floatingParts(design), [design])
  const blocked = useMemo(() => engineClearanceViolations(design), [design])
  const info = useMemo(() => arcadeStats(design), [design])
  const cost = design.reduce((s, p) => s + partDef(p.def).cost, 0)
  const mirrorX = (x: number, w: number) => 2 * OX + AW - x - w

  /** Parçayı (simetrisiyle) koyar; geçerli değilse null. İlk parça hariç gemiye değmesi şart. */
  const tryPlace = (base: PartInst[], def: string, c: { x: number; y: number }): PartInst[] | null => {
    const d = partDef(def)
    const spots = [c]
    const mx = mirrorX(c.x, d.w)
    if (mirror && mx !== c.x) spots.push({ x: mx, y: c.y })
    let next = base
    let placed = 0
    for (const sp of spots) {
      if (!inArea(def, sp.x, sp.y) || !canPlace(next, d, sp.x, sp.y)) continue
      if (next.length > 0 && !touchesParts(next, d, sp.x, sp.y)) continue
      if (!engineClearanceOk(next, d, sp.x, sp.y)) continue
      next = [...next, { def, x: sp.x, y: sp.y }]
      placed += 1
    }
    return placed ? next : null
  }

  const cellAt = (clientX: number, clientY: number, def: string | null) => {
    const cv = canvasRef.current
    if (!cv) return null
    const r = cv.getBoundingClientRect()
    if (clientX < r.left || clientX > r.right || clientY < r.top || clientY > r.bottom) return null
    const fx = (clientX - r.left) / cell
    const fy = (clientY - r.top) / cell
    if (def) {
      const d = partDef(def)
      return { x: OX + Math.round(fx - d.w / 2), y: OY + Math.round(fy - d.h / 2) }
    }
    return { x: OX + Math.floor(fx), y: OY + Math.floor(fy) }
  }
  const overTrash = (x: number, y: number) => {
    const r = trashRef.current?.getBoundingClientRect()
    return !!r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom
  }

  /** Yerleşik parçayı (ve simetrik eşini) tasarımdan çıkarır. */
  const without = (base: PartInst[], i: number) => {
    const p = base[i]!
    let next = base.filter((_, j) => j !== i)
    if (mirror) {
      const mx = mirrorX(p.x, partDef(p.def).w)
      next = next.filter((q) => !(q.def === p.def && q.x === mx && q.y === p.y))
    }
    return next
  }

  // Sürükleme: pencere düzeyinde izlenir, böylece ızgara dışına (çöp kutusuna) bırakılabilir.
  const dragRef = useRef<Drag | null>(null)
  dragRef.current = drag
  useEffect(() => {
    if (!drag) return
    const move = (e: PointerEvent) => {
      setDrag((d) => (d ? { ...d, px: e.clientX, py: e.clientY } : d))
      setHoverCell(cellAt(e.clientX, e.clientY, dragRef.current?.def ?? null))
      setTrashHot(overTrash(e.clientX, e.clientY))
    }
    const up = (e: PointerEvent) => {
      const d = dragRef.current
      setDrag(null)
      setTrashHot(false)
      setHoverCell(null)
      if (!d) return
      if (overTrash(e.clientX, e.clientY)) {
        // Çöpe atıldı: taşınan parça zaten tasarımdan çıkarılmıştı.
        if (d.original) setMsg({ text: `${ARCADE_PART_INFO[d.def]?.name ?? d.def} silindi.`, bad: false })
        return
      }
      const c = cellAt(e.clientX, e.clientY, d.def)
      const base = inMp ? (getLocalMpDesign()?.design ?? []) : sim.gs.design
      const next = c ? tryPlace(base, d.def, c) : null
      if (next) setDesign(next)
      else if (d.original) setDesign(d.original)
      else if (c) setMsg({ text: 'Parça buraya konamaz: gemiye değmeli, boş bir yere gelmeli ve motorların yanında/altında olmamalı.', bad: true })
    }
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        const d = dragRef.current
        setDrag(null)
        if (d?.original) setDesign(d.original)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('keydown', key)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag !== null, mirror, cell])

  // Delete / Backspace: imlecin üstündeki parçayı sil.
  const hoverRef = useRef<{ x: number; y: number } | null>(null)
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if ((e.key === 'Delete' || e.key === 'Backspace') && hoverRef.current && !dragRef.current) {
        const i = partAt(design, hoverRef.current.x, hoverRef.current.y)
        if (i >= 0) setDesign(without(design, i))
      }
    }
    window.addEventListener('keydown', key)
    return () => window.removeEventListener('keydown', key)
  })

  // Izgara çizimi
  useEffect(() => {
    const cv = canvasRef.current
    if (!cv) return
    const dpr = window.devicePixelRatio || 1
    const W = AW * cell
    const H = AH * cell
    cv.width = W * dpr
    cv.height = H * dpr
    cv.style.width = `${W}px`
    cv.style.height = `${H}px`
    const ctx = cv.getContext('2d')!
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#0b1630'
    ctx.fillRect(0, 0, W, H)
    ctx.strokeStyle = 'rgba(255,255,255,.07)'
    ctx.lineWidth = 1
    for (let x = 0; x <= AW; x += 1) {
      ctx.beginPath()
      ctx.moveTo(x * cell + 0.5, 0)
      ctx.lineTo(x * cell + 0.5, H)
      ctx.stroke()
    }
    for (let y = 0; y <= AH; y += 1) {
      ctx.beginPath()
      ctx.moveTo(0, y * cell + 0.5)
      ctx.lineTo(W, y * cell + 0.5)
      ctx.stroke()
    }
    if (mirror) {
      ctx.strokeStyle = 'rgba(56,189,248,.28)'
      ctx.setLineDash([4, 6])
      ctx.beginPath()
      ctx.moveTo((AW / 2) * cell, 0)
      ctx.lineTo((AW / 2) * cell, H)
      ctx.stroke()
      ctx.setLineDash([])
    }
    // Burun yönü işareti
    ctx.fillStyle = 'rgba(148,163,184,.5)'
    ctx.font = `${Math.max(10, cell * 0.42)}px system-ui, sans-serif`
    ctx.textAlign = 'center'
    ctx.fillText('▲ ileri', (AW / 2) * cell, cell * 0.6)
    const st = info.st
    const mid = (st.minX + st.maxX) / 2
    ctx.save()
    ctx.translate(-OX * cell, -OY * cell)
    drawMounts(ctx, design, cell)
    ctx.restore()
    // Motor egzoz/yan boşlukları: soluk kırmızı taralı alan (buraya parça konamaz)
    if (drag) {
      ctx.fillStyle = 'rgba(248,113,113,.12)'
      for (const p of design) {
        const d = partDef(p.def)
        if (d.kind !== 'engine') continue
        const X = (p.x - OX) * cell
        const Y = (p.y - OY) * cell
        ctx.fillRect(X - cell, Y, cell, d.h * cell)
        ctx.fillRect(X + d.w * cell, Y, cell, d.h * cell)
        ctx.fillRect(X, Y + d.h * cell, d.w * cell, cell)
      }
    }
    design.forEach((p, i) => {
      const d = partDef(p.def)
      ctx.save()
      ctx.translate((p.x - OX) * cell, (p.y - OY) * cell)
      drawPart(ctx, p, cell, { flip: p.x + d.w / 2 < mid })
      if (floating.has(i) || blocked.has(i)) {
        ctx.fillStyle = 'rgba(239,68,68,.45)'
        ctx.fillRect(0, 0, d.w * cell, d.h * cell)
        ctx.strokeStyle = '#ef4444'
        ctx.lineWidth = 2
        ctx.strokeRect(1, 1, d.w * cell - 2, d.h * cell - 2)
      }
      ctx.restore()
    })
    // Sürüklenen parçanın hayaleti (ızgara üstündeyse, simetrisiyle)
    if (drag && hoverCell) {
      const d = partDef(drag.def)
      const spots = [hoverCell]
      const mx = mirrorX(hoverCell.x, d.w)
      if (mirror && mx !== hoverCell.x) spots.push({ x: mx, y: hoverCell.y })
      let acc = design
      for (const s of spots) {
        const ok =
          inArea(drag.def, s.x, s.y) &&
          canPlace(acc, d, s.x, s.y) &&
          (acc.length === 0 || touchesParts(acc, d, s.x, s.y)) &&
          engineClearanceOk(acc, d, s.x, s.y)
        ctx.save()
        ctx.translate((s.x - OX) * cell, (s.y - OY) * cell)
        ctx.globalAlpha = ok ? 0.85 : 0.4
        drawPart(ctx, { def: drag.def, x: s.x, y: s.y }, cell, { flip: s.x + d.w / 2 < OX + AW / 2 })
        ctx.globalAlpha = 1
        ctx.strokeStyle = ok ? '#4ade80' : '#fb7185'
        ctx.lineWidth = 2
        ctx.strokeRect(1, 1, d.w * cell - 2, d.h * cell - 2)
        ctx.restore()
        if (ok) acc = [...acc, { def: drag.def, x: s.x, y: s.y }]
      }
    } else if (hoverRef.current && !drag) {
      const i = partAt(design, hoverRef.current.x, hoverRef.current.y)
      if (i >= 0) {
        const p = design[i]!
        const d = partDef(p.def)
        ctx.strokeStyle = '#fbbf24'
        ctx.lineWidth = 2
        ctx.strokeRect((p.x - OX) * cell + 1, (p.y - OY) * cell + 1, d.w * cell - 2, d.h * cell - 2)
      }
    }
  })

  const [hoverPart, setHoverPart] = useState<string | null>(null)
  const startPaletteDrag = (id: string, e: React.PointerEvent) => {
    e.preventDefault()
    setDrag({ def: id, original: null, px: e.clientX, py: e.clientY })
  }
  const onGridDown = (e: React.PointerEvent) => {
    if (e.button === 2) return
    const c = cellAt(e.clientX, e.clientY, null)
    if (!c) return
    const i = partAt(design, c.x, c.y)
    if (i < 0) return
    e.preventDefault()
    const p = design[i]!
    setDesign(without(design, i))
    setDrag({ def: p.def, original: design, px: e.clientX, py: e.clientY })
  }
  const onGridMove = (e: React.PointerEvent) => {
    const c = cellAt(e.clientX, e.clientY, null)
    hoverRef.current = c
    const i = c ? partAt(design, c.x, c.y) : -1
    setHoverPart(i >= 0 ? design[i]!.def : null)
  }

  // Uyarılar: oyuncunun anlaması gereken tek cümlelik eksikler.
  const issues: string[] = []
  if (design.length) {
    if (!info.st.hasCommand) issues.push('Kokpit yok: gemiyi yönetemezsin.')
    if (!design.some((p) => partDef(p.def).kind === 'engine')) issues.push('Motor yok: gemi hareket edemez.')
    if (floating.size) issues.push(`${floating.size} parça gövdeye bağlı değil (kırmızı). Gemiye değecek şekilde taşı.`)
    if (blocked.size) issues.push('Motorların soluna, sağına ve altına parça konamaz (kırmızı).')
    if (info.ecUsePerSec > 0 && info.ecGen === 0) issues.push('Lazer/kalkan enerji ister ama reaktör yok.')
    if (info.st.fuelCap === 0) issues.push('Yakıt tankı yok.')
    if (!Object.keys(info.weapons).length) issues.push('Silah yok: kendini savunamazsın.')
    if (inMp && info.st.cargoCap === 0) issues.push('Kargo bölmesi yok: ganimet taşıyamazsın.')
  }
  const problem = validateDesign(design, {}, gs)

  const loadPreset = (pr: (typeof LOOT_PRESETS)[number]) => setDesign(fitToArea(pr.design.map((p) => ({ ...p }))))

  const launch = () => {
    if (problem) {
      setMsg({ text: problem, bad: true })
      return
    }
    if (inMp) {
      const res = sendMpCommand({ type: 'useLootDesign', design })
      if (res.error) {
        setMsg({ text: res.error, bad: true })
        return
      }
      onFly()
      return
    }
    const err = launchDesign(sim, gs.ownerId ?? 'local')
    if (err) {
      setMsg({ text: err, bad: true })
      return
    }
    void saveGame(true)
    bump()
    onFly()
  }

  const hp = hoverPart ?? drag?.def ?? null
  const hpInfo = hp ? ARCADE_PART_INFO[hp] : null
  const turnLabel = info.turn < 1.3 ? 'çevik' : info.turn < 2.2 ? 'orta' : 'hantal'
  const ecBal = info.ecGen - info.ecUsePerSec

  return (
    <main className="ab-shell">
      <header className="ab-top">
        <button type="button" className="hud-btn" onClick={onBack}>← Geri</button>
        <h1>Gemi Montajı</h1>
        <div className="ab-presets">
          {LOOT_PRESETS.map((pr) => (
            <button type="button" key={pr.id} className="hud-btn" title={pr.desc} onClick={() => loadPreset(pr)}>
              {pr.name}
            </button>
          ))}
          <button type="button" className="hud-btn" onClick={() => setDesign([])}>Temizle</button>
          <label className="ab-toggle">
            <input type="checkbox" checked={mirror} onChange={(e) => setMirror(e.target.checked)} /> Simetri
          </label>
        </div>
        <div className="ab-money">₡ {fmt(inMp ? (gs.mp?.players[gs.ownerId ?? '']?.money ?? gs.money) : gs.money)}</div>
      </header>

      <div className="ab-body">
        <aside className="ab-palette">
          {GROUPS.map((g) => (
            <section key={g}>
              <h3>{g}</h3>
              <div className="ab-palette-grid">
                {ARCADE_PART_IDS.filter((id) => ARCADE_PART_INFO[id]?.group === g).map((id) => (
                  <button
                    type="button"
                    key={id}
                    className={`ab-part${drag?.def === id && !drag.original ? ' is-drag' : ''}`}
                    onPointerDown={(e) => startPaletteDrag(id, e)}
                    onPointerEnter={() => setHoverPart(id)}
                    onPointerLeave={() => setHoverPart(null)}
                  >
                    <PartIcon id={id} size={30} />
                    <span>{ARCADE_PART_INFO[id]!.name}</span>
                    <small>₡{fmt(partDef(id).cost)}</small>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </aside>

        <section className="ab-center">
          <div className="ab-grid-wrap" ref={wrapRef}>
            <canvas
              ref={canvasRef}
              className="ab-grid"
              onPointerDown={onGridDown}
              onPointerMove={onGridMove}
              onPointerLeave={() => {
                hoverRef.current = null
                setHoverPart(null)
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                const c = cellAt(e.clientX, e.clientY, null)
                const i = c ? partAt(design, c.x, c.y) : -1
                if (i >= 0) setDesign(without(design, i))
              }}
            />
            <div ref={trashRef} className={`ab-trash${drag ? ' is-active' : ''}${trashHot ? ' is-hot' : ''}`}>
              <span>🗑️</span>
              <small>{drag ? 'Silmek için bırak' : 'Çöp kutusu'}</small>
            </div>
          </div>
          <p className={`ab-hint${hpInfo ? ' has-part' : ''}`}>
            {hpInfo ? (
              <>
                <b>{hpInfo.name}</b> — {hpInfo.role}
              </>
            ) : (
              'Parçayı soldan tutup gemiye sürükle. Taşımak için tut-sürükle, silmek için çöp kutusuna at (ya da sağ tık / Delete). Motorların yanına ve altına parça konamaz.'
            )}
          </p>
        </section>

        <aside className="ab-stats">
          <h3>Gemin</h3>
          <dl>
            <div><dt>❤ Gövde</dt><dd>{fmt(info.st.maxHp)}</dd></div>
            <div><dt>🛡 Kalkan</dt><dd>{info.st.shieldCap ? fmt(info.st.shieldCap) : '—'}</dd></div>
            <div><dt>🚀 Hızlanma</dt><dd>{info.accel.toFixed(1)} m/s²</dd></div>
            <div><dt>↻ Dönüş (180°)</dt><dd>{design.length ? `${info.turn.toFixed(1)} sn · ${turnLabel}` : '—'}</dd></div>
            <div><dt>⛽ Yakıt</dt><dd>{info.st.fuelCap} t</dd></div>
            <div><dt>📦 Kargo</dt><dd>{info.st.cargoCap} t</dd></div>
            <div>
              <dt>⚡ Enerji</dt>
              <dd className={ecBal < 0 ? 'bad' : ''}>+{info.ecGen.toFixed(0)}/sn{info.ecUsePerSec > 0 ? ` · ateşte −${info.ecUsePerSec.toFixed(0)}/sn` : ''}</dd>
            </div>
            <div><dt>🔫 Ateş gücü</dt><dd>{fmt(info.st.weaponDps)} /sn</dd></div>
            <div><dt>⚖ Kütle</dt><dd>{info.st.mass.toFixed(1)} t</dd></div>
          </dl>
          {Object.keys(info.weapons).length > 0 && (
            <p className="ab-weapons">
              {Object.entries(info.weapons).map(([id, n]) => `${n}× ${ARCADE_PART_INFO[id]?.name ?? id}`).join(' · ')}
            </p>
          )}
          {issues.length > 0 && (
            <ul className="ab-issues">
              {issues.map((t) => <li key={t}>⚠ {t}</li>)}
            </ul>
          )}
          {msg && <p className={`ab-msg${msg.bad ? ' is-bad' : ''}`}>{msg.text}</p>}
          <button type="button" className="launch-btn" disabled={!!problem} onClick={launch} title={problem ?? ''}>
            {inMp ? 'Bu gemiyi kullan' : 'Fırlat'} — ₡{fmt(cost)}
          </button>
          {inMp && <small className="ab-note">Üssünün yanındaysan hemen geçersin; değilsen bir sonraki doğuşta bu gemi gelir.</small>}
        </aside>
      </div>

      {drag && !hoverCell && (
        <div className="ab-ghost" style={{ left: drag.px, top: drag.py }}>
          <PartIcon id={drag.def} size={52} />
        </div>
      )}
    </main>
  )
}
