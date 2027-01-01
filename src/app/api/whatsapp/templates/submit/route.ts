import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
} from '@/lib/auth/account'
import {
  validateLocalTemplatePayload,
  type TemplatePayload,
} from '@/lib/whatsapp/template-validators'
import { LOCAL_TEMPLATE_STATUS } from '@/lib/whatsapp/template-status-normalize'
import {
  readTemplatePayload,
  requireTemplateAdmin,
  templatePayloadColumns,
} from '@/lib/whatsapp/template-route-helpers'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

function buildTemplateRow(accountId: string, payload: TemplatePayload) {
  return {
    // Account tenancy — required NOT NULL on message_templates as
    // of migration 017. Without this an INSERT throws on the
    // not-null constraint.
    account_id: accountId,
    name: payload.name,
    category: payload.category,
    language: payload.language,
    ...templatePayloadColumns(payload),
    status: LOCAL_TEMPLATE_STATUS,
    meta_template_id: null,
    submission_error: null,
    rejection_reason: null,
  }
}

/**
 * Create a local template (WhatsApp Web / Baileys): validate against the
 * product limits, reject a duplicate name+language, and insert the row
 * as active (`APPROVED`, source `local`, no Meta id). Saved templates
 * are usable immediately — there is no approval lifecycle.
 */
async function createLocalTemplate(
  supabase: SupabaseClient,
  accountId: string,
  userId: string,
  payload: TemplatePayload,
) {
  try {
    validateLocalTemplatePayload(payload)
  } catch (e) {
    return NextResponse.json(
      { error: e instanceof Error ? e.message : t('templates.validationFailed') },
      { status: 400 },
    )
  }

  const { data: existing, error: existingErr } = await findExistingTemplate(
    supabase,
    accountId,
    payload,
  )
  if (existingErr) {
    return NextResponse.json({ error: t('templates.submitFailed') }, { status: 500 })
  }
  if (existing) {
    return NextResponse.json(
      {
        error: t('templates.alreadyExists', {
          name: payload.name,
          language: payload.language,
        }),
      },
      { status: 409 },
    )
  }

  const { data: row, error: saveErr } = await supabase
    .from('message_templates')
    .insert({
      ...buildTemplateRow(accountId, payload),
      source: 'local',
      last_submitted_at: null,
      user_id: userId,
    })
    .select()
    .single()

  if (saveErr) {
    return NextResponse.json(
      { error: t('templates.submitFailed') },
      { status: 500 },
    )
  }

  return NextResponse.json({
    success: true,
    template: row,
    dry_run: false,
    local: true,
  })
}

async function findExistingTemplate(
  supabase: SupabaseClient,
  accountId: string,
  payload: TemplatePayload,
) {
  return supabase
    .from('message_templates')
    .select('id')
    .eq('account_id', accountId)
    .eq('name', payload.name)
    .eq('language', payload.language)
    .maybeSingle<{ id: string }>()
}

export async function POST(request: Request) {
  try {
    const auth = await requireTemplateAdmin()
    if (!auth.ok) return auth.response
    const { supabase, accountId, userId } = auth.ctx

    const body = await readTemplatePayload(request)
    if (!body.ok) return body.response

    return await createLocalTemplate(supabase, accountId, userId, body.payload)
  } catch (error) {
    if (
      error instanceof UnauthorizedError ||
      error instanceof ForbiddenError
    ) {
      return toErrorResponse(error)
    }
    console.error('Error saving template:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.submitFailed'),
      },
      { status: 500 },
    )
  }
}
