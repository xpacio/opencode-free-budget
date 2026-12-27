# opencode-free-budget

Local OpenCode plugin that tracks daily usage of free models and warns the agent before the
free quota runs out, so it can commit, write a handoff, and stop cleanly.

- No network calls.
- No extra model calls or tokens.
- Works with OpenCode's local plugin loader (server + TUI parts).
- Learns the real free limit after the first `429` and persists it in OpenCode storage.

## Install

```bash
git clone git@github.com:xpacio/opencode-free-budget.git \
  ~/.config/opencode/plugins/free-budget
```

Restart the OpenCode TUI so it loads the TUI command.

Optional config at `~/.config/opencode/free-budget.json`:

```json
{
  "initialLimit": 200,
  "warnRatio": 0.75,
  "stopRatio": 0.9,
  "limitsByModel": {}
}
```

## Usage

- `/free-status` opens a local dialog with the current window, request count, estimated remaining
  free requests, token stats, per-model counts, and learned limits.
- At `warnRatio` (default 75%) the plugin injects a context notice telling the agent to start
  wrapping up.
- At `stopRatio` (default 90%) it tells the agent to commit verified work, save a handoff, and stop
  starting new work.
- After a free-limit `429`, the notice says the limit has been reached for the current window.

The quota window resets daily at `00:40 UTC` (18:40 Mexico time). OpenCode does not expose the
exact free quota before it is hit, so `initialLimit` is a conservative estimate. Once a `429`
occurs, the plugin stores the observed limit per model and globally.

## Files

- `core.js`: pure window, limit learning, warning, and status formatting logic.
- `index.js`: server part (hooks, event subscription, persistence).
- `tui.js`: TUI part (`/free-status` dialog).
- `free-budget.status.json`: generated at runtime in `~/.config/opencode/` for the TUI display.

## License

MIT

