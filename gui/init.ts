import plugin from "@opencode/plugin"
import ui from "@opencode/ui"

type Tone = "success" | "warning" | "danger" | "accent"

interface QuotaBucket {
  readonly id: string
  readonly name: string
  readonly window: string
  readonly remainingPercent: number
  readonly resetAt: number | null
}

interface QuotaGroup {
  readonly name: string
  readonly description: string
  readonly buckets: readonly QuotaBucket[]
}

interface QuotaSnapshot {
  readonly ok: boolean
  readonly stale: boolean
  readonly fetchedAt: number | null
  readonly checkedAt: number
  readonly error: string | null
  readonly groups: readonly QuotaGroup[]
}

interface QuotaState {
  data: QuotaSnapshot | null
  rpcError: string | null
  loading: boolean
}

const ACP_PROVIDER_ID = "antigravity-acp"
const CACHE_FRESH_MS = 60_000
const ERROR_BACKOFF_MS = 10_000
const ATTEMPT_THROTTLE_MS = 1_000
const MENU_FRESH_MS = 2_500
const MENU_TICK_MS = 15_000
const RPC_TIMEOUT_S = 25

function fmtErr(e: unknown): string {
  if (e instanceof Error) return e.message
  if (typeof e === "string") return e
  try {
    const s = JSON.stringify(e)
    return s === undefined ? String(e) : s
  } catch {
    return String(e)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function clampPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0
  return Math.max(0, Math.min(100, percent))
}

function percentLabel(percent: number): string {
  const value = clampPercent(percent)
  if (value >= 100) return "100%"
  if (value === 0) return "0%"
  if (value < 1) return "<1%"
  if (value < 10) return `${(Math.floor(value * 10) / 10).toFixed(1)}%`
  return `${Math.min(99, Math.round(value))}%`
}

function toneFor(percent: number): Tone {
  const value = clampPercent(percent)
  if (value > 30) return "success"
  if (value > 10) return "warning"
  return "danger"
}

function formatRemaining(milliseconds: number): string {
  const minutes = Math.max(0, Math.ceil(milliseconds / 60_000))
  const days = Math.floor(minutes / 1440)
  const hours = Math.floor((minutes % 1440) / 60)
  const mins = minutes % 60
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${mins}m`
  return `${mins}m`
}

// Use the host's I18n formatter so timestamps render in the local machine timezone
// and interface locale rather than relying on the GUI VM's own Date conversion.
function formatReset(resetAt: number | null, now: number, i18n: I18nService): string {
  if (resetAt === null || !Number.isFinite(resetAt)) return "Reset time unavailable"
  const remaining = resetAt - now
  const abs = i18n.Date(resetAt, "monthDayTime")
  if (remaining <= 0) return `Resetting now · ${abs}`
  return `Resets in ${formatRemaining(remaining)} · ${abs}`
}

function timeLabel(ms: number, i18n: I18nService): string {
  return i18n.Date(ms, "time")
}

function bucketLabel(bucket: QuotaBucket): string {
  const lower = bucket.window.trim().toLowerCase()
  if (lower === "weekly") return "Weekly"
  if (lower === "5h") return "5-hour"
  return bucket.window || bucket.name || bucket.id
}

function lowestBucket(groups: readonly QuotaGroup[]): { group: QuotaGroup; bucket: QuotaBucket } | null {
  let found: { group: QuotaGroup; bucket: QuotaBucket } | null = null
  for (const group of groups) {
    for (const bucket of group.buckets) {
      if (!found || bucket.remainingPercent < found.bucket.remainingPercent) {
        found = { group, bucket }
      }
    }
  }
  return found
}

function normalizeSnapshot(raw: unknown): QuotaSnapshot {
  const obj = isRecord(raw) ? raw : {}
  const groups: QuotaGroup[] = []
  if (Array.isArray(obj.groups)) {
    obj.groups.forEach((rawGroup, groupIndex) => {
      const group = isRecord(rawGroup) ? rawGroup : {}
      const rawName = typeof group.name === "string" ? group.name.trim() : ""
      const name = rawName || `Group ${groupIndex + 1}`
      const description = typeof group.description === "string" ? group.description.trim() : ""
      const buckets: QuotaBucket[] = []
      if (Array.isArray(group.buckets)) {
        group.buckets.forEach((rawBucket, bucketIndex) => {
          const bucket = isRecord(rawBucket) ? rawBucket : {}
          const window = typeof bucket.window === "string" ? bucket.window.trim() : ""
          const rawId = typeof bucket.id === "string" ? bucket.id.trim() : ""
          const id = rawId || `${name}:${window || bucketIndex + 1}`
          const rawBucketName = typeof bucket.name === "string" ? bucket.name.trim() : ""
          const bucketName = rawBucketName || window || id
          const remainingPercent =
            typeof bucket.remainingPercent === "number" && Number.isFinite(bucket.remainingPercent)
              ? Math.max(0, Math.min(100, bucket.remainingPercent))
              : 0
          const resetAt =
            typeof bucket.resetAt === "number" && Number.isFinite(bucket.resetAt) ? bucket.resetAt : null
          buckets.push({
            id,
            name: bucketName,
            window,
            remainingPercent,
            resetAt,
          })
        })
      }
      groups.push({ name, description, buckets })
    })
  }
  const error = typeof obj.error === "string" && obj.error ? obj.error : null
  const ok = obj.ok === true && error === null
  const stale = obj.stale === true && groups.length > 0
  const fetchedAt = typeof obj.fetchedAt === "number" && Number.isFinite(obj.fetchedAt) ? obj.fetchedAt : null
  const checkedAt = typeof obj.checkedAt === "number" && Number.isFinite(obj.checkedAt) ? obj.checkedAt : Date.now()
  return { ok, stale, fetchedAt, checkedAt, error, groups }
}

export default plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const I18n = ctx.GetService("I18n")
  const Toast = ctx.GetService("Toast")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")

  let disposed = false
  let rev = 0
  const redraw = ctx.CreateSignal()
  let pill: { Refresh(): void } = { Refresh() {} }

  let state: QuotaState = { data: null, rpcError: null, loading: false }
  let inFlight: Promise<void> | null = null
  let completedSeq = 0
  let lastAttemptAt = 0
  let lastFailedAt = 0
  let lastDirectory: string | undefined

  let lastMenuKey = ""
  let lastMenuRenderAt = 0
  let menuNow = 0
  let tickRev = 0
  let tickBaseline = 0
  let menuTicker: ReturnType<typeof setInterval> | null = null

  const bump = () => {
    rev += 1
    redraw.Fire()
  }

  function currentDirectory(): string | undefined {
    const dir = Composer.Directory() || Sessions.Routed()?.directory || lastDirectory || ""
    return dir || undefined
  }

  function clearMenuTicker() {
    if (menuTicker !== null) {
      clearInterval(menuTicker)
      menuTicker = null
    }
  }

  function ensureMenuTicker() {
    if (disposed || menuTicker !== null) return
    menuTicker = setInterval(() => {
      if (disposed) {
        clearMenuTicker()
        return
      }
      const now = Date.now()
      if (now - lastMenuRenderAt > MENU_FRESH_MS) {
        clearMenuTicker()
        return
      }
      if (now - tickBaseline >= MENU_TICK_MS) {
        tickBaseline = now
        tickRev += 1
      }
      menuNow = now
      redraw.Fire()
    }, 1000)
  }

  function noteMenuRender(sessionID: string, directory: string) {
    const now = Date.now()
    const key = sessionID + "\n" + directory
    const fresh = key !== lastMenuKey || now - lastMenuRenderAt > MENU_FRESH_MS
    lastMenuKey = key
    lastMenuRenderAt = now
    menuNow = now
    if (directory) lastDirectory = directory

    if (fresh) {
      tickRev += 1
      tickBaseline = now
      ensureMenuTicker()
      task.spawn(async () => {
        await startFetch(directory || undefined, true)
      })
    } else {
      ensureMenuTicker()
    }
  }

  async function rpcQuota(force: boolean, directory?: string): Promise<QuotaSnapshot> {
    const res = await Server.RpcAsync<unknown, { force: boolean }>("agy-quota", "getQuota", { force }, {
      directory,
      timeout: RPC_TIMEOUT_S,
    })
    if (!res.ok) throw new Error(res.error || res.text || "RPC failed")
    let json: unknown = res.json
    if (isRecord(json) && "output" in json) {
      json = json.output
    }
    return normalizeSnapshot(json)
  }

  async function performFetch(directory: string | undefined, force: boolean): Promise<void> {
    if (disposed) return
    state = { ...state, loading: true }
    bump()
    pill.Refresh()
    try {
      const data = await rpcQuota(force, directory)
      if (disposed) return
      completedSeq += 1
      state = { data, rpcError: null, loading: false }
      lastFailedAt = data.ok ? 0 : Date.now()
    } catch (err) {
      if (disposed) return
      state = { ...state, rpcError: fmtErr(err), loading: false }
      lastFailedAt = Date.now()
    } finally {
      if (!disposed) {
        bump()
        pill.Refresh()
      }
    }
  }

  function startFetch(directory: string | undefined, force: boolean): Promise<void> {
    if (disposed) return Promise.resolve()
    while (inFlight) {
      const active = inFlight
      if (!force) return active
      const seqBefore = completedSeq
      return active.then(() => {
        if (disposed) return
        if (completedSeq !== seqBefore) return
        return startFetch(directory, true)
      })
    }
    let resolveSlot!: () => void
    const slot = new Promise<void>((resolve) => {
      resolveSlot = resolve
    })
    inFlight = slot
    performFetch(directory, force)
      .catch(() => {})
      .finally(() => {
        if (inFlight === slot) inFlight = null
        resolveSlot()
      })
    return slot
  }

  function ensureAutoFetch(directory: string | undefined) {
    if (disposed || inFlight) return
    const now = Date.now()
    if (state.data?.ok && now - state.data.checkedAt < CACHE_FRESH_MS) return
    if (lastFailedAt > 0 && now - lastFailedAt < ERROR_BACKOFF_MS) return
    if (lastAttemptAt > 0 && now - lastAttemptAt < ATTEMPT_THROTTLE_MS) return
    lastAttemptAt = now
    task.spawn(async () => {
      await startFetch(directory, false)
    })
  }

  function renderMenuBody() {
    const now = menuNow || Date.now()
    const data = state.data
    const groups = data?.groups ?? []
    const loading = state.loading
    const errorText = state.rpcError || data?.error || null
    const staleWithGroups = data?.stale === true && groups.length > 0

    const children: any[] = []

    const headerChildren: any[] = [
      ui.text("Antigravity quota", { key: "title", size: 13, weight: 600, color: "text-strong", grow: 1 }),
    ]
    if (staleWithGroups) {
      headerChildren.push(ui.badge({ key: "stale", text: "Stale", variant: "warning" }))
    }
    children.push(
      ui.col({ key: "header", gap: 2 }, [
        ui.row({ key: "header-row", gap: 6, align: "center" }, headerChildren),
        ui.text("Remaining account allowance", { key: "subtitle", size: 11, color: "text-muted" }),
      ]),
    )

    if (staleWithGroups || errorText) {
      const warning = staleWithGroups
      const text = warning ? errorText || "Showing cached quota data." : (errorText as string)
      const fill = warning ? "status-warning-bg" : "status-danger-bg"
      const border = warning ? "status-warning" : "status-danger"
      const icon = warning ? "warning" : "circle-exclamation"
      children.push(
        ui.row(
          {
            key: "banner",
            role: "alert",
            label: text,
            gap: 6,
            align: "start",
            pad: 8,
            radius: 7,
            fill,
            border,
          },
          [
            ui.icon(icon, { key: "banner-icon", size: 14, color: border, mt: 1 }),
            ui.text(text, { key: "banner-text", size: 11, lineHeight: 15, wrap: true, grow: 1, color: border }),
          ],
        ),
      )
    }

    if (loading) {
      children.push(
        ui.row({ key: "loading", gap: 6, align: "center" }, [
          ui.loader({ key: "spinner", size: 14 }),
          ui.text(groups.length > 0 ? "Refreshing quota…" : "Checking quota…", {
            key: "loading-text",
            size: 11,
            color: "text-muted",
          }),
        ]),
      )
    }

    if (groups.length === 0 && !errorText && !loading) {
      children.push(
        ui.col(
          { key: "empty", gap: 6, align: "center", pad: 14, radius: 7, fill: "bg-base", border: "border-weak" },
          [
            ui.icon("brain", { key: "empty-icon", size: 22, color: "icon-weak" }),
            ui.text("No quota data yet", { key: "empty-title", size: 12, weight: 600, color: "text-strong" }),
            ui.text("Press Refresh to check your remaining Antigravity allowance.", {
              key: "empty-hint",
              size: 11,
              color: "text-muted",
              lineHeight: 15,
              wrap: true,
              textAlign: "center",
            }),
          ],
        ),
      )
    }

    groups.forEach((group, groupIndex) => {
      const bucketNodes: any[] = []
      group.buckets.forEach((bucket, bucketIndex) => {
        const percent = clampPercent(bucket.remainingPercent)
        const tone = toneFor(percent)
        const label = bucketLabel(bucket)
        const percentColor =
          tone === "success" ? "text-base" : tone === "warning" ? "status-warning" : "status-danger"
        bucketNodes.push(
          ui.col({ key: `bucket-${bucketIndex}-${bucket.id}`, gap: 5 }, [
            ui.row({ key: "bucket-head", gap: 6, align: "center" }, [
              ui.text(label, { key: "bucket-label", size: 12, weight: 500, color: "text-base", grow: 1 }),
              ui.text(`${percentLabel(percent)} left`, {
                key: "bucket-percent",
                size: 12,
                weight: 500,
                tabular: true,
                color: percentColor,
              }),
            ]),
            ui.progressBar({
              key: "bucket-bar",
              value: percent,
              max: 100,
              tone,
              height: 6,
              label: `${label}: ${percentLabel(percent)} remaining`,
            }),
            ui.text(formatReset(bucket.resetAt, now, I18n), {
              key: "bucket-reset",
              size: 11,
              color: "text-muted",
              tabular: true,
            }),
          ]),
        )
      })

      const cardChildren: any[] = [
        ui.text(group.name, { key: "group-name", size: 12, weight: 600, color: "text-strong" }),
      ]
      if (group.description) {
        cardChildren.push(
          ui.text(group.description, {
            key: "group-desc",
            size: 11,
            color: "text-muted",
            lineHeight: 15,
            maxLines: 2,
            wrap: true,
          }),
        )
      }
      cardChildren.push(ui.col({ key: "buckets", gap: 10 }, bucketNodes))

      children.push(
        ui.col(
          {
            key: `group-${groupIndex}-${group.name}`,
            gap: 8,
            pad: 8,
            radius: 7,
            fill: "bg-base",
            border: "border-weak",
          },
          cardChildren,
        ),
      )
    })

    const fetchedAt = data?.fetchedAt ?? null
    let statusText: string
    if (fetchedAt !== null) {
      const suffix = loading ? " · refreshing…" : data?.stale || errorText ? " · cached" : ""
      statusText = `Updated ${timeLabel(fetchedAt, I18n)}${suffix}`
    } else if (loading) {
      statusText = "Checking quota…"
    } else if (data?.error) {
      statusText = "No cached data"
    } else {
      statusText = "Not yet checked"
    }

    children.push(
      ui.col({ key: "footer", gap: 6, pt: 2 }, [
        ui.divider({ key: "footer-rule" }),
        ui.button({
          key: "refresh",
          text: loading ? "Refreshing…" : "Refresh",
          icon: "refresh",
          loading,
          disabled: loading,
          variant: "neutral",
          size: "small",
          w: "100%",
          onPress: () => {
            task.spawn(async () => {
              await startFetch(lastDirectory || undefined, true)
            })
          },
        }),
        ui.text(statusText, {
          key: "footer-status",
          size: 11,
          color: "text-faint",
          tabular: true,
          textAlign: "center",
        }),
      ]),
    )

    return ui.col({ key: "agy-pop", gap: 10, px: 4, py: 4, minW: 280, maxW: 360 }, children)
  }

  function ensureForComposer(force = false) {
    if (disposed) return
    if (Composer.Model()?.providerId !== ACP_PROVIDER_ID) return
    const dir = currentDirectory()
    if (dir) lastDirectory = dir
    if (force) {
      task.spawn(async () => {
        await startFetch(dir, true)
      })
    } else {
      ensureAutoFetch(dir)
    }
  }

  pill = ctx.AddComposerPill({
    id: "quota",
    order: -5,
    show(props) {
      const model = Composer.Model()
      if (model?.providerId !== ACP_PROVIDER_ID) return null
      if (!props.sessionId) return null

      const directory = props.directory || ""
      if (directory) lastDirectory = directory
      ensureAutoFetch(directory || undefined)

      const data = state.data
      const lowest = data ? lowestBucket(data.groups) : null
      const anyError = state.rpcError || data?.error || null

      let label: string
      let icon: string
      let title: string
      let tone: Tone | undefined
      if (lowest) {
        label = `Quota · ${percentLabel(lowest.bucket.remainingPercent)}`
        title = anyError
          ? `Antigravity quota — ${anyError}`
          : `Antigravity quota — ${percentLabel(lowest.bucket.remainingPercent)} left`
        tone = toneFor(lowest.bucket.remainingPercent)
        icon = anyError ? "circle-exclamation" : "brain"
      } else if (anyError) {
        label = "Quota · error"
        title = `Antigravity quota — ${anyError}`
        tone = "danger"
        icon = "circle-exclamation"
      } else {
        label = "Quota …"
        title = "Antigravity quota"
        tone = undefined
        icon = "brain"
      }
      return { label, icon, title, tone }
    },
    renderMenu(view, props) {
      const sessionID = props.sessionId
      if (!sessionID) return null
      const directory = props.directory || ""
      noteMenuRender(sessionID, directory)
      const version = String(rev) + ":" + String(tickRev)
      return view.Memo("agy-quota-menu-" + sessionID, version, () => renderMenuBody())
    },
  })

  ctx.AddCommand({
    id: "quota",
    title: "Antigravity: Check Quota",
    description: "Refresh and show your remaining Antigravity account allowance.",
    keywords: "antigravity agy gemini quota usage limits allowance",
    section: "session",
    slash: { name: "agy-quota" },
    async run() {
      if (disposed) return
      const directory = currentDirectory()
      if (directory) lastDirectory = directory
      await startFetch(directory, true)
      if (disposed) return
      const errorText = state.rpcError || state.data?.error || null
      if (!state.data?.ok || errorText) {
        Toast.Error("Antigravity quota refresh failed", errorText || "Could not read Antigravity quota.")
        return
      }
      const lowest = lowestBucket(state.data.groups)
      let summary: string
      if (lowest) {
        summary = `Lowest: ${lowest.group.name} · ${bucketLabel(lowest.bucket)} — ${percentLabel(
          lowest.bucket.remainingPercent,
        )} left`
      } else if (state.data.groups.length > 0) {
        summary = `${state.data.groups.length} quota groups available`
      } else {
        summary = "Quota refreshed"
      }
      Toast.Success("Antigravity quota", summary)
    },
  })

  Sessions.RoutedChanged.Connect(() => ensureForComposer())
  Composer.PickerChanged.Connect(() => ensureForComposer())
  Server.Connected.Connect((up) => {
    if (up) ensureForComposer(true)
  })
  ensureForComposer()

  ctx.Disposing.Connect(() => {
    disposed = true
    clearMenuTicker()
    state = { data: null, rpcError: null, loading: false }
    inFlight = null
    completedSeq = 0
    lastAttemptAt = 0
    lastFailedAt = 0
    lastDirectory = undefined
    lastMenuKey = ""
    lastMenuRenderAt = 0
    menuNow = 0
    tickRev = 0
    tickBaseline = 0
    pill = { Refresh() {} }
  })
})
