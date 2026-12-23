import { Rpc } from "@opencode/plugin/rpc"

/**
 * The RPC contract between this plugin's server part and its GUI part.
 *
 * Schemas are written as plain JSON Schema on purpose. The GUI bundle may only
 * import `@opencode/plugin/rpc`, which does not re-export `effect`, so an
 * Effect `Schema` here would not even bundle. JSON Schema also keeps both
 * sides' inferred types at `unknown`, which stops the GUI call from growing a
 * phantom required argument.
 *
 * This file must not import anything but `Rpc`: the server part runs it as
 * TypeScript directly, and the GUI part bundles it into a window.
 */
const nullableString = { type: ["string", "null"] } as const
const nullableNumber = { type: ["number", "null"] } as const
const limitKSchema = { type: "integer", minimum: 1, maximum: 20000 } as const

const siteEnum = { type: "string", enum: ["cn", "intl"] } as const
const checkinSchema = {
  type: "object",
  properties: {
    site: siteEnum,
    active: { type: "boolean" },
    checkedInToday: { type: "boolean" },
    pending: { type: "boolean" },
    credit: nullableNumber,
    fetchedAt: nullableString,
    stale: { type: "boolean" },
    error: nullableString,
  },
  required: ["site", "active", "checkedInToday", "pending", "credit", "fetchedAt", "stale", "error"],
  additionalProperties: false,
} as const
const travelSchema = {
  type: "object",
  properties: {
    site: siteEnum,
    active: { type: "boolean" },
    state: { type: "string", enum: ["idle", "traveling", "arrived", "done"] },
    canDepart: { type: "boolean" },
    canClaim: { type: "boolean" },
    rewardCredit: { type: "number" },
    arriveAt: nullableNumber,
    fetchedAt: nullableString,
    stale: { type: "boolean" },
    error: nullableString,
  },
  required: ["site", "active", "state", "canDepart", "canClaim", "rewardCredit", "arriveAt", "fetchedAt", "stale", "error"],
  additionalProperties: false,
} as const
const siteInfoSchema = {
  type: "object",
  properties: {
    site: siteEnum,
    available: { type: "boolean" },
    accounts: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, label: { type: "string" } },
        required: ["id", "label"],
        additionalProperties: false,
      },
    },
    activeId: nullableString,
  },
  required: ["site", "available", "accounts", "activeId"],
  additionalProperties: false,
} as const

export const CodebuddyQuota = Rpc.define({
  id: "codebuddy-quota",
  methods: {
    read: {
      input: {
        type: "object",
        properties: { site: siteEnum, accountId: nullableString },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          // `ok` is true whenever any reading was ever obtained; `stale` then
          // says whether the latest attempt to refresh it failed.
          ok: { type: "boolean" },
          stale: { type: "boolean" },
          // The answer came from the server's 30-second cache, so the numbers are
          // real but this call did not reach the upstream.
          cached: { type: "boolean" },
          ageSeconds: nullableNumber,
          remaining: nullableNumber,
          used: nullableNumber,
          total: nullableNumber,
          cycleStart: nullableString,
          cycleEnd: nullableString,
          resetAt: nullableString,
          // When the upstream call that produced these numbers succeeded.
          fetchedAt: nullableString,
          error: nullableString,
          // Which site these numbers belong to, and both sites' availability.
          site: siteEnum,
          sites: { type: "array", items: siteInfoSchema },
          // The active site's check-in state (null when unavailable).
          checkin: { type: ["object", "null"], properties: checkinSchema.properties, required: checkinSchema.required, additionalProperties: false },
          // The active site's cat-travel state (null when unavailable).
          travel: { type: ["object", "null"], properties: travelSchema.properties, required: travelSchema.required, additionalProperties: false },
          // Active model-level rate limits for this site (empty when none).
          rateLimits: {
            type: "array",
            items: {
              type: "object",
              properties: {
                site: siteEnum,
                accountId: { type: "string" },
                model: { type: "string" },
                message: { type: "string" },
                unlockAt: nullableNumber,
              },
              required: ["site", "accountId", "model", "message", "unlockAt"],
              additionalProperties: false,
            },
          },
        },
        required: ["ok", "stale", "cached", "site", "sites"],
        additionalProperties: false,
      },
    },
    login: {
      input: {
        type: "object",
        properties: { site: siteEnum },
        required: ["site"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: nullableString },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    config: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          refreshMinutes: { type: "number" },
          overwrite_config: { type: "boolean" },
          auto_activities: { type: "boolean" },
          contextK: { type: "number" },
          outputK: { type: "number" },
        },
        required: ["refreshMinutes", "overwrite_config", "auto_activities", "contextK", "outputK"],
        additionalProperties: false,
      },
    },
    setConfig: {
      input: {
        type: "object",
        // Every field is optional: a caller changes only what it touched. The
        // server preserves the other fields' current disk values, so a stale
        // value sent by a concurrent write can never overwrite a newer one.
        properties: {
          refreshMinutes: { type: "integer", minimum: 1, maximum: 30 },
          overwrite_config: { type: "boolean" },
          auto_activities: { type: "boolean" },
          contextK: limitKSchema,
          outputK: limitKSchema,
        },
        required: [],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          refreshMinutes: { type: "number" },
          overwrite_config: { type: "boolean" },
          auto_activities: { type: "boolean" },
          contextK: { type: "number" },
          outputK: { type: "number" },
          error: nullableString,
        },
        required: ["ok", "refreshMinutes", "overwrite_config", "auto_activities", "contextK", "outputK", "error"],
        additionalProperties: false,
      },
    },
    setModelMapping: {
      input: {
        type: "object",
        properties: {
          codebuddyId: { type: "string" },
          provider: { type: "string" },
          model: { type: "string" },
        },
        required: ["codebuddyId", "provider", "model"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: nullableString },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    setModelExcluded: {
      input: {
        type: "object",
        properties: { codebuddyId: { type: "string" }, excluded: { type: "boolean" } },
        required: ["codebuddyId", "excluded"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: nullableString },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    listModels: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          models: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                mapped: { type: "boolean" },
                excluded: { type: "boolean" },
                provider: nullableString,
                providerName: nullableString,
              },
              required: ["id", "name", "mapped", "excluded", "provider", "providerName"],
              additionalProperties: false,
            },
          },
        },
        required: ["models"],
        additionalProperties: false,
      },
    },
    listUnmapped: {
      input: { type: "object", properties: { site: siteEnum }, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          models: {
            type: "array",
            items: {
              type: "object",
              properties: { id: { type: "string" }, name: { type: "string" } },
              required: ["id", "name"],
              additionalProperties: false,
            },
          },
        },
        required: ["models"],
        additionalProperties: false,
      },
    },
    listModelsDev: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: {
          catalogStatus: { type: "string", enum: ["ok", "missing", "version-mismatch", "unreadable"] },
          supportedCatalogVersion: { type: "string" },
          catalogVersion: nullableString,
          providers: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                name: { type: "string" },
                models: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: { id: { type: "string" }, name: { type: "string" } },
                    required: ["id", "name"],
                    additionalProperties: false,
                  },
                },
              },
              required: ["id", "name", "models"],
              additionalProperties: false,
            },
          },
        },
        required: ["catalogStatus", "supportedCatalogVersion", "catalogVersion", "providers"],
        additionalProperties: false,
      },
    },
    checkinClaim: {
      input: {
        type: "object",
        properties: { site: siteEnum, accountId: nullableString },
        required: ["site"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          alreadyCheckedIn: { type: "boolean" },
          credit: { type: "number" },
          error: nullableString,
        },
        required: ["ok", "alreadyCheckedIn", "credit", "error"],
        additionalProperties: false,
      },
    },
    travelClaim: {
      input: {
        type: "object",
        properties: { site: siteEnum, accountId: nullableString },
        required: ["site"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" },
          credit: { type: "number" },
          error: nullableString,
        },
        required: ["ok", "credit", "error"],
        additionalProperties: false,
      },
    },
    travelDepart: {
      input: {
        type: "object",
        properties: { site: siteEnum, accountId: nullableString },
        required: ["site"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: nullableString },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    listAccounts: {
      input: { type: "object", additionalProperties: false },
      output: {
        type: "object",
        properties: { sites: { type: "array", items: siteInfoSchema } },
        required: ["sites"],
        additionalProperties: false,
      },
    },
    switchAccount: {
      input: {
        type: "object",
        properties: { site: siteEnum, id: { type: "string" } },
        required: ["site", "id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: nullableString },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
    renameAccount: {
      input: {
        type: "object",
        properties: { site: siteEnum, id: { type: "string" }, label: { type: "string" } },
        required: ["site", "id", "label"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          ok: { type: "boolean" }, label: { type: "string" }, error: nullableString,
        },
        required: ["ok", "label", "error"],
        additionalProperties: false,
      },
    },
    removeAccount: {
      input: {
        type: "object",
        properties: { site: siteEnum, id: { type: "string" } },
        required: ["site", "id"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { ok: { type: "boolean" }, error: nullableString },
        required: ["ok", "error"],
        additionalProperties: false,
      },
    },
  },
  events: {},
})
