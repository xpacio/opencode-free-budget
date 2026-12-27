// Núcleo puro de free-budget: ventana diaria 00:40 UTC, topes aprendidos y textos.
export const DEFAULT_CONFIG = {
  initialLimit: 200,
  warnRatio: 0.75,
  stopRatio: 0.9,
  limitsByModel: {},
}

const DAY_MS = 24 * 60 * 60 * 1000

export function windowFor(now = Date.now()) {
  const d = new Date(now)
  const todayStart = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 0, 40, 0, 0)
  const start = now < todayStart ? todayStart - DAY_MS : todayStart
  return { start, resetAt: start + DAY_MS }
}

export function normalizeConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {}
  const num = (v, fallback) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
  const warn = Math.min(0.99, Math.max(0.05, num(cfg.warnRatio, DEFAULT_CONFIG.warnRatio)))
  const stop = Math.min(1, Math.max(warn, num(cfg.stopRatio, DEFAULT_CONFIG.stopRatio)))
  return {
    initialLimit: Math.max(1, Math.round(num(cfg.initialLimit, DEFAULT_CONFIG.initialLimit))),
    warnRatio: warn,
    stopRatio: stop,
    limitsByModel: cfg.limitsByModel && typeof cfg.limitsByModel === "object" ? { ...cfg.limitsByModel } : {},
  }
}

function emptyBucket() {
  return { min: null, last: null, max: null, samples: [], updatedAt: null }
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function normalizeBucket(raw) {
  if (!raw || typeof raw !== "object") return null
  const samples = Array.isArray(raw.samples)
    ? raw.samples.map(Number).filter((n) => Number.isFinite(n) && n > 0).slice(-10)
    : []
  const rawMin = finiteOrNull(raw.min)
  if (rawMin !== null && rawMin > 0) {
    const min = rawMin
    const last = finiteOrNull(raw.last) ?? min
    const max = finiteOrNull(raw.max) ?? Math.max(min, last)
    return { min, last, max, samples, updatedAt: finiteOrNull(raw.updatedAt) }
  }
  if (samples.length === 0) return null
  return {
    min: Math.min(...samples),
    last: samples[samples.length - 1],
    max: Math.max(...samples),
    samples,
    updatedAt: finiteOrNull(raw.updatedAt),
  }
}

export function normalizeState(raw) {
  const s = raw && typeof raw === "object" ? raw : {}
  const limitsRaw = s.limits && typeof s.limits === "object" ? s.limits : {}
  const byModel = {}
  if (limitsRaw.byModel && typeof limitsRaw.byModel === "object") {
    for (const [key, value] of Object.entries(limitsRaw.byModel)) {
      const bucket = normalizeBucket(value)
      if (bucket) byModel[key] = bucket
    }
  }
  const byModelCounts = {}
  if (s.byModel && typeof s.byModel === "object") {
    for (const [key, value] of Object.entries(s.byModel)) {
      const n = finiteOrNull(value)
      if (n !== null && n > 0) byModelCounts[key] = n
    }
  }
  const t = s.tokens && typeof s.tokens === "object" ? s.tokens : {}
  return {
    windowStart: finiteOrNull(s.windowStart),
    requests: finiteOrNull(s.requests) ?? 0,
    byModel: byModelCounts,
    tokens: {
      input: finiteOrNull(t.input) ?? 0,
      output: finiteOrNull(t.output) ?? 0,
      cacheRead: finiteOrNull(t.cacheRead) ?? 0,
      cacheWrite: finiteOrNull(t.cacheWrite) ?? 0,
    },
    limitHitAt: finiteOrNull(s.limitHitAt),
    limits: {
      byModel,
      total: normalizeBucket(limitsRaw.total),
    },
  }
}

export function rollWindow(state, now = Date.now()) {
  const w = windowFor(now)
  if (state.windowStart !== w.start) {
    state.windowStart = w.start
    state.requests = 0
    state.byModel = {}
    state.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    state.limitHitAt = null
    return true
  }
  return false
}

export function fullRef(ref) {
  if (!ref) return ""
  if (typeof ref === "string") return ref
  return `${ref.providerID || ""}/${ref.id || ""}`
}

export function shortId(ref) {
  if (!ref) return ""
  if (typeof ref === "string") return ref.split("/").slice(1).join("/") || ref
  return ref.id || ""
}

function updateBucket(bucket, value, now) {
  const b = bucket || emptyBucket()
  const v = Math.round(Number(value))
  if (!Number.isFinite(v) || v <= 0) return b
  b.min = b.min === null || v < b.min ? v : b.min
  b.max = b.max === null || v > b.max ? v : b.max
  b.last = v
  b.samples = [...(b.samples || []), v].slice(-10)
  b.updatedAt = now
  return b
}

export function recordLimit(state, now, ref) {
  rollWindow(state, now)
  if (state.limitHitAt !== null) return false
  state.limitHitAt = now
  const full = fullRef(ref)
  const total = state.requests
  if (total > 0) state.limits.total = updateBucket(state.limits.total, total, now)
  if (full) {
    const perModel = state.byModel[full] || 0
    if (perModel > 0) state.limits.byModel[full] = updateBucket(state.limits.byModel[full], perModel, now)
  }
  return true
}

export function limitInfo(state, cfg, ref) {
  const c = normalizeConfig(cfg)
  const full = fullRef(ref)
  const short = shortId(ref)
  const manual = c.limitsByModel[full] ?? c.limitsByModel[short]
  if (Number.isFinite(Number(manual)) && Number(manual) > 0) {
    return { limit: Math.round(Number(manual)), source: "config" }
  }
  const perModel = full ? state.limits.byModel[full] : null
  if (perModel && perModel.min > 0) {
    return { limit: perModel.min, source: `aprendido (${perModel.samples.length}×)` }
  }
  const total = state.limits.total
  if (total && total.min > 0) {
    return { limit: total.min, source: `aprendido global (${total.samples.length}×)` }
  }
  return { limit: c.initialLimit, source: "inicial" }
}

export function formatReset(ms) {
  const d = new Date(ms)
  const utc = `${d.toISOString().slice(0, 16).replace("T", " ")} UTC`
  let mx = ""
  try {
    mx = new Intl.DateTimeFormat("es-MX", {
      timeZone: "America/Mexico_City",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(d)
  } catch {}
  return mx ? `${utc} (${mx} MX)` : utc
}

function compact(n) {
  const v = Number(n) || 0
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}k`
  return String(v)
}

export function warningFor(state, cfg, now, ref) {
  const c = normalizeConfig(cfg)
  const info = limitInfo(state, c, ref)
  const ratio = state.requests / Math.max(1, info.limit)
  let level = 0
  if (state.limitHitAt !== null) level = 3
  else if (ratio >= c.stopRatio) level = 2
  else if (ratio >= c.warnRatio) level = 1
  if (!level) return null

  const w = windowFor(now)
  const pct = Math.round(ratio * 100)
  const reset = formatReset(w.resetAt)
  const base = `[free-budget] Uso free ${state.requests}/${info.limit} requests (${pct}%, tope ${info.source}). Reinicio: ${reset}.`
  if (level === 3) {
    return {
      level,
      text: `${base} El límite free de esta ventana ya se alcanzó. No sigas con modelos free: espera el reinicio o cambia a un modelo de paga antes de continuar.`,
    }
  }
  if (level === 2) {
    return {
      level,
      text: `${base} Cierra YA: haz commit de lo aprobado y verificado, guarda handoff/estado en disco y detente. No inicies trabajo nuevo ni procesos largos.`,
    }
  }
  return {
    level,
    text: `${base} Ve cerrando: deja listo el commit y el handoff antes de llegar al ${Math.round(c.stopRatio * 100)}%. Evita iniciar tareas nuevas largas.`,
  }
}

export function formatStatus(state, cfg, now, ref) {
  const c = normalizeConfig(cfg)
  const w = windowFor(now)
  const full = fullRef(ref)
  const info = limitInfo(state, c, full)
  const pct = Math.round((state.requests / Math.max(1, info.limit)) * 100)
  const remaining = Math.max(0, info.limit - state.requests)
  const lines = [
    "free-budget — estado",
    `Ventana: ${formatReset(w.start)} → ${formatReset(w.resetAt)}`,
    `Requests free: ${state.requests} / ${info.limit} (${pct}%) · restante est.: ${remaining} · tope: ${info.source}`,
    `Avisos: ${Math.round(c.warnRatio * 100)}% y ${Math.round(c.stopRatio * 100)}% · inicial: ${c.initialLimit}`,
    `Tokens: in ${compact(state.tokens.input)} · out ${compact(state.tokens.output)} · cache ${compact(state.tokens.cacheRead + state.tokens.cacheWrite)}`,
  ]
  if (full) lines.push(`Modelo actual: ${full}`)
  const byModel = Object.entries(state.byModel)
  if (byModel.length) lines.push(`Por modelo: ${byModel.map(([k, v]) => `${k}=${v}`).join(" · ")}`)
  const learned = []
  for (const [k, b] of Object.entries(state.limits.byModel)) {
    learned.push(`${k}: min=${b.min} last=${b.last} (${b.samples.join(",")})`)
  }
  if (state.limits.total) {
    learned.push(`global: min=${state.limits.total.min} last=${state.limits.total.last} (${state.limits.total.samples.join(",")})`)
  }
  lines.push(`Aprendido: ${learned.length ? learned.join(" · ") : "sin 429 registrados aún"}`)
  lines.push(
    state.limitHitAt !== null
      ? `LÍMITE alcanzado esta ventana: ${formatReset(state.limitHitAt)}`
      : "Límite alcanzado esta ventana: no",
  )
  return lines.join("\n")
}
