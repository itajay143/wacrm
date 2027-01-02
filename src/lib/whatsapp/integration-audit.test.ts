import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const doc = readFileSync(
  join(root, 'docs/whatsapp-web-baileys-integration-audit.md'),
  'utf8'
)

// Phase 27: the project-wide integration audit is a living document. These
// checks keep its matrix complete and its cited evidence from rotting.
describe('docs: project-wide integration audit (Phase 27)', () => {
  it('lists all 47 feature areas in order', () => {
    const rows = [...doc.matchAll(/^\| (\d+) \| /gm)].map((m) => Number(m[1]))
    expect(rows).toEqual(Array.from({ length: 47 }, (_, i) => i + 1))
  })

  it('covers the required audit sections', () => {
    for (const heading of [
      '## 2. Static integration checks',
      '## 3. Feature-by-feature integration matrix',
      '## 4. No feature depends on the removed Cloud API',
      '## 5. Unsupported capabilities and reliable alternatives',
      '## 6. Unavoidable limitations',
    ]) {
      expect(doc).toContain(heading)
    }
  })

  it('cites only repository files that exist', () => {
    const tokens = new Set(
      [...doc.matchAll(/`([^`\n]+)`/g)].map((m) => m[1].trim())
    )
    const missing: string[] = []
    for (const token of tokens) {
      if (token.includes('{') || token.includes('*')) continue
      if (!/^(src|worker|scripts|docs|mcp-server|supabase)\//.test(token)) {
        continue
      }
      if (!/\.(ts|tsx|md|sql|mjs|mts|json|yml|yaml)$/.test(token)) continue
      if (!existsSync(join(root, token))) missing.push(token)
    }
    expect(missing).toEqual([])
  })

  it('records the reliable alternatives for unsupported capabilities', () => {
    for (const phrase of [
      'Local templates in `message_templates` are active immediately',
      'Baileys session health',
      'App-side guardrail enforced on every send path',
      'historical Meta media links are unavailable',
      'isIgnoredInboundChatJid',
      '`[Unsupported message type: <contentKey>]`',
    ]) {
      expect(doc).toContain(phrase)
    }
  })
})
