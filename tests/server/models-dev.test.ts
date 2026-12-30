import { describe, expect, it } from "bun:test"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import {
  catalogVersionOf,
  parseCatalogValue,
  readCatalog,
  readModelsDevCatalog,
  storageDir,
} from "../../src/server/models-dev"

const V11_KEY = "models-dev:v11:catalog"

function v11Value(providers: unknown[], version = "2.7.0"): string {
  return JSON.stringify({
    updatedAt: 1,
    digest: "d",
    version,
    base: gzipSync(Buffer.from(JSON.stringify(providers))).toString("base64"),
  })
}

const DEEPSEEK_PROVIDER = [
  {
    info: { id: "deepseek", name: "DeepSeek" },
    models: [
      {
        id: "deepseek-v4",
        modelID: "deepseek-v4",
        name: "DeepSeek V4",
        cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }],
      },
    ],
  },
]

describe("storageDir", () => {
  it("honours OPENCODE_STORAGE_DIR", () => {
    expect(storageDir({ OPENCODE_STORAGE_DIR: "/tmp/oc" }, "/home/u")).toBe("/tmp/oc")
  })
  it("honours XDG_DATA_HOME", () => {
    expect(storageDir({ XDG_DATA_HOME: "/xdg" }, "/home/u")).toBe(join("/xdg", "opencode"))
  })
  it("defaults to ~/.local/share/opencode", () => {
    expect(storageDir({}, "/home/u")).toBe(join("/home/u", ".local", "share", "opencode"))
  })
})

describe("parseCatalogValue", () => {
  it("decodes the v11 gzip+base64 array into the internal catalog", () => {
    const parsed = parseCatalogValue(v11Value(DEEPSEEK_PROVIDER))
    expect(parsed).toEqual({
      deepseek: {
        name: "DeepSeek",
        models: {
          "deepseek-v4": {
            name: "DeepSeek V4",
            cost: {
              text: {
                input: { price: 0.15, cache: { read: 0.003, write: 0 } },
                output: { price: 0.6 },
              },
            },
          },
        },
      },
    })
  })

  it("places cache pricing under text.input.cache", () => {
    const parsed = parseCatalogValue(v11Value(DEEPSEEK_PROVIDER))
    expect(parsed?.deepseek?.models?.["deepseek-v4"]?.cost?.text?.input?.cache).toEqual({
      read: 0.003,
      write: 0,
    })
  })

  it("returns null on malformed JSON", () => {
    expect(parseCatalogValue("not json")).toBe(null)
  })

  it("returns null on an invalid base64/gzip payload", () => {
    expect(parseCatalogValue(JSON.stringify({ version: "2.7.0", base: "not-base64!!" }))).toBe(null)
  })

  it("does not parse the legacy v4 body shape", () => {
    const inner = JSON.stringify({ deepseek: { models: {} } })
    expect(parseCatalogValue(JSON.stringify({ body: inner }))).toBe(null)
  })
})

describe("catalogVersionOf", () => {
  it("reads the outer version field", () => {
    expect(catalogVersionOf(v11Value([]))).toBe("2.7.0")
  })
  it("returns null when the version field is absent", () => {
    expect(catalogVersionOf(JSON.stringify({ base: "x" }))).toBe(null)
  })
})

describe("readCatalog", () => {
  it("returns ok with the parsed catalog when the v11 key holds a valid catalog", () => {
    const result = readCatalog({
      listKeys: () => [V11_KEY],
      readValue: () => v11Value(DEEPSEEK_PROVIDER),
    })
    expect(result.status).toBe("ok")
    expect(result.catalog).not.toBe(null)
    expect(result.catalog?.deepseek?.name).toBe("DeepSeek")
    expect(result.catalogVersion).toBe("v11（2.7.0）")
  })

  it("returns missing when no models-dev catalog key exists", () => {
    const result = readCatalog({ listKeys: () => [], readValue: () => null })
    expect(result.status).toBe("missing")
    expect(result.catalog).toBe(null)
    expect(result.catalogVersion).toBe(null)
  })

  it("returns version-mismatch when only the previous v10 key exists", () => {
    const result = readCatalog({
      listKeys: () => ["models-dev:v10:catalog"],
      readValue: () => JSON.stringify({ version: "2.6.9" }),
    })
    expect(result.status).toBe("version-mismatch")
    expect(result.catalog).toBe(null)
    expect(result.catalogVersion).toBe("v10（2.6.9）")
  })

  it("returns version-mismatch with the key suffix and outer version when only v4 exists", () => {
    const result = readCatalog({
      listKeys: () => ["models-dev:v4:catalog"],
      readValue: () => JSON.stringify({ version: "2.7.0", body: "{}" }),
    })
    expect(result.status).toBe("version-mismatch")
    expect(result.catalog).toBe(null)
    expect(result.catalogVersion).toBe("v4（2.7.0）")
  })

  it("returns unreadable when the v11 key exists but the value is corrupt", () => {
    const result = readCatalog({
      listKeys: () => [V11_KEY],
      readValue: () => "not json",
    })
    expect(result.status).toBe("unreadable")
    expect(result.catalog).toBe(null)
  })
})

describe("readModelsDevCatalog", () => {
  it("returns null instead of throwing when the database is missing", () => {
    expect(
      readModelsDevCatalog({
        listKeys: () => {
          throw new Error("SQLITE_CANTOPEN")
        },
      }),
    ).toBe(null)
  })
  it("returns the catalog on success", () => {
    const result = readModelsDevCatalog({
      listKeys: () => [V11_KEY],
      readValue: () => v11Value(DEEPSEEK_PROVIDER),
    })
    expect(result?.deepseek?.name).toBe("DeepSeek")
  })
})
