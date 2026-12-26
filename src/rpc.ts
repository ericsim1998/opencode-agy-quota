import { Rpc } from "@opencode/plugin/rpc"

const bucketSchema = {
  type: "object",
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    window: { type: "string" },
    remainingPercent: { type: "number" },
    resetAt: { anyOf: [{ type: "number" }, { type: "null" }] },
  },
  required: ["id", "name", "window", "remainingPercent", "resetAt"],
  additionalProperties: false,
} as const

const groupSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    description: { type: "string" },
    buckets: { type: "array", items: bucketSchema },
  },
  required: ["name", "description", "buckets"],
  additionalProperties: false,
} as const

const snapshotSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean" },
    stale: { type: "boolean" },
    fetchedAt: { anyOf: [{ type: "number" }, { type: "null" }] },
    checkedAt: { type: "number" },
    error: { anyOf: [{ type: "string" }, { type: "null" }] },
    groups: { type: "array", items: groupSchema },
  },
  required: ["ok", "stale", "fetchedAt", "checkedAt", "error", "groups"],
  additionalProperties: false,
} as const

export const AgyQuotaRpc = Rpc.define({
  id: "agy-quota",
  methods: {
    getQuota: {
      input: {
        type: "object",
        properties: {
          force: { type: "boolean" },
        },
        additionalProperties: false,
      },
      output: snapshotSchema,
    },
  },
  events: {},
})
