import { NextResponse } from 'next/server'
import {
  ForbiddenError,
  UnauthorizedError,
  toErrorResponse,
} from '@/lib/auth/account'
import {
  validateLocalTemplatePayload,
} from '@/lib/whatsapp/template-validators'
import {
  LOCAL_TEMPLATE_STATUS,
} from '@/lib/whatsapp/template-status-normalize'
import {
  readTemplatePayload,
  requireTemplateAdmin,
  templatePayloadColumns,
} from '@/lib/whatsapp/template-route-helpers'
import { getT } from '@/lib/i18n/translate'

const t = getT('Api')

/**
 * Per-template endpoint for local templates (WhatsApp Web / Baileys).
 *
 * PATCH  — validate against the product limits and save immediately;
 *          the template stays active (`APPROVED`, source `local`).
 *
 * DELETE — drop the local row.
 *
 * Both handlers require 'admin' (GHSA-m4fx-g6pr-hrw8): message templates
 * are settings-class data.
 */

// uuid v4 plus the looser shape Postgres gen_random_uuid emits.
// We don't need exhaustive RFC parsing — just enough to reject
// "../etc/passwd"-style payloads before they hit Supabase.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type TemplateIdContext = { params: Promise<{ id: string }> }

async function readTemplateId(
  context: TemplateIdContext,
): Promise<{ ok: true; id: string } | { ok: false; response: NextResponse }> {
  const { id } = await context.params
  if (!UUID_RE.test(id)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: t('templates.invalidId') },
        { status: 400 },
      ),
    }
  }
  return { ok: true, id }
}

export async function PATCH(request: Request, context: TemplateIdContext) {
  try {
    const parsedId = await readTemplateId(context)
    if (!parsedId.ok) return parsedId.response
    const { id } = parsedId
    const auth = await requireTemplateAdmin()
    if (!auth.ok) return auth.response
    const { supabase, accountId } = auth.ctx

    const body = await readTemplatePayload(request)
    if (!body.ok) return body.response
    const payload = body.payload

    const { data: existing, error: lookupErr } = await supabase
      .from('message_templates')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (lookupErr || !existing) {
      return NextResponse.json({ error: t('templates.notFound') }, { status: 404 })
    }

    try {
      validateLocalTemplatePayload(payload)
    } catch (e) {
      return NextResponse.json(
        { error: e instanceof Error ? e.message : t('templates.validationFailed') },
        { status: 400 },
      )
    }

    const { data: row, error: updErr } = await supabase
      .from('message_templates')
      .update({
        category: payload.category,
        ...templatePayloadColumns(payload),
        status: LOCAL_TEMPLATE_STATUS,
        source: 'local',
        meta_template_id: null,
        submission_error: null,
        rejection_reason: null,
      })
      .eq('id', id)
      .eq('account_id', accountId)
      .select()
      .single()

    if (updErr) {
      return NextResponse.json(
        { error: t('templates.editFailed') },
        { status: 500 },
      )
    }

    return NextResponse.json({
      success: true,
      template: row,
      dry_run: false,
      local: true,
    })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('Error editing template:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.editFailed'),
      },
      { status: 500 },
    )
  }
}

export async function DELETE(_request: Request, context: TemplateIdContext) {
  try {
    const parsedId = await readTemplateId(context)
    if (!parsedId.ok) return parsedId.response
    const { id } = parsedId
    const auth = await requireTemplateAdmin()
    if (!auth.ok) return auth.response
    const { supabase, accountId } = auth.ctx

    const { data: existing, error: lookupErr } = await supabase
      .from('message_templates')
      .select('id')
      .eq('id', id)
      .eq('account_id', accountId)
      .maybeSingle()
    if (lookupErr || !existing) {
      return NextResponse.json({ error: t('templates.notFound') }, { status: 404 })
    }

    const { error: delErr } = await supabase
      .from('message_templates')
      .delete()
      .eq('id', id)
      .eq('account_id', accountId)
    if (delErr) {
      return NextResponse.json(
        {
          error: t('templates.deletedLocalFailed', { message: delErr.message }),
        },
        { status: 500 },
      )
    }

    return NextResponse.json({
      success: true,
      dry_run: false,
      local: true,
    })
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) {
      return toErrorResponse(error)
    }
    console.error('Error deleting template:', error)
    return NextResponse.json(
      {
        error:
          error instanceof Error ? error.message : t('templates.deleteFailed'),
      },
      { status: 500 },
    )
  }
}
