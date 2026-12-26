import { Plugin } from "@opencode/plugin"
import { QuotaService } from "./quota.js"
import { AgyQuotaRpc } from "./rpc.js"

export default Plugin.define({
  id: "agy-quota",
  async setup(ctx) {
    const service = new QuotaService()
    const registration = await ctx.rpc.register(AgyQuotaRpc, {
      async getQuota(input, context) {
        const force =
          input !== null && typeof input === "object" && (input as { force?: unknown }).force === true
        return service.getQuota({ force, signal: context.signal })
      },
    })
    return async () => {
      service.clearCache()
      await registration.dispose()
    }
  },
})
