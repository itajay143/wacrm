import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const root = process.cwd()
const providerDoc = readFileSync(join(root, 'docs/whatsapp-web-baileys.md'), 'utf8')

function section(doc: string, heading: string): string {
  const start = doc.indexOf(`## ${heading}\n`)
  if (start === -1) throw new Error(`missing section: ${heading}`)
  const rest = doc.slice(start + heading.length + 3)
  const next = rest.search(/\n## /)
  return next === -1 ? rest : rest.slice(0, next)
}

// Phase 22.5: every accepted protocol/out-of-scope limitation is documented
// with its concrete behavior, and the tests the docs cite actually exist.
const LIMITATIONS: Array<{ id: string; phrases: string[] }> = [
  { id: 'LIM-040', phrases: ['unofficial', 'pinned', 'token-bucket pacing'] },
  { id: 'LIM-041', phrases: ["status = 'APPROVED'", 'no Meta template id'] },
  { id: 'LIM-042', phrases: ['whatsapp_sessions', 'baileysHealthFromRow'] },
  {
    id: 'LIM-043',
    phrases: ['WHATSAPP_ENFORCE_24H_WINDOW', 'enforce_24h_window', 'guardrail'],
  },
  { id: 'LIM-045', phrases: ['webhook', 'active immediately'] },
  { id: 'LIM-047', phrases: ['isIgnoredInboundChatJid', 'Groups', 'newsletters'] },
  { id: 'LIM-048', phrases: ['syncFullHistory: false', 'append', 'messaging-history.set'] },
  { id: 'LIM-049', phrases: ['protocolMessage', 'append-only'] },
  { id: 'LIM-050', phrases: ['whatsapp_config.account_id', 'single-replica'] },
  { id: 'LIM-051', phrases: ['[Unsupported message type:', 'placeholder'] },
  {
    id: 'LIM-052',
    phrases: ['16 MB', '5 MB', 'WHATSAPP_MEDIA_CONCURRENCY', '60 s'],
  },
  { id: 'LIM-053', phrases: ['QrStore', '60 s TTL', 'memory only'] },
  { id: 'LIM-054', phrases: ['English', 'unknown provider codes pass through'] },
]

describe('docs: known limitations and accepted scope', () => {
  const sectionText = section(providerDoc, 'Known limitations and accepted scope')

  it('documents every accepted Phase 22.5 limitation', () => {
    for (const { id, phrases } of LIMITATIONS) {
      expect(sectionText).toContain(id)
      for (const phrase of phrases) {
        expect(sectionText).toContain(phrase)
      }
    }
  })

  it('points BSUID addressing at the contact identity section', () => {
    expect(sectionText).toContain('LIM-046')
    expect(sectionText).toContain('#contact-identity-baileys-only-rules-phase-223')
    expect(providerDoc).toContain('### Contact identity: Baileys-only rules (Phase 22.3)')
  })

  it('cites test files that exist in the repository', () => {
    const cited = [
      'worker/session.test.ts',
      'src/app/api/whatsapp/templates/local-mode.test.ts',
      'src/app/api/whatsapp/templates/submit/route.test.ts',
      'src/app/api/whatsapp/templates/[id]/route.test.ts',
      'src/lib/health/whatsapp-health.test.ts',
      'src/app/api/whatsapp/health/route.test.ts',
      'src/lib/whatsapp/session-window.test.ts',
      'src/lib/whatsapp/send-message.test.ts',
      'src/lib/flows/engine-send.baileys.test.ts',
      'src/lib/automations/engine-send.baileys.test.ts',
      'src/hooks/use-window-guardrail.test.tsx',
      'src/components/settings/whatsapp-config.test.tsx',
      'src/lib/whatsapp/baileys-events.test.ts',
      'worker/event-normalizer.test.ts',
      'worker/media.test.ts',
      'worker/embedded.test.ts',
      'src/lib/whatsapp/baileys-media.test.ts',
      'worker/qr.test.ts',
      'src/lib/whatsapp/worker-error-messages.test.ts',
    ]
    for (const file of cited) {
      expect(sectionText, `doc should cite ${file}`).toContain(file)
      expect(existsSync(join(root, file)), `${file} is cited but missing`).toBe(true)
    }
  })

  it('keeps the rollout guide and README aligned with the accepted scope', () => {
    const rollout = readFileSync(
      join(root, 'docs/whatsapp-web-baileys-rollout.md'),
      'utf8'
    )
    for (const phrase of ['history sync', 'groups', 'newsletters', 'multiple numbers']) {
      expect(rollout.toLowerCase()).toContain(phrase)
    }
    const readme = readFileSync(join(root, 'README.md'), 'utf8')
    expect(readme).toMatch(/ban\/ToS risk|ban\/ToS/i)
  })
})
