import { describe, expect, it } from 'vitest'
import { LOOT_PRESETS, OUTPOST_INCOME_PER_MIN, OUTPOST_MAX_LEVEL, OUTPOST_UPGRADE_COST, PARTS, outpostDesign, partDef, partMaxHp } from '../game/data'
import type { GameEvent, PartInst, Vessel } from '../game/types'
import { arcade, freshParts, momentOfInertia, isConnected, partAlive, runEngines, vesselStats } from '../game/vessel'
import { applyVesselDamage, BREAKOFF_RATIO, dropLoot, isLootMode, isWarfareMode, LOOT_BOUNTY, LOOT_VALUE_PER_TON } from './combat'
import { ARENA_RADIUS, arenaCenter, findLootShip, findOutpost, LOOT_START_MONEY, outpostPos, TURRET_RANGE, arcadeAutoAim, lootShipCost, RESPAWN_SEC } from './loot'
import { buildCompactSnapshot, hydrateCompactSnapshot } from './mpClient'
import { newMultiplayerGame, stepMultiplayerIncome } from './multiplayerSim'
import { availableLaunchSites, dispatchCommand, stepWorld, validateDesign, type Sim } from './world'

function makeLootSim(lootGoal = 60, money = 100_000): Sim {
  const gs = newMultiplayerGame(
    'LOOT1',
    'p1',
    [
      { id: 'p1', username: 'Ada', color: '#38d9e8', slot: 0 },
      { id: 'p2', username: 'Vega', color: '#ff8a3d', slot: 1 },
    ],
    { mode: 'loot-raid', lootGoal, startingMoney: money },
  )
  return { gs, warpIdx: 0, firing: new Map(), fx: [], clock: 0 }
}

function launch(sim: Sim, pid: string, preset = 0): Vessel {
  const res = dispatchCommand(sim, { type: 'launch', design: LOOT_PRESETS[preset]!.design.map((p) => ({ ...p })), designCargo: {} }, pid)
  expect(res.error).toBeUndefined()
  return findLootShip(sim.gs, pid)!
}

const dmgOpts = (sim: Sim, events: GameEvent[], attackerId = 'p1') => ({ attackerId, clock: sim.clock ?? 0, firing: sim.firing, fxOut: sim.fx, events })

function shipOf(design: PartInst[]): Vessel {
  const parts = freshParts(design)
  return {
    id: 99, name: 'T', ownerId: 'p2', parts, bodyId: 'earth', pos: { x: 0, y: 7e5 }, vel: { x: 0, y: 0 }, angle: Math.PI / 2, angVel: 0,
    landed: false, throttle: 0, ec: 100, cargo: { modules: {}, ore: 0, oreFrom: null }, rcsOn: false, sas: 'off', visited: [], assist: null, dvUsed: 0,
  }
}

describe('Yağma modu: kurulum, arcade uçuş ve ganimet döngüsü', () => {
  it('her oyuncuya uzay üssü kurar; mod hem muharebe hem yağma modudur', () => {
    const sim = makeLootSim()
    expect(isLootMode(sim.gs)).toBe(true)
    expect(isWarfareMode(sim.gs)).toBe(true)
    const b1 = findOutpost(sim.gs, 'p1')!
    const b2 = findOutpost(sim.gs, 'p2')!
    expect(b1.outpost?.level).toBe(1)
    expect(Math.hypot(b1.pos.x - b2.pos.x, b1.pos.y - b2.pos.y)).toBeGreaterThan(TURRET_RANGE * 4)
    expect(sim.gs.mp!.loot!.sites.length).toBe(5)
    for (let lvl = 1; lvl <= 3; lvl += 1) expect(isConnected(outpostDesign(lvl))).toBe(true)
    for (const pr of LOOT_PRESETS) {
      expect(validateDesign(pr.design, {}, sim.gs), pr.id).toBeNull()
      expect(vesselStats(pr.design).cargoCap, pr.id).toBeGreaterThan(0)
    }
  })

  it('gemi üssün önünde uzayda doğar; yerçekimi yoktur, itki hızlandırır, sürtünme durdurur', () => {
    const sim = makeLootSim()
    const v = launch(sim, 'p1')
    const base = outpostPos(0)
    expect(v.landed).toBe(false)
    expect(Math.hypot(v.pos.x - base.x, v.pos.y - base.y)).toBeLessThan(200)
    v.spawnShieldUntil = 0
    const start = { ...v.pos }
    for (let i = 0; i < 100; i += 1) stepWorld(sim, 0.05, new Map())
    expect(arcade.on).toBe(true)
    expect(Math.hypot(v.pos.x - start.x, v.pos.y - start.y)).toBeLessThan(0.5)
    v.throttle = 1
    for (let i = 0; i < 100; i += 1) stepWorld(sim, 0.05, new Map())
    const fast = Math.hypot(v.vel.x, v.vel.y)
    expect(fast).toBeGreaterThan(40)
    v.throttle = 0
    // Düşük sürtünme: gemi ataletle uzun süre süzülür ama yavaşça yavaşlar.
    for (let i = 0; i < 400; i += 1) stepWorld(sim, 0.05, new Map())
    const coast = Math.hypot(v.vel.x, v.vel.y)
    expect(coast).toBeLessThan(fast * 0.75)
    expect(coast).toBeGreaterThan(fast * 0.3)
    expect(sim.warpIdx).toBe(0)
    expect(dispatchCommand(sim, { type: 'setAutopilot', vesselId: v.id, mode: 'orbit' }, 'p1').error).toBeTruthy()
    arcade.on = false
  })

  it('sandık toplanır, kapasiteyle sınırlıdır ve üste paraya çevrilir; hedefe ulaşan kazanır', () => {
    const sim = makeLootSim(3)
    const v = launch(sim, 'p1')
    const cap = vesselStats(v.parts).cargoCap
    const c = arenaCenter()
    v.pos = { x: c.x + 1500, y: c.y + 1500 }
    sim.gs.mp!.loot!.crates = []
    dropLoot(sim.gs, { x: v.pos.x + 10, y: v.pos.y }, { x: 0, y: 0 }, cap + 3, 0)
    stepWorld(sim, 0.05, new Map())
    expect(v.cargo.ore).toBeCloseTo(cap, 5)
    const left = sim.gs.mp!.loot!.crates.reduce((s, k) => s + (k.site < 0 ? k.tons : 0), 0)
    expect(left).toBeCloseTo(3, 1)

    const money = sim.gs.mp!.players.p1!.money
    const home = findOutpost(sim.gs, 'p1')!
    v.pos = { x: home.pos.x + 100, y: home.pos.y }
    v.parts.find((p) => partDef(p.def).kind === 'tank')!.fuel = 0.5
    const events = stepWorld(sim, 0.05, new Map())
    expect(v.cargo.ore).toBe(0)
    expect(sim.gs.mp!.players.p1!.money).toBeGreaterThanOrEqual(money + cap * LOOT_VALUE_PER_TON)
    expect(sim.gs.mp!.players.p1!.looted).toBeCloseTo(cap, 5)
    expect(sim.gs.mp!.winnerId).toBe('p1')
    expect(events.some((e) => e.type === 'victory')).toBe(true)
    for (let i = 0; i < 40; i += 1) stepWorld(sim, 0.05, new Map())
    expect(v.parts.find((p) => partDef(p.def).kind === 'tank')!.fuel).toBeGreaterThan(2)
    arcade.on = false
  })

  it('arena dışına çıkan gemi merkeze doğru itilir', () => {
    const sim = makeLootSim()
    const v = launch(sim, 'p1')
    const c = arenaCenter()
    v.pos = { x: c.x + ARENA_RADIUS + 400, y: c.y }
    v.vel = { x: 0, y: 0 }
    for (let i = 0; i < 20; i += 1) stepWorld(sim, 0.05, new Map())
    expect(v.vel.x).toBeLessThan(-5)
    arcade.on = false
  })

  it('üs taretleri yaklaşan düşmana kendiliğinden ateş eder; vurulan gemi kargosunu saçar', () => {
    const sim = makeLootSim()
    const v2 = launch(sim, 'p2')
    const b1 = findOutpost(sim.gs, 'p1')!
    v2.spawnShieldUntil = 0
    v2.pos = { x: b1.pos.x - Math.cos(b1.angle) * 500, y: b1.pos.y - Math.sin(b1.angle) * 500 }
    v2.cargo.ore = 3
    let fired = false
    for (let i = 0; i < 60; i += 1) {
      if (stepWorld(sim, 0.05, new Map()).some((e) => e.type === 'weaponFire')) fired = true
    }
    expect(fired).toBe(true)
    expect(vesselStats(v2.parts).hp).toBeLessThan(vesselStats(v2.parts).maxHp)

    sim.gs.mp!.loot!.crates = []
    const events: GameEvent[] = []
    const cmd = v2.parts.findIndex((p) => partDef(p.def).kind === 'command')
    v2.parts[cmd]!.hp = 1
    applyVesselDamage(sim.gs, v2, v2.pos.x, v2.pos.y, 5, { ...dmgOpts(sim, events), splash: 60 })
    expect(v2.debris).toBeDefined()
    expect(sim.gs.vessels.includes(v2)).toBe(true)
    expect(sim.gs.mp!.players.p1!.kills).toBe(1)
    expect(sim.gs.mp!.players.p2!.activeVesselId).toBeNull()
    expect(sim.gs.mp!.loot!.crates.reduce((s, k) => s + k.tons, 0)).toBeGreaterThan(3)
    arcade.on = false
  })

  it('çekirdeği yok edilen üs kasasının bir kısmını saçar, sonra yeniden kurulur; üs geliştirilebilir', () => {
    const sim = makeLootSim()
    expect(dispatchCommand(sim, { type: 'upgradeOutpost' }, 'p2').error).toBeUndefined()
    const b2 = findOutpost(sim.gs, 'p2')!
    expect(b2.outpost?.level).toBe(2)
    expect(vesselStats(b2.parts).shieldCap).toBeGreaterThan(0)
    expect(sim.gs.mp!.players.p2!.money).toBe(100_000 - OUTPOST_UPGRADE_COST[1]!)
    const before = sim.gs.mp!.players.p2!.money
    b2.lastAttackerId = 'p1'
    b2.parts.find((p) => p.def === 'base-core')!.hp = 0
    sim.gs.mp!.loot!.crates = []
    stepWorld(sim, 0.05, new Map())
    expect(findOutpost(sim.gs, 'p2')).toBeUndefined()
    expect(sim.fx?.some((f) => f.kind === 'shockwave')).toBe(true)
    expect(sim.fx?.some((f) => f.kind === 'debrisBurst')).toBe(true)
    expect(sim.fx?.some((f) => f.kind === 'smokePlume')).toBe(true)
    expect(sim.fx?.some((f) => f.kind === 'boom')).toBe(true)
    expect(sim.gs.vessels.some((v) => v.debris && v.outpost === undefined)).toBe(true)
    expect(sim.gs.mp!.players.p2!.money).toBeLessThan(before * 0.75)
    expect(sim.gs.mp!.loot!.crates.length).toBeGreaterThan(0)
    expect(sim.gs.mp!.players.p1!.coloniesDestroyed).toBe(1)
    sim.clock = (sim.clock ?? 0) + 60
    stepWorld(sim, 0.05, new Map())
    expect(findOutpost(sim.gs, 'p2')?.outpost?.level).toBe(2)
    arcade.on = false
  })

  it('anlık görüntü üsleri, sandıkları ve devre dışı parçaları istemciye taşır', () => {
    const sim = makeLootSim()
    const v = launch(sim, 'p1')
    v.parts[0]!.hp = -5
    stepWorld(sim, 0.05, new Map())
    const wire = JSON.parse(JSON.stringify(buildCompactSnapshot(sim, true)))
    const out = hydrateCompactSnapshot(wire, null, 'p2', [], {})
    expect(out.gs.mp!.loot!.sites.length).toBe(5)
    expect(out.gs.vessels.filter((o) => o.outpost).length).toBe(2)
    expect(partAlive(out.gs.vessels.find((o) => o.id === v.id)!.parts[0]!)).toBe(false)
    arcade.on = false
  })
})

describe('Parça bazlı hasar: gemi tek isabetle dağılmaz', () => {
  const design: PartInst[] = [
    { def: 'capsule', x: 6, y: 0 },
    { def: 'tank-m', x: 6, y: 2 },
    { def: 'tank-m', x: 6, y: 4 },
    { def: 'hawk', x: 6, y: 6 },
    { def: 'kolibri', x: 5, y: 6 },
  ]
  const sim: Sim = { gs: makeLootSim().gs, warpIdx: 0, firing: new Map(), fx: [], clock: 0 }

  it('ortadaki tank patlayınca yakıtı gider ama gövde ve alttaki motor yerinde kalır', () => {
    const v = shipOf(design)
    sim.gs.vessels.push(v)
    const st = vesselStats(v.parts)
    const tank = v.parts[1]!
    tank.hp = 1
    const events: GameEvent[] = []
    // Tankın tam üstüne küçük isabet
    const fwd = { x: Math.cos(v.angle), y: Math.sin(v.angle) }
    const lf = -(tank.y + 1 - st.comY)
    const hit = { x: v.pos.x + fwd.x * lf, y: v.pos.y + fwd.y * lf }
    applyVesselDamage(sim.gs, v, hit.x, hit.y, 5, dmgOpts(sim, events))
    expect(v.parts.length).toBe(design.length)
    expect(partAlive(tank)).toBe(false)
    expect(tank.fuel).toBe(0)
    expect(vesselStats(v.parts).fuel).toBeCloseTo(4, 5)
    expect(vesselStats(v.parts).hasCommand).toBe(true)
    expect(v.debris).toBeUndefined()
    expect(events.some((e) => e.type === 'explosion')).toBe(true)
    // Patlama komşu parçaları da hırpalar
    expect(v.parts[2]!.hp).toBeLessThan(partMaxHp('tank-m'))
  })

  it('motor devre dışı kalınca itki azalır; hasarlı motor daha az iter', () => {
    const parts = freshParts(design)
    const full = runEngines(parts.map((p) => ({ ...p })), 1, 0, 0.02, 100).thrust
    const hurt = parts.map((p) => ({ ...p }))
    hurt[3]!.hp = partMaxHp('hawk') * 0.3
    const weak = runEngines(hurt, 1, 0, 0.02, 100).thrust
    const dead = parts.map((p) => ({ ...p }))
    dead[3]!.hp = 0
    const one = runEngines(dead, 1, 0, 0.02, 100).thrust
    expect(full).toBeCloseTo(180 + 16, 0)
    expect(weak).toBeLessThan(full * 0.75)
    expect(weak).toBeGreaterThan(one)
    expect(one).toBeCloseTo(16, 0)
  })

  it('tamamen ezilen parça kopar; ana gövdeden ayrılan bölüm bütün bir enkaz olur', () => {
    const v = shipOf(design)
    sim.gs.vessels.push(v)
    const before = sim.gs.vessels.length
    v.parts[2]!.hp = -partMaxHp('tank-m') * BREAKOFF_RATIO + 1
    v.parts[2]!.fuel = 0
    const st = vesselStats(v.parts)
    const fwd = { x: Math.cos(v.angle), y: Math.sin(v.angle) }
    const lf = -(v.parts[2]!.y + 1 - st.comY)
    applyVesselDamage(sim.gs, v, v.pos.x + fwd.x * lf, v.pos.y + fwd.y * lf, 30, dmgOpts(sim, []))
    expect(v.parts.map((p) => p.def)).toEqual(['capsule', 'tank-m'])
    const wreck = sim.gs.vessels.slice(before).find((o) => o.parts.length === 2)
    expect(wreck?.debris).toBeDefined()
    expect(wreck!.parts.map((p) => p.def).sort()).toEqual(['hawk', 'kolibri'])
    expect(vesselStats(v.parts).hasCommand).toBe(true)
  })

  it('zırh plakası bitişik parçaya gelen hasarın çoğunu üstlenir', () => {
    const bare = shipOf([{ def: 'capsule', x: 6, y: 1 }, { def: 'tank-m', x: 6, y: 3 }])
    const armored = shipOf([{ def: 'armor-heavy', x: 6, y: 0 }, { def: 'capsule', x: 6, y: 1 }, { def: 'tank-m', x: 6, y: 3 }])
    for (const v of [bare, armored]) {
      sim.gs.vessels.push(v)
      const st = vesselStats(v.parts)
      const cap = v.parts.find((p) => p.def === 'capsule')!
      const fwd = { x: Math.cos(v.angle), y: Math.sin(v.angle) }
      const lf = -(cap.y + 1 - st.comY)
      applyVesselDamage(sim.gs, v, v.pos.x + fwd.x * lf, v.pos.y + fwd.y * lf, 100, dmgOpts(sim, []))
    }
    const hpOf = (v: Vessel) => v.parts.find((p) => p.def === 'capsule')!.hp!
    expect(hpOf(bare)).toBeCloseTo(240 - 100, 5)
    expect(hpOf(armored)).toBeCloseTo(240 - 30, 5)
    expect(armored.parts[0]!.hp).toBeCloseTo(640 - 60, 5)
    expect(PARTS.filter((p) => p.armor).length).toBe(4)
  })
})

describe('Raid category in Space Warfare and 5-tier Outpost upgrades', () => {
  it('merges Raid as a Space Warfare goal, removes planetary launch distractions, and upgrades Outpost cleanly through Lv 5', () => {
    const gs = newMultiplayerGame(
      'RAID-MERGED',
      'p1',
      [
        { id: 'p1', username: 'Ada', color: '#38d9e8', slot: 0 },
        { id: 'p2', username: 'Bora', color: '#ff8a3d', slot: 1 },
      ],
      { mode: 'orbital-warfare', warfareGoal: 'raid' },
    )
    gs.mp!.started = true
    const sim: Sim = { gs, warpIdx: 0, firing: new Map(), fx: [], clock: 0 }

    expect(isLootMode(gs)).toBe(true)
    expect(isWarfareMode(gs)).toBe(true)
    expect(LOOT_START_MONEY).toBe(45_000)
    expect(LOOT_VALUE_PER_TON).toBe(7200)
    expect(OUTPOST_INCOME_PER_MIN).toEqual([0, 3_000, 6_000, 10_000, 16_000, 25_000])
    expect(gs.mp!.players.p1.money).toBe(LOOT_START_MONEY)

    // 60 gerçek saniye sonunda Sv.1 üs dakikada +3.000 ₡ pasif gelir verir (10 sn uçuşta +500 ₡)
    const mStart = gs.mp!.players.p1.money
    for (let i = 0; i < 200; i += 1) stepWorld(sim, 0.05, new Map())
    expect(gs.mp!.players.p1.money - mStart).toBeCloseTo(500, 1)
    stepMultiplayerIncome(gs, 50)
    expect(gs.mp!.players.p1.money - mStart).toBeCloseTo(3_000, 1)
    // Yağma modunda gezegen üs/rampa fırlatma listesi yoktur; yalnızca üs sektörü vardır
    expect(availableLaunchSites(gs, 'p1')).toHaveLength(1)
    expect(availableLaunchSites(gs, 'p1')[0]!.bodyId).toBe('earth')
    expect(availableLaunchSites(gs, 'p1')[0]!.quadrant).toBe(0)

    // Seviye 1..5 üs tasarımlarının tamamı grid olarak bağlıdır
    expect(OUTPOST_MAX_LEVEL).toBe(5)
    for (let lvl = 1; lvl <= OUTPOST_MAX_LEVEL; lvl += 1) {
      const parts = freshParts(outpostDesign(lvl))
      expect(isConnected(parts)).toBe(true)
    }

    // Yeterli bütçe ile Üs Lv 1 -> Lv 5 adım adım yükseltilir
    gs.mp!.players.p1.money = 300_000
    for (let nextLvl = 2; nextLvl <= OUTPOST_MAX_LEVEL; nextLvl += 1) {
      const moneyBefore = gs.mp!.players.p1.money
      const res = dispatchCommand(sim, { type: 'upgradeOutpost' }, 'p1')
      expect(res.error).toBeUndefined()
      expect(gs.mp!.players.p1.outpostLevel).toBe(nextLvl)
      expect(moneyBefore - gs.mp!.players.p1.money).toBe(OUTPOST_UPGRADE_COST[nextLvl - 1])
      const outpost = findOutpost(gs, 'p1')
      expect(outpost?.outpost?.level).toBe(nextLvl)
      expect(outpost?.parts.length).toBe(outpostDesign(nextLvl).length)
    }

    // Maksimum seviyeden sonra tekrar yükseltme hata verir
    expect(dispatchCommand(sim, { type: 'upgradeOutpost' }, 'p1').error).toBeTruthy()
  })
})

describe('Arcade kontrol, yeniden doğma, hangar ve lider ödülü', () => {
  it('yön çubuğu: gemi istenen yöne döner ve o yöne hızlanır; boost daha hızlı götürür', () => {
    const run = (boost: boolean) => {
      const sim = makeLootSim()
      const v = launch(sim, 'p1')
      v.spawnShieldUntil = 0
      v.angle = 0
      const ctrls = new Map([['p1', { rotate: 0, tx: 0, ty: 0, move: { x: 0, y: -1 }, boost }]])
      const start = { ...v.pos }
      for (let i = 0; i < 80; i += 1) stepWorld(sim, 0.05, ctrls)
      arcade.on = false
      return { v, dy: v.pos.y - start.y, dx: v.pos.x - start.x }
    }
    const plain = run(false)
    expect(Math.cos(plain.v.angle + Math.PI / 2)).toBeGreaterThan(0.95)
    expect(plain.dy).toBeLessThan(-20)
    expect(Math.abs(plain.dx)).toBeLessThan(Math.abs(plain.dy) * 0.5)
    const fast = run(true)
    expect(fast.dy).toBeLessThan(plain.dy * 1.3)
    expect(fast.v.boost!).toBeLessThan(0.9)
  })

  it('çubuk bırakılınca gaz kesilir', () => {
    const sim = makeLootSim()
    const v = launch(sim, 'p1')
    stepWorld(sim, 0.05, new Map([['p1', { rotate: 0, tx: 0, ty: 0, move: { x: Math.cos(v.angle), y: Math.sin(v.angle) } }]]))
    expect(v.throttle).toBeGreaterThan(0.5)
    stepWorld(sim, 0.05, new Map([['p1', { rotate: 0, tx: 0, ty: 0, move: { x: 0, y: 0 } }]]))
    expect(v.throttle).toBe(0)
    arcade.on = false
  })

  it('maç başında gemiler kendiliğinden doğar; gemisi düşen oyuncu birkaç saniye sonra yeniden doğar', () => {
    const sim = makeLootSim()
    for (let i = 0; i < 20; i += 1) stepWorld(sim, 0.05, new Map())
    const v1 = findLootShip(sim.gs, 'p1')!
    expect(v1).toBeDefined()
    v1.spawnShieldUntil = 0
    expect(findLootShip(sim.gs, 'p2')).toBeDefined()
    v1.parts.find((p) => partDef(p.def).kind === 'command')!.hp = 1
    applyVesselDamage(sim.gs, v1, v1.pos.x, v1.pos.y, 5, { ...dmgOpts(sim, [], 'p2'), splash: 60 })
    expect(findLootShip(sim.gs, 'p1')).toBeUndefined()
    for (let i = 0; i < 20; i += 1) stepWorld(sim, 0.05, new Map())
    expect(findLootShip(sim.gs, 'p1')).toBeUndefined()
    for (let i = 0; i < (RESPAWN_SEC + 0.5) / 0.05; i += 1) stepWorld(sim, 0.05, new Map())
    const again = findLootShip(sim.gs, 'p1')!
    expect(again).toBeDefined()
    expect(again.id).not.toBe(v1.id)
    expect(sim.gs.mp!.players.p1!.activeVesselId).toBe(again.id)
    arcade.on = false
  })

  it('hangar: üste yakınken gemi hemen değişir ve ücreti ödenir; Akıncı bedavadır', () => {
    const sim = makeLootSim()
    expect(lootShipCost('raider')).toBe(0)
    const cost = lootShipCost('bruiser')
    expect(cost).toBeGreaterThan(0)
    const old = launch(sim, 'p1')
    const money = sim.gs.mp!.players.p1!.money
    expect(dispatchCommand(sim, { type: 'selectLootShip', presetId: 'bruiser' }, 'p1').error).toBeUndefined()
    const now = findLootShip(sim.gs, 'p1')!
    expect(now.id).not.toBe(old.id)
    expect(sim.gs.vessels.includes(old)).toBe(false)
    expect(now.parts.some((p) => p.def === 'gun-missile')).toBe(true)
    expect(sim.gs.mp!.players.p1!.money).toBeLessThan(money)
    expect(sim.gs.mp!.players.p1!.lootShip).toBe('bruiser')
    arcade.on = false
  })

  it('lideri düşüren ödül alır; otomatik nişan en yakın düşmanı seçer', () => {
    const sim = makeLootSim()
    const a = launch(sim, 'p1')
    const b = launch(sim, 'p2')
    b.spawnShieldUntil = 0
    b.pos = { x: a.pos.x + 400, y: a.pos.y }
    b.vel = { x: 0, y: 0 }
    a.vel = { x: 0, y: 0 }
    const aim = arcadeAutoAim(sim.gs, a)!
    expect(Math.abs(aim.angle)).toBeLessThan(0.05)
    expect(aim.dist).toBeGreaterThan(380)
    sim.gs.mp!.players.p2!.looted = 10
    const money = sim.gs.mp!.players.p1!.money
    b.parts.find((p) => partDef(p.def).kind === 'command')!.hp = 1
    applyVesselDamage(sim.gs, b, b.pos.x, b.pos.y, 5, { ...dmgOpts(sim, [], 'p1'), splash: 60 })
    expect(sim.gs.mp!.players.p1!.money).toBeGreaterThanOrEqual(money + LOOT_BOUNTY)
    arcade.on = false
  })
})

describe('Otomatik fren ve dönme ataleti', () => {
  it('fren: gemi ters yöne döner, hızı kademeli azalır ve ani sıfırlama olmadan durur', () => {
    const sim = makeLootSim()
    const v = launch(sim, 'p1')
    v.spawnShieldUntil = 0
    v.vel = { x: 90, y: 0 }
    v.angle = 0
    const ctrl = new Map([['p1', { rotate: 0, tx: 0, ty: 0, move: { x: 0, y: 0 }, brake: true }]])
    const speeds: number[] = []
    let turnedBack = false
    for (let i = 0; i < 600; i += 1) {
      stepWorld(sim, 0.05, ctrl)
      speeds.push(Math.hypot(v.vel.x, v.vel.y))
      if (Math.cos(v.angle - Math.PI) > 0.95) turnedBack = true
    }
    expect(turnedBack).toBe(true)
    expect(speeds.at(-1)!).toBeLessThan(0.6)
    // Hiçbir adımda hız bir anda büyük ölçüde düşmez (yumuşak manevra)
    for (let i = 1; i < speeds.length; i += 1) expect(speeds[i - 1]! - speeds[i]!).toBeLessThan(3)
    // Gemi ters yöne geri hızlanmaz (taşma yok)
    expect(v.vel.x).toBeGreaterThan(-1)
    arcade.on = false
  })

  it('ağır gemi hafif gemiden daha yavaş döner', () => {
    const turnTime = (presetIdx: number) => {
      const sim = makeLootSim()
      const v = launch(sim, 'p1', presetIdx)
      v.angle = 0
      const ctrl = new Map([['p1', { rotate: 0, tx: 0, ty: 0, move: { x: -1, y: 0.001 } }]])
      for (let i = 0; i < 400; i += 1) {
        stepWorld(sim, 0.05, ctrl)
        if (Math.cos(v.angle - Math.PI) > 0.98) {
          arcade.on = false
          return i * 0.05
        }
      }
      arcade.on = false
      return 99
    }
    const light = turnTime(0)
    const heavy = turnTime(2)
    const I0 = momentOfInertia(LOOT_PRESETS[0]!.design, vesselStats(LOOT_PRESETS[0]!.design))
    const I2 = momentOfInertia(LOOT_PRESETS[2]!.design, vesselStats(LOOT_PRESETS[2]!.design))
    expect(I2).toBeGreaterThan(I0 * 1.5)
    expect(light).toBeLessThan(3)
    expect(heavy).toBeGreaterThan(light * 1.3)
  })
})

describe('Sade arcade montajı', () => {
  it('hazır gemiler yalnızca arcade parçalarından oluşur; her parçanın açıklaması var', async () => {
    const { ARCADE_PART_IDS, ARCADE_PART_INFO } = await import('../game/data')
    const ids = new Set<string>(ARCADE_PART_IDS)
    for (const id of ids) expect(ARCADE_PART_INFO[id]?.role, id).toBeTruthy()
    for (const id of ['gun-heavy', 'gun-flak', 'gun-rocketpod', 'gun-railgun', 'armor-side', 'armor-heavy', 'aerospike']) expect(ids.has(id), id).toBe(true)
    // Railgun uzun şarjlı, tek ve çok hızlı mermi atar
    const rail = partDef('gun-railgun').weapon!
    expect(rail.chargeTime).toBeGreaterThanOrEqual(2)
    expect(rail.speed).toBeGreaterThan(3000)
    expect(rail.burstCount ?? 1).toBe(1)
    expect(rail.pellets ?? 1).toBe(1)
    expect(ids.has('solar')).toBe(false)
    for (const pr of LOOT_PRESETS) for (const p of pr.design) expect(ids.has(p.def), `${pr.id}: ${p.def}`).toBe(true)
  })

  it('parça ancak gemiye değerek eklenir (havada asılı parça yok)', async () => {
    const { touchesParts } = await import('../game/vessel')
    const base: PartInst[] = [{ def: 'capsule', x: 6, y: 5 }]
    expect(touchesParts(base, partDef('gun-vulcan'), 5, 5)).toBe(true)
    expect(touchesParts(base, partDef('gun-vulcan'), 3, 5)).toBe(false)
    expect(touchesParts(base, partDef('gun-vulcan'), 5, 3)).toBe(false)
  })

  it('montajdaki tasarım "kendi gemin" olur: üste yakınken hemen gelir, sonra yeniden doğuşta kullanılır', () => {
    const sim = makeLootSim()
    const old = launch(sim, 'p1')
    const design: PartInst[] = [
      { def: 'capsule', x: 6, y: 5 },
      { def: 'gun-laser', x: 5, y: 5 },
      { def: 'rtg', x: 8, y: 5 },
      { def: 'cargo', x: 6, y: 7 },
      { def: 'tank-m', x: 6, y: 9 },
      { def: 'hawk', x: 6, y: 11 },
    ]
    expect(dispatchCommand(sim, { type: 'useLootDesign', design }, 'p1').error).toBeUndefined()
    const now = findLootShip(sim.gs, 'p1')!
    expect(now.id).not.toBe(old.id)
    expect(now.parts.some((p) => p.def === 'gun-laser')).toBe(true)
    expect(sim.gs.mp!.players.p1!.lootShip).toBe('custom')
    // Kopuk parçalı tasarım reddedilir
    const bad = [...design, { def: 'gun-vulcan', x: 1, y: 1 }]
    expect(dispatchCommand(sim, { type: 'useLootDesign', design: bad }, 'p1').error).toBeTruthy()
    arcade.on = false
  })

  it('manevra iticisi dönüşü hızlandırır', () => {
    const turn = (withRcs: boolean) => {
      const sim = makeLootSim()
      // Ağır gemide (Yıkıcı) dönüş torkla sınırlıdır; iki manevra iticisi ekle/ekleme.
      const d = [...LOOT_PRESETS[2]!.design, ...(withRcs ? [{ def: 'rcs', x: 5, y: 11 }, { def: 'rcs', x: 8, y: 11 }] : [])]
      dispatchCommand(sim, { type: 'launch', design: d.map((p) => ({ ...p })), designCargo: {} }, 'p1')
      const v = findLootShip(sim.gs, 'p1')!
      v.angle = 0
      for (let i = 0; i < 200; i += 1) {
        stepWorld(sim, 0.05, new Map([['p1', { rotate: 0, tx: 0, ty: 0, move: { x: -1, y: 0.001 } }]]))
        if (Math.cos(v.angle - Math.PI) > 0.98) return i
      }
      return 999
    }
    const a = turn(true)
    const b = turn(false)
    arcade.on = false
    expect(a).toBeLessThan(b)
  })
})

describe('Motor boşluğu kuralı', () => {
  it('motorun soluna, sağına ve altına parça konamaz; üstüne konabilir', async () => {
    const { engineClearanceOk, engineClearanceViolations } = await import('../game/vessel')
    const base: PartInst[] = [{ def: 'tank-m', x: 6, y: 5 }, { def: 'hawk', x: 6, y: 7 }]
    const vulcan = partDef('gun-vulcan')
    expect(engineClearanceOk(base, vulcan, 5, 7)).toBe(false) // sol
    expect(engineClearanceOk(base, vulcan, 8, 7)).toBe(false) // sağ
    expect(engineClearanceOk(base, partDef('armor-light'), 6, 9)).toBe(false) // alt
    expect(engineClearanceOk(base, vulcan, 5, 5)).toBe(true) // tankın yanı serbest
    // Yanında parça olan yere motor konamaz
    expect(engineClearanceOk([{ def: 'tank-m', x: 6, y: 5 }, { def: 'armor-light', x: 5, y: 7 }], partDef('hawk'), 6, 7)).toBe(false)
    expect(engineClearanceViolations([...base, { def: 'rcs', x: 8, y: 8 }]).size).toBeGreaterThan(0)
    const sim = makeLootSim()
    const bad: PartInst[] = [{ def: 'capsule', x: 6, y: 3 }, { def: 'cargo', x: 6, y: 5 }, ...base.map((p) => ({ ...p, y: p.y + 2 })), { def: 'armor-light', x: 5, y: 9 }]
    expect(validateDesign(bad, {}, sim.gs)).toMatch(/Motor/)
  })
})
