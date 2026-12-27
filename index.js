// free-budget: guard local de cupo free de OpenCode (ventana diaria 00:40 UTC).
// No hace llamadas de red ni consume tokens; cuenta requests HTTP exitosos a
// modelos free, aprende el tope tras cada 429 y avisa al agente por contexto.
import { Plugin } from "@opencode/plugin"
import { readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import {
  DEFAULT_CONFIG,
  fullRef,
  limitInfo,
  normalizeConfig,
  normalizeState,
  recordLimit,
  rollWindow,
  warningFor,
  windowFor,
} from "./core.js"

const CONFIG_PATH = join(homedir(), ".config", "opencode", "free-budget.json")
const STATUS_PATH = join(homedir(), ".config", "opencode", "free-budget.status.json")
const LOG = "[free-budget]"
const USAGE_VERSION = 3

function normalizeUsageMap(raw) {
  const out = {}
  if (!raw || typeof raw !== "object") return out
  for (const [sid, v] of Object.entries(raw)) {
    if (!v || typeof v !== "object") continue
    const input = Number(v.input) || 0
    const output = Number(v.output) || 0
    const cacheRead = Number(v.cacheRead) || 0
    const cacheWrite = Number(v.cacheWrite) || 0
    if (![input, output, cacheRead, cacheWrite].every(Number.isFinite)) continue
    out[sid] = { input, output, cacheRead, cacheWrite, updatedAt: Number(v.updatedAt) || 0 }
  }
  return out
}

function loadConfig() {
  try {
    const raw = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
    return normalizeConfig({ ...DEFAULT_CONFIG, ...raw })
  } catch (err) {
    if (err?.code !== "ENOENT") console.error(`${LOG} config: ${err?.message || err}`)
    return normalizeConfig(DEFAULT_CONFIG)
  }
}

function isFreeLimitError(err) {
  if (!err) return false
  if (err.type === "provider.free-limit") return true
  const msg = String(err.message || err.response?.body || "")
  return err.status === 429 && /FreeUsageLimit|free usage limit/i.test(msg)
}

export default Plugin.define({
  id: "free-budget",
  async setup(ctx) {
    let cfg = loadConfig()
    const storedUsage = await ctx.storage.get("usage")
    const storedUsageVersion = await ctx.storage.get("usageVersion")
    const usageBySession = normalizeUsageMap(storedUsage)
    let state = normalizeState(await ctx.storage.get("state"))
    if (state.limitHitAt === 0) state.limitHitAt = null
    if (storedUsageVersion !== USAGE_VERSION) {
      // La versión anterior sumaba totales acumulados y sobrecontaba tokens.
      state.tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      for (const sid of Object.keys(usageBySession)) delete usageBySession[sid]
      await ctx.storage.set("usageVersion", USAGE_VERSION)
    }
    rollWindow(state, Date.now())

    const freeMap = new Map()
    const lastModelBySession = new Map()

    async function refreshModels() {
      try {
        const models = await ctx.model.list()
        freeMap.clear()
        for (const m of Array.isArray(models) ? models : []) {
          if (!m?.providerID || !m?.id) continue
          const tiers = Array.isArray(m.cost) ? m.cost : []
          const zeroCost =
            tiers.length > 0 &&
            tiers.every(
              (t) =>
                (t?.input ?? 0) === 0 &&
                (t?.output ?? 0) === 0 &&
                (t?.cache?.read ?? 0) === 0 &&
                (t?.cache?.write ?? 0) === 0,
            )
          const heuristic = /-free$/.test(m.id)
          freeMap.set(`${m.providerID}/${m.id}`, zeroCost || heuristic)
        }
      } catch (err) {
        console.error(`${LOG} models: ${err?.message || err}`)
      }
    }

    function isFreeRef(ref) {
      if (!ref?.providerID || !ref?.id) return false
      if (ref.providerID !== "opencode" && ref.providerID !== "opencode-go") return false
      const key = `${ref.providerID}/${ref.id}`
      const known = freeMap.get(key)
      if (typeof known === "boolean") return known
      return /-free$/.test(ref.id)
    }

    function pruneUsage() {
      const entries = Object.entries(usageBySession)
      if (entries.length <= 200) return
      entries.sort((a, b) => (a[1].updatedAt || 0) - (b[1].updatedAt || 0))
      for (const [sid] of entries.slice(0, entries.length - 200)) delete usageBySession[sid]
    }

    function writeStatus() {
      try {
        writeFileSync(
          STATUS_PATH,
          JSON.stringify({ version: 1, updatedAt: Date.now(), state }, null, 2),
        )
      } catch (err) {
        console.error(`${LOG} status file: ${err?.message || err}`)
      }
    }

    let saveChain = Promise.resolve()
    function persist(saveUsage = false) {
      writeStatus()
      const snapshot = JSON.parse(JSON.stringify(state))
      if (saveUsage) pruneUsage()
      const usageSnapshot = saveUsage ? JSON.parse(JSON.stringify(usageBySession)) : null
      saveChain = saveChain
        .then(async () => {
          await ctx.storage.set("state", snapshot)
          if (usageSnapshot) await ctx.storage.set("usage", usageSnapshot)
        })
        .catch((err) => console.error(`${LOG} persist: ${err?.message || err}`))
      return saveChain
    }

    await persist(true)
    await refreshModels()

    // Refresca catálogo de modelos si el proveedor cambia.
    const controller = new AbortController()
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["provider.updated", "model.updated"],
          signal: controller.signal,
        })) {
          if (event?.type === "provider.updated" || event?.type === "model.updated") {
            await refreshModels()
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) console.error(`${LOG} events(models): ${err?.message || err}`)
      }
    })()

    // Mapea sesión -> último modelo free para poder atribuir fallos y tokens.
    await ctx.session.hook("model.request", (event) => {
      if (isFreeRef(event.model)) lastModelBySession.set(event.sessionID, fullRef(event.model))
      else lastModelBySession.delete(event.sessionID)
    })

    // Cuenta cada respuesta HTTP exitosa a un modelo free (incluye title/compact).
    await ctx.session.hook("http.response", async (event) => {
      if (!isFreeRef(event.model)) return
      const status = event.response?.status ?? 0
      if (status < 200 || status >= 400) return
      const now = Date.now()
      rollWindow(state, now)
      const ref = fullRef(event.model)
      state.requests += 1
      state.byModel[ref] = (state.byModel[ref] || 0) + 1
      lastModelBySession.set(event.sessionID, ref)
      await persist()
    })

    // Detecta el 429 de cuota free en el hook de reintento si llega ahí.
    await ctx.session.hook("retry", async (event) => {
      if (!isFreeLimitError(event.error)) return
      const now = Date.now()
      if (recordLimit(state, now, event.model)) await persist()
    })

    // Eventos: consumo de tokens y fallo terminal de cuota free.
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({
          types: ["session.usage.updated", "session.execution.failed"],
          signal: controller.signal,
        })) {
          const data = event?.data || {}
          if (event.type === "session.usage.updated") {
            const sid = data.sessionID
            if (!sid || !lastModelBySession.get(sid)) continue
            const now = Date.now()
            rollWindow(state, now)
            const t = data.tokens || {}
            const current = {
              input: Number(t.input) || 0,
              output: Number(t.output) || 0,
              cacheRead: Number(t.cache?.read) || 0,
              cacheWrite: Number(t.cache?.write) || 0,
            }
            const prev = usageBySession[sid]
            for (const key of ["input", "output", "cacheRead", "cacheWrite"]) {
              const diff = prev ? current[key] - prev[key] : current[key]
              if (diff > 0) state.tokens[key] += diff
            }
            usageBySession[sid] = { ...current, updatedAt: now }
            pruneUsage()
            await persist(true)
          } else if (event.type === "session.execution.failed") {
            if (!isFreeLimitError(data.error)) continue
            const now = Date.now()
            const ref = lastModelBySession.get(data.sessionID) || ""
            if (recordLimit(state, now, ref)) await persist()
          }
        }
      } catch (err) {
        if (!controller.signal.aborted) console.error(`${LOG} events(usage): ${err?.message || err}`)
      }
    })()

    // Aviso anticipado al agente: se inyecta en el contexto de cada llamada free.
    await ctx.session.hook("context", (event) => {
      if (!isFreeRef(event.model)) return
      cfg = loadConfig()
      const now = Date.now()
      rollWindow(state, now)
      const warn = warningFor(state, cfg, now, fullRef(event.model))
      if (warn) event.system.push({ type: "text", text: warn.text })
    })

    console.log(`${LOG} loaded · ventana ${new Date(windowFor().start).toISOString()} · tope inicial ${cfg.initialLimit}`)
    return () => controller.abort()
  },
})
