import { describe, expect, it } from "bun:test"
import { readdirSync, statSync } from "node:fs"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")

// Test files must live under tests/, never beside business code: the host loads
// every *.ts in gui/ as plugin source, so a stray *.test.ts there breaks the plugin.
function testFilesUnder(dir: string, out: string[] = []): string[] {
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const entry of entries) {
    if (entry === "node_modules" || entry === ".git" || entry === ".superpowers") continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) {
      if (entry === "tests") continue
      testFilesUnder(full, out)
    } else if (/\.(test|spec)\.(ts|tsx|js|jsx)$/.test(entry)) {
      out.push(full.slice(ROOT.length + 1).replace(/\\/g, "/"))
    }
  }
  return out
}

describe("test-file layout", () => {
  it("keeps every test file under tests/", () => {
    expect(testFilesUnder(ROOT)).toEqual([])
  })

  it("has tests in the expected subdirectories", () => {
    const top = readdirSync(join(ROOT, "tests"))
    expect(top).toContain("server")
    expect(top).toContain("gui")
  })
})
