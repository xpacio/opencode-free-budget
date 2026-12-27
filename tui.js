// free-budget TUI: muestra el estado en un diálogo local, sin llamadas al modelo.
import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"
import {
  DEFAULT_CONFIG,
  formatStatus,
  normalizeConfig,
  normalizeState,
  rollWindow,
} from "./core.js"

const CONFIG_PATH = join(homedir(), ".config", "opencode", "free-budget.json")
const STATUS_PATH = join(homedir(), ".config", "opencode", "free-budget.status.json")
const LOG = "[free-budget.tui]"

function buildStatus() {
  let rawCfg = {}
  try {
    rawCfg = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
  } catch (err) {
    if (err?.code !== "ENOENT") console.error(`${LOG} config: ${err?.message || err}`)
  }
  const cfg = normalizeConfig({ ...DEFAULT_CONFIG, ...rawCfg })
  const now = Date.now()
  let rawState = null
  try {
    rawState = JSON.parse(readFileSync(STATUS_PATH, "utf8"))
  } catch (err) {
    if (err?.code !== "ENOENT") console.error(`${LOG} status: ${err?.message || err}`)
  }
  const state = normalizeState(rawState?.state)
  rollWindow(state, now)
  return formatStatus(state, cfg, now, "")
}

export default Plugin.define({
  id: "free-budget.tui",
  setup(context) {
    context.keymap.layer(() => ({
      mode: "global",
      priority: 10,
      commands: [
        {
          id: "free-budget.status",
          title: "free-budget: estado de cupo free",
          group: "free-budget",
          palette: true,
          suggested: true,
          slash: { name: "free-status", arguments: false },
          run: async () => {
            await context.ui.dialog.alert({ title: "free-budget", message: buildStatus() })
          },
        },
      ],
    }))
  },
})
