import { describe, expect, it } from 'vitest'
import { AUTOMATION_TEMPLATES } from './templates'
import { validateStepsForActivation, validateTriggerForActivation } from './validate'

describe('starter automation templates', () => {
  it('never seeds an add_tag step with an empty tag id', () => {
    for (const tpl of Object.values(AUTOMATION_TEMPLATES)) {
      for (const step of tpl.steps) {
        if (step.step_type === 'add_tag') {
          expect(step.step_config).toMatchObject({
            tag_id: expect.stringMatching(/\S/),
          })
        }
      }
    }
  })

  it('validates every starter template for activation', () => {
    for (const tpl of Object.values(AUTOMATION_TEMPLATES)) {
      expect(
        validateTriggerForActivation(tpl.trigger_type, tpl.trigger_config),
      ).toEqual([])
      expect(
        validateStepsForActivation(
          tpl.steps.map((s) => ({
            step_type: s.step_type,
            step_config: s.step_config as Record<string, unknown>,
          })),
        ),
      ).toEqual([])
    }
  })
})
