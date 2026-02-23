import type { Plugin } from 'vite'

/**
 * CJS-to-ESM Transformation Engine
 *
 * Intercepts CommonJS modules from known problematic Medusa dependencies
 * and wraps them in an ESM container with a minimal require shim.
 *
 * This prevents "SyntaxError: The requested module does not provide an export named 'default'"
 * when Vite serves dashboard files directly from node_modules/@medusajs/dashboard/src/
 *
 * Problematic dependencies are those that:
 * - Are CommonJS-only (no ESM export)
 * - Are imported by Medusa Dashboard components
 * - Bypass Vite's standard pre-bundling via absolute paths or @fs/
 */

// Internal Allowlist: Known problematic Medusa dependencies
// Add new packages here as issues are discovered
// Comprehensive list of known CommonJS dependencies in Medusa Dashboard v2.
export const CJS_ALLOWLIST = [
  // React and utility libraries
  'react-fast-compare',
  'shallowequal',
  'use-sync-external-store',
  'use-sync-external-store/shim',
  
  // Interface and clipboard utilities
  'copy-to-clipboard',
  
  // Assertion and warning modules
  'invariant',
  'tiny-invariant',
  'tiny-warning',
  
  // Data manipulation (Lodash)
  'lodash.debounce',
  'lodash.throttle',
  'lodash.merge',
  'lodash.omit',
  'lodash.pick',
  'lodash.isequal',
  'lodash.merge',
  'lodash.foreach',
  'lodash.findindex',
  
  // Text processing
  'remove-accents',
  
  // Styling utilities
  'clsx',
  'classnames',
  
  // Medusa core dependencies
  'qs',
  'deepmerge',
  'fast-equals',
  'toggle-selection',
]

/**
 * Creates the CJS transformation engine plugin.
 * 
 * This engine allows Medusa projects to handle legacy CommonJS dependencies
 * seamlessly within a modern Vite/ESM environment.
 *
 * @returns A Vite plugin that transforms CJS modules to ESM
 */
export function cjsTransformationEngine(): Plugin {
  // Track transformed modules for reporting and telemetry
  const transformedModules = new Set<string>()

  /**
   * Optimized Regex-based exporter.
   * Extracts named exports using pattern recognition to maintain 
   * high performance and zero external dependencies (no AST parser required).
   */
  function extractNamedExports(code: string): Set<string> {
    const names = new Set<string>()

    // Pattern 1: Object-based module.exports (e.g., module.exports = { a, b })
    const objMatch = code.match(/module\.exports\s*=\s*{([\s\S]*?)}/m)
    if (objMatch && objMatch[1]) {
      const body = objMatch[1]
      const parts = body.split(',')
      for (const part of parts) {
        const keyMatch = part.match(/\s*(?:['"]?([A-Za-z0-9_$]+)['"]?)\s*:/)
        if (keyMatch && keyMatch[1]) names.add(keyMatch[1])
      }
    }

    // Pattern 2: Property assignments (e.g., exports.foo = ... or module.exports.bar = ...)
    let expMatch: RegExpExecArray | null
    const reExports = /(?:module\.)?exports\.([A-Za-z0-9_$]+)\s*=\s*/g
    while ((expMatch = reExports.exec(code))) {
      const name = expMatch[1]
      if (name && !['default', '__esModule'].includes(name)) {
        names.add(name)
      }
    }

    // Pattern 3: Single variable assignment (e.g., module.exports = MyLibrary)
    const singleExportMatch = code.match(/module\.exports\s*=\s*([A-Za-z0-9_$]+)\s*(?:;|$)/m)
    if (singleExportMatch && singleExportMatch[1]) {
      const name = singleExportMatch[1]
      if (!['function', 'class', 'require', 'undefined', 'null'].includes(name)) {
        names.add(name)
      }
    }

    // Pattern 4: Direct function export (e.g., module.exports = function name() {})
    const namedFunctionMatch = code.match(/module\.exports\s*=\s*function\s+([A-Za-z0-9_$]+)/)
    if (namedFunctionMatch && namedFunctionMatch[1]) {
      names.add(namedFunctionMatch[1])
    }

    return names
  }

  return {
    name: 'unlock:cjs-transformer',
    // Apply transformation early in the Vite lifecycle to ensure ESM compatibility.
    enforce: 'pre',

    /**
     * Inspects and transforms CJS files into ESM wrappers.
     */
    transform(code: string, id: string) {
      try {
        if (!id || typeof id !== 'string' || !code || typeof code !== 'string') {
          return null
        }

        // Normalize file pathways for cross-platform compatibility
        const normalizedId = id.replace(/\\/g, "/").replace(/\?.*$/, "")

        if (!normalizedId.endsWith('.js')) {
          return null
        }

        const lowerId = normalizedId.toLowerCase()
        const match = CJS_ALLOWLIST.find((pkg) => {
          const pkgLower = pkg.toLowerCase()
          
          // Identify package boundaries across standard npm and pnpm structures.
          const parts = pkgLower.split('/')
          const pkgNameOnly = pkgLower.startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]

          const patterns = [
            `/${pkgLower}/`,
            `\\${pkgLower}\\`,
            `@fs/${pkgLower}/`,
            `@fs\\${pkgLower}\\`,
            `/node_modules/${pkgLower}/`,
            `\\node_modules\\${pkgLower}\\`,
            `/.pnpm/${pkgNameOnly}@`,
            `\\.pnpm\\${pkgNameOnly}@`,
            `.pnpm/${pkgNameOnly}@`,
          ]
          
          return patterns.some((pattern) => lowerId.includes(pattern)) && lowerId.includes(pkgLower)
        })

        if (!match) return null

        // Detect CommonJS usage patterns
        const hasCJSExports = code.includes("module.exports") || code.includes("exports.")
        if (!hasCJSExports) return null

        // Avoid re-processing files that are already using ESM syntax or are already wrapped
        if (/^\s*(import|export)\s/m.test(code)) return null
        if (code.includes('[Unlock Engine] CJS -> ESM Wrapper')) return null

        // Resolve bridge files: Handle simplified re-exports via direct require calls.
        const bridgeMatch = code.match(/module\.exports\s*=\s*require\s*\(['"](.*?)['"]\)/)
        if (bridgeMatch && bridgeMatch[1] && code.length < 500) {
          const target = bridgeMatch[1]
          const importTarget = target.endsWith('.js') ? target : `${target}.js`
          
          return {
            code: [
              `/* --- [Unlock Engine] CJS -> ESM Bridge (${match}) --- */`,
              `export * from ${JSON.stringify(importTarget)};`,
              `import _default from ${JSON.stringify(importTarget)};`,
              `export default _default;`,
              `export const __esModule = true;`
            ].join('\n'),
            map: null
          }
        }

        transformedModules.add(`${match} (${normalizedId})`)

        // Component construction: Wrapping the CJS code in an ESM-compatible execution context.
        const namedExports = extractNamedExports(code)
        const wrapperParts: string[] = [
          `/* --- [Unlock Engine] CJS -> ESM Wrapper (${match}) --- */`,
          `var module = { exports: {} };`,
          `var exports = module.exports;`,
          `var require = function(id) { return {}; };`,
          `(function(module, exports, require) {`,
          code,
          `})(module, module.exports, require);`,
        ]

        if (namedExports.size > 0) {
          for (const k of namedExports) {
            wrapperParts.push(`export const ${k} = (module.exports && typeof module.exports === 'object' && module.exports[${JSON.stringify(k)}]);`)
          }
        }

        // Standardized export interface for consumer compatibility.
        wrapperParts.push(`export default (module.exports && module.exports.default !== undefined) ? module.exports.default : module.exports;`)
        wrapperParts.push(`export const __esModule = true;`)

        return {
          code: wrapperParts.join("\n"),
          map: null,
        }
      } catch (err) {
        console.error('[Unlock Engine] Transform error:', {
          module: id,
          error: err instanceof Error ? err.message : String(err),
        })
        return null
      }
    },

    buildStart() {
      if (transformedModules.size > 0) {
        console.log('[Unlock Engine] Transformed', transformedModules.size, 'CJS module(s) to ESM')
      }
    }
  }
}
