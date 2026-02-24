import path from "path"
import fs from "fs"
import { PLUGIN_NAME } from "./constants"

const PREFIX = `[${PLUGIN_NAME}]`

/**
 * Logger that only outputs when debug is enabled.
 */
export function createLogger(debug: boolean) {
  return {
    info(msg: string) {
      if (debug) console.log(`${PREFIX} ${msg}`)
    },
    warn(msg: string) {
      console.warn(`${PREFIX} ${msg}`)
    },
    error(msg: string) {
      console.error(`${PREFIX} ${msg}`)
    },
  }
}

export type Logger = ReturnType<typeof createLogger>

/**
 * Normalize a file path to forward slashes.
 */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/")
}

/**
 * Strip extension from a filename.
 */
export function stripExtension(filename: string): string {
  return filename.replace(/\.(tsx?|jsx?|mts|mjs|vue|svelte)$/, "")
}

/**
 * Generate an alias from a package name.
 * "@acme/dashboard" -> "~dashboard"
 * "@acme/ui" -> "~ui"
 * "my-lib" -> "~my-lib"
 */
export function generateAlias(packageName: string): string {
  const parts = packageName.split("/")
  const lastPart = parts[parts.length - 1]
  return `~${lastPart}`
}

/**
 * Collect CJS dependencies of a package that need pre-bundling.
 *
 * Reads the target package's package.json, iterates its dependencies,
 * and returns those that are NOT ESM (no `"type": "module"` in their
 * own package.json). These need to be in `optimizeDeps.include` so
 * Vite pre-bundles them instead of serving raw CJS to the browser.
 *
 * Skips `@types/*` and known type-only packages.
 */
export function collectCjsDeps(packageDir: string): string[] {
  const pkgJsonPath = path.join(packageDir, "package.json")
  if (!fs.existsSync(pkgJsonPath)) return []

  let pkgJson: Record<string, unknown>
  try {
    pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"))
  } catch {
    return []
  }

  const deps = pkgJson.dependencies as Record<string, string> | undefined
  if (!deps) return []

  const cjsDeps: string[] = []

  for (const depName of Object.keys(deps)) {
    // Skip type-only packages
    if (depName.startsWith("@types/")) continue

    // Find the dep's package.json — check sibling node_modules first (pnpm),
    // then fall back to cwd node_modules
    const depParts = depName.startsWith("@") ? depName.split("/") : [depName]
    const candidates = [
      path.join(packageDir, "node_modules", ...depParts, "package.json"),
      path.join(process.cwd(), "node_modules", ...depParts, "package.json"),
    ]

    let depPkgJson: Record<string, unknown> | null = null
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        try {
          depPkgJson = JSON.parse(fs.readFileSync(candidate, "utf-8"))
        } catch {
          continue
        }
        break
      }
    }

    if (!depPkgJson) continue

    // ESM packages have "type": "module" — skip them
    if (depPkgJson.type === "module") continue

    // Skip packages without a resolvable root entry.
    // Packages like @babel/runtime only expose deep imports (e.g. @babel/runtime/helpers/...)
    // and have no "." export — Vite crashes if we try to include them.
    if (!hasRootEntry(depPkgJson)) continue

    cjsDeps.push(depName)
  }

  return cjsDeps
}

/**
 * Check if a package has a resolvable root entry point.
 * Returns false for packages that only expose deep path imports
 * (like @babel/runtime which has no "." in exports).
 */
function hasRootEntry(pkgJson: Record<string, unknown>): boolean {
  // If exports map exists, it must have a "." entry
  const exports = pkgJson.exports
  if (exports !== undefined) {
    if (exports === null) return false
    if (typeof exports === "string") return true
    if (typeof exports === "object" && !Array.isArray(exports)) {
      return "." in (exports as Record<string, unknown>)
    }
    return Array.isArray(exports)
  }

  // No exports map — fall back to main/module/index
  if (pkgJson.main || pkgJson.module) return true

  return false
}
