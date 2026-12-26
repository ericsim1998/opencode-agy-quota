# opencode-agy-quota

Antigravity/Gemini **account quota** plugin (`agy-quota`) for OpenCode Desktop (Rune 2.6.x). Adds a composer pill, popover, and `/agy-quota` command that show your remaining 5-hour and weekly allowance for the account signed in to the Antigravity CLI.

It is a companion to [`opencode-antigravity-acp`](https://www.npmjs.com/package/opencode-antigravity-acp) and does not modify it.

## Installation

Clone the plugin into your OpenCode plugins directory:

```sh
git clone https://github.com/ericsim1998/opencode-agy-quota.git ~/.config/opencode/plugins/agy-quota
```

Restart OpenCode Desktop and approve the plugin when prompted (Settings → Extensions → Plugins). Requires OpenCode Desktop (Rune 2.6.x), the `opencode-antigravity-acp` provider plugin, and the Antigravity CLI (`agy`) signed in.

## Usage

1. Make sure the Antigravity CLI is available and signed in:

   ```sh
   agy usage --json
   ```

2. Open a session with a model whose provider is `antigravity-acp`.
3. The composer pill shows the lowest remaining bucket, e.g. `Quota · 97%`.
4. Click the pill to open the popover:
   - one card per quota group (`Gemini Models`, `Claude and GPT models`)
   - per-bucket remaining percentage, progress bar, and reset time
   - a Refresh button to force a new check
5. Run `/agy-quota` (command title: **Antigravity: Check Quota**) to refresh and get a toast summary.

## Behaviour

- Data comes from `agy usage --json` (the account quota behind the CLI), not per-session token or context usage.
- Snapshot schema: `ok`, `stale`, `fetchedAt`, `checkedAt`, `error`, `groups[]` with `name`, `description`, and `buckets[]` (`id`, `name`, `window`, `remainingPercent`, `resetAt`).
- Server side caches successful results for 60 seconds and de-duplicates concurrent fetches. Force refreshes retry if an in-flight fetch fails.
- On failure, the last successful snapshot is kept and shown as **Stale** in the popover; the pill switches to an error style.
- The GUI auto-refreshes when an `antigravity-acp` model is selected or the model picker/routed session changes, with a 10 s error backoff and 1 s throttle.
- Reset times and the "Updated" label are rendered in your local machine timezone via Desktop's `I18n` service.

## Configuration

| Setting | Default | Purpose |
| --- | --- | --- |
| `AGY_BIN` env var | unset | Explicit path to the `agy` executable. If unset, `agy` is looked up on `PATH`, then in `~/.local/bin`, `~/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/opt/Antigravity/bin`, `/usr/bin`. |

Relative paths in `AGY_BIN` are used as given (resolved against the server process working directory).

## Files

- `src/index.ts` — server plugin entry; registers the `agy-quota` RPC domain.
- `src/rpc.ts` — RPC definition (`agy-quota` / `getQuota`) and JSON schemas.
- `src/quota.ts` — `agy` executable lookup, `usage --json` parser, error formatting, cached `QuotaService`.
- `gui/plugin.toml` — Desktop GUI manifest (contract `1.22`, capability `server-rpc`).
- `gui/init.ts` — self-contained Desktop GUI contribution (pill, popover, command, signals).
- `gui/tsconfig.json`, `tsconfig.json` — typechecking configs.

## Notes and limitations

- The Claude/GPT quota buckets currently omit `reset_time` in `agy usage --json`, so those rows show `Reset time unavailable`. The Gemini buckets include it.
- Quota is account-wide, so every session using `antigravity-acp` sees the same numbers.
- `agy` runs as a local subprocess with a 15 s timeout; the RPC call from the GUI times out at 25 s. A hung CLI surfaces as an error/stale state.
- Editing files under `gui/` changes the plugin hash the Desktop app trusts, so it may ask you to approve/reload the plugin again.
- Desktop trust, server load, and the live RPC were verified on Rune 2.6.7; the pill/popover rendering itself is verified visually in the app.
