// @env node
import type { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

function hash(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

export function runtimeFiles(directory: string): Record<string, string> {
  const files: Array<[string, string]> = []
  const visit = (parent: string): void => {
    for (const entry of fs.readdirSync(parent, { withFileTypes: true })) {
      const file = path.join(parent, entry.name)
      if (entry.isDirectory()) {
        visit(file)
      }
      else if (entry.name.endsWith('.mjs')) {
        if (!entry.isFile())
          throw new Error(`Unexpected runtime module: ${file}`)
        files.push([path.relative(directory, file), hash(fs.readFileSync(file))])
      }
    }
  }
  visit(directory)
  const inventory = Object.fromEntries(files.sort(([left], [right]) => left.localeCompare(right, 'en')))
  if (!inventory['cli.mjs'] || !inventory['render-cli.mjs'])
    throw new Error(`Codex HUD runtime is incomplete: ${directory}`)
  // Check the emitted bundle's relative module links as well as its two
  // entrypoints. Shared chunks can be missing even if both entrypoints exist.
  for (const [name] of files) {
    const module = fs.readFileSync(path.join(directory, name), 'utf8')
    for (const [, reference, dynamicReference] of module.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:[^\s;][^\n;]*?\bfrom\s+)?["'](\.\.?\/[^"'\n]+\.mjs)["']|\bimport\(["'](\.\.?\/[^"'\n]+\.mjs)["']\)/g)) {
      const dependency = reference ?? dynamicReference
      if (dependency && !Object.hasOwn(inventory, path.normalize(path.join(path.dirname(name), dependency))))
        throw new Error(`Codex HUD runtime is missing a dependency referenced by ${name}: ${dependency}`)
    }
  }
  return inventory
}

export function runtimeFingerprint(files: Record<string, string>): string {
  return hash(JSON.stringify(Object.entries(files).sort(([left], [right]) => left.localeCompare(right, 'en'))))
}
