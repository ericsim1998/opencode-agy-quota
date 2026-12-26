import { execFile } from "node:child_process"
import { accessSync, constants, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

export interface QuotaBucket {
  readonly id: string
  readonly name: string
  readonly window: string
  readonly remainingPercent: number
  readonly resetAt: number | null
}

export interface QuotaGroup {
  readonly name: string
  readonly description: string
  readonly buckets: readonly QuotaBucket[]
}

export interface QuotaSnapshot {
  readonly ok: boolean
  readonly stale: boolean
  readonly fetchedAt: number | null
  readonly checkedAt: number
  readonly error: string | null
  readonly groups: readonly QuotaGroup[]
}

export const NOT_FOUND_MESSAGE = "Antigravity CLI (agy) not found. Install it or set AGY_BIN to its executable path."
export const CANCELLED_MESSAGE = "Quota refresh was cancelled."

const MAX_DETAIL = 200
const MAX_RESPONSE = 300
const MAX_EXIT_DETAIL = 400
const NUMERIC_PATTERN = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

function truncate(text: string, max: number): string {
  const collapsed = collapse(text)
  if (collapsed.length <= max) return collapsed
  if (max <= 3) return collapsed.slice(0, Math.max(0, max))
  return `${collapsed.slice(0, max - 3).trimEnd()}...`
}

function asText(value: unknown): string {
  if (typeof value === "string") return value
  if (Buffer.isBuffer(value)) return value.toString("utf8")
  return ""
}

function windowRank(window: string): number {
  const lower = window.toLowerCase()
  if (lower === "5h") return 0
  if (lower === "weekly") return 1
  return 2
}

function parseFraction(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text || !NUMERIC_PATTERN.test(text)) return null
  const parsed = Number(text)
  return Number.isFinite(parsed) ? parsed : null
}

function parseResetTime(value: unknown): number | null {
  if (typeof value !== "string") return null
  const text = value.trim()
  if (!text) return null
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) ? parsed : null
}

function parseBucket(raw: unknown, groupName: string, index: number): QuotaBucket {
  const bucket = isRecord(raw) ? raw : {}
  const rawId = typeof bucket.id === "string" ? bucket.id.trim() : ""
  const windowName = typeof bucket.window === "string" ? bucket.window.trim() : ""
  const id = rawId || `${groupName}:${windowName || index + 1}`
  const fraction = parseFraction(bucket.remaining_fraction)
  if (fraction === null) {
    throw new Error(`Antigravity CLI returned an invalid remaining_fraction for quota bucket "${id}".`)
  }
  const rawName = typeof bucket.name === "string" ? bucket.name.trim() : ""
  const name = rawName || windowName || id
  const remainingPercent = Math.round(Math.min(1, Math.max(0, fraction)) * 10000) / 100
  return {
    id,
    name,
    window: windowName,
    remainingPercent,
    resetAt: parseResetTime(bucket.reset_time),
  }
}

export function parseUsageJson(stdout: string): QuotaGroup[] {
  const text = typeof stdout === "string" ? stdout.replace(/^\uFEFF/, "").trim() : ""
  if (!text) {
    throw new Error("Antigravity CLI returned no output while checking quota.")
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Antigravity CLI returned invalid JSON: ${truncate(message, MAX_DETAIL)}`)
  }

  if (!isRecord(parsed)) {
    throw new Error("Antigravity CLI returned invalid JSON: expected an object.")
  }

  const status = typeof parsed.status === "string" && parsed.status.trim() ? parsed.status.trim() : "UNKNOWN"
  if (status !== "SUCCESS") {
    const response = typeof parsed.response === "string" ? truncate(parsed.response, MAX_RESPONSE) : ""
    throw new Error(`Antigravity CLI quota check failed (${status})${response ? `: ${response}` : ""}`)
  }

  const command = isRecord(parsed.command) ? parsed.command : null
  const data = command && isRecord(command.data) ? command.data : null
  const rawGroups = data ? data.groups : undefined
  if (!Array.isArray(rawGroups) || rawGroups.length === 0) {
    throw new Error("Antigravity CLI returned no quota groups.")
  }

  const groups: QuotaGroup[] = []
  for (let groupIndex = 0; groupIndex < rawGroups.length; groupIndex += 1) {
    const group = isRecord(rawGroups[groupIndex]) ? (rawGroups[groupIndex] as Record<string, unknown>) : {}
    const rawGroupName = typeof group.name === "string" ? group.name.trim() : ""
    const name = rawGroupName || `Group ${groupIndex + 1}`
    const description = typeof group.description === "string" ? group.description.trim() : ""
    const rawBuckets = group.buckets
    if (!Array.isArray(rawBuckets) || rawBuckets.length === 0) {
      throw new Error(`Antigravity CLI returned no buckets for quota group "${name}".`)
    }
    const buckets = rawBuckets.map((rawBucket, bucketIndex) => parseBucket(rawBucket, name, bucketIndex))
    buckets.sort((a, b) => windowRank(a.window) - windowRank(b.window))
    groups.push({ name, description, buckets })
  }
  return groups
}

export interface ResolveBinaryOptions {
  readonly binary?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly homeDir?: string
  readonly exists?: (file: string) => boolean
}

function defaultExists(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    accessSync(file, constants.X_OK)
    return true
  } catch {
    return false
  }
}

function lookupExecutable(
  name: string,
  env: Readonly<Record<string, string | undefined>>,
  exists: (file: string) => boolean,
): string | null {
  if (name.includes("/") || name.includes("\\")) {
    return exists(name) ? name : null
  }
  const pathVar = env.PATH ?? ""
  for (const rawDir of pathVar.split(path.delimiter)) {
    const dir = rawDir.trim()
    if (!dir) continue
    const candidate = path.join(dir, name)
    if (exists(candidate)) return candidate
  }
  return exists(name) ? name : null
}

export function resolveAgyBinary(options: ResolveBinaryOptions = {}): string | null {
  const explicit = options.binary?.trim()
  if (explicit) return explicit

  const env = options.env ?? process.env
  const configured = env.AGY_BIN?.trim()
  if (configured) return configured

  const exists = options.exists ?? defaultExists
  const fromPath = lookupExecutable("agy", env, exists)
  if (fromPath) return fromPath

  const homeDir = options.homeDir ?? (env.HOME || os.homedir())
  const candidates = [
    path.join(homeDir, ".local", "bin", "agy"),
    path.join(homeDir, "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/opt/Antigravity/bin/agy",
    "/usr/bin/agy",
  ]
  for (const candidate of candidates) {
    const found = lookupExecutable(candidate, env, exists)
    if (found) return found
  }
  return null
}

export function formatExecError(error: unknown, timeoutMs: number): string {
  const err: Record<string, unknown> = isRecord(error)
    ? error
    : { message: typeof error === "string" ? error : String(error ?? "") }
  const name = typeof err.name === "string" ? err.name : ""
  const code = err.code
  const message = typeof err.message === "string" ? err.message : String(err.message ?? "")

  if (name === "AbortError" || code === "ABORT_ERR") {
    return CANCELLED_MESSAGE
  }
  if (code === "ENOENT") {
    return NOT_FOUND_MESSAGE
  }
  if (err.killed === true || code === "ETIMEDOUT") {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000))
    return `Antigravity CLI timed out after ${seconds}s while checking quota.`
  }
  if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" || /maxbuffer/i.test(message)) {
    return "Antigravity CLI produced too much output while checking quota."
  }
  if (typeof code === "number" && Number.isFinite(code)) {
    const rawDetail = collapse(asText(err.stderr)) || collapse(asText(err.stdout))
    const detail = truncate(rawDetail, MAX_EXIT_DETAIL)
    return `Antigravity CLI exited with code ${code}${detail ? `: ${detail}` : ""}`
  }
  const detail = truncate(message, MAX_EXIT_DETAIL)
  return `Failed to run Antigravity CLI: ${detail || "unknown error"}`
}

export interface ExecOptions {
  readonly signal?: AbortSignal
  readonly timeout: number
  readonly maxBuffer: number
}

export interface ExecResult {
  readonly stdout: string
  readonly stderr: string
}

export type ExecFn = (file: string, args: readonly string[], options: ExecOptions) => Promise<ExecResult>

function createAbortError(): Error {
  const error = new Error("The operation was aborted") as Error & { code?: string }
  error.name = "AbortError"
  error.code = "ABORT_ERR"
  return error
}

const defaultExec: ExecFn = (file, args, options) =>
  new Promise<ExecResult>((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(createAbortError())
      return
    }
    try {
      execFile(
        file,
        [...args],
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: options.timeout,
          maxBuffer: options.maxBuffer,
          signal: options.signal,
        },
        (error, stdout, stderr) => {
          if (error) {
            const failure = error as Error & {
              code?: unknown
              killed?: boolean
              stdout?: string
              stderr?: string
            }
            failure.stdout = typeof stdout === "string" ? stdout : String(stdout ?? "")
            failure.stderr = typeof stderr === "string" ? stderr : String(stderr ?? "")
            reject(failure)
            return
          }
          resolve({
            stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
            stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          })
        },
      )
    } catch (error) {
      reject(error)
    }
  })

export interface QuotaServiceOptions {
  readonly binary?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly cacheTtlMs?: number
  readonly now?: () => number
  readonly exec?: ExecFn
  readonly timeoutMs?: number
  readonly maxBuffer?: number
  readonly homeDir?: string
  readonly exists?: (file: string) => boolean
}

export interface GetQuotaOptions {
  readonly force?: boolean
  readonly signal?: AbortSignal
}

interface CacheEntry {
  readonly fetchedAt: number
  readonly groups: readonly QuotaGroup[]
}

function cloneGroups(groups: readonly QuotaGroup[]): QuotaGroup[] {
  return groups.map((group) => ({
    name: group.name,
    description: group.description,
    buckets: group.buckets.map((bucket) => ({ ...bucket })),
  }))
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message
  const text = typeof error === "string" ? error : String(error ?? "")
  return text.trim() || "Failed to check Antigravity quota."
}

export class QuotaService {
  private readonly options: QuotaServiceOptions
  private readonly cacheTtlMs: number
  private readonly now: () => number
  private readonly exec: ExecFn
  private readonly timeoutMs: number
  private readonly maxBuffer: number

  private cache: CacheEntry | null = null
  private lastError: string | null = null
  private successSeq = 0
  private inFlight: Promise<void> | null = null

  constructor(options: QuotaServiceOptions = {}) {
    this.options = options
    this.cacheTtlMs = options.cacheTtlMs ?? 60_000
    this.now = options.now ?? Date.now
    this.exec = options.exec ?? defaultExec
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.maxBuffer = options.maxBuffer ?? 4 * 1024 * 1024
  }

  async getQuota(request: GetQuotaOptions = {}): Promise<QuotaSnapshot> {
    const force = request.force === true
    const signal = request.signal

    if (!force) {
      if (this.isFresh()) {
        return this.snapshot(this.now())
      }
      const active = this.inFlight
      if (active) {
        await active
        return this.snapshot(this.now())
      }
      await this.startFetch(signal)
      return this.snapshot(this.now())
    }

    for (;;) {
      const active = this.inFlight
      if (active) {
        const before = this.successSeq
        await active
        if (this.successSeq !== before) {
          return this.snapshot(this.now())
        }
        continue
      }
      await this.startFetch(signal)
      return this.snapshot(this.now())
    }
  }

  clearCache(): void {
    this.cache = null
    this.lastError = null
  }

  private isFresh(): boolean {
    if (!this.cache) return false
    return this.now() - this.cache.fetchedAt < this.cacheTtlMs
  }

  private startFetch(signal?: AbortSignal): Promise<void> {
    const run = this.runFetch(signal)
    let slot: Promise<void>
    slot = run.finally(() => {
      if (this.inFlight === slot) this.inFlight = null
    })
    this.inFlight = slot
    return slot
  }

  private async runFetch(signal?: AbortSignal): Promise<void> {
    try {
      const groups = await this.fetchFresh(signal)
      this.cache = { fetchedAt: this.now(), groups }
      this.lastError = null
      this.successSeq += 1
    } catch (error) {
      this.lastError = errorMessage(error)
    }
  }

  private async fetchFresh(signal?: AbortSignal): Promise<QuotaGroup[]> {
    const binary = resolveAgyBinary({
      binary: this.options.binary,
      env: this.options.env,
      homeDir: this.options.homeDir,
      exists: this.options.exists,
    })
    if (!binary) {
      throw new Error(NOT_FOUND_MESSAGE)
    }
    let result: ExecResult
    try {
      result = await this.exec(binary, ["usage", "--json"], {
        signal,
        timeout: this.timeoutMs,
        maxBuffer: this.maxBuffer,
      })
    } catch (error) {
      throw new Error(formatExecError(error, this.timeoutMs))
    }
    return parseUsageJson(result.stdout)
  }

  private snapshot(checkedAt: number): QuotaSnapshot {
    const cache = this.cache
    const error = this.lastError
    return {
      ok: error === null && cache !== null,
      stale: error !== null && cache !== null,
      fetchedAt: cache ? cache.fetchedAt : null,
      checkedAt,
      error,
      groups: cache ? cloneGroups(cache.groups) : [],
    }
  }
}
