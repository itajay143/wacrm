/**
 * Shared implementation for the admin-only WhatsApp Web session action
 * routes (connect / disconnect / logout / restart).
 */

import { NextResponse } from 'next/server'

import {
  ForbiddenError,
  UnauthorizedError,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account'
import { supabaseAdmin } from '@/lib/flows/admin-client'
import { getT } from '@/lib/i18n/translate'
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit'

import {
  enqueueAndDispatchSessionCommand,
  loadAccountProvider,
} from './session-commands'
import { localizeWorkerError } from './worker-error-messages'
import type { SessionCommandType } from './worker-protocol'

const t = getT('Api')

export async function handleSessionCommand(
  type: SessionCommandType
): Promise<NextResponse> {
  try {
    const { accountId, userId } = await requireRole('admin')

    const limit = checkRateLimit(
      `whatsapp-session:${type}:${userId}`,
      RATE_LIMITS.whatsappAdmin
    )
    if (!limit.success) return rateLimitResponse(limit)

    const db = supabaseAdmin()
    const account = await loadAccountProvider(db, accountId)
    if (!account) {
      console.error('Error loading whatsapp_config for session command:', accountId)
      return NextResponse.json(
        { error: t('common.internalServerError') },
        { status: 500 }
      )
    }
    if (account.provider !== 'baileys') {
      return NextResponse.json(
        { error: t('whatsappSession.notBaileys') },
        { status: 400 }
      )
    }

    // Fresh accounts have no whatsapp_config row until they connect;
    // provision it so the worker can load the account config when the
    // session command runs.
    if (!account.ownerUserId) {
      const { error: provisionError } = await db
        .from('whatsapp_config')
        .upsert(
          {
            account_id: accountId,
            user_id: userId,
            provider: 'baileys',
            status: 'disconnected',
          },
          { onConflict: 'account_id', ignoreDuplicates: true }
        )
      if (provisionError) {
        console.error('Error provisioning whatsapp_config row:', provisionError)
        return NextResponse.json(
          { error: t('whatsappConfig.saveFailed') },
          { status: 500 }
        )
      }
    }

    const result = await enqueueAndDispatchSessionCommand(db, {
      accountId,
      type,
      requestedBy: userId,
    })

    if (result.kind === 'executed') {
      return NextResponse.json({
        success: true,
        command_id: result.commandId,
        session: result.session,
      })
    }
    if (result.kind === 'queued') {
      return NextResponse.json(
        {
          success: true,
          queued: true,
          command_id: result.commandId,
        },
        { status: 202 }
      )
    }
    return NextResponse.json(
      {
        error: localizeWorkerError({ code: result.code, message: result.message }),
        code: result.code,
      },
      { status: result.httpStatus }
    )
  } catch (err) {
    if (err instanceof UnauthorizedError || err instanceof ForbiddenError) {
      return toErrorResponse(err)
    }
    console.error(`Error in WhatsApp session ${type}:`, err)
    return NextResponse.json(
      { error: t('common.internalServerError') },
      { status: 500 }
    )
  }
}
