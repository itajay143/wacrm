import { handleSessionCommand } from '@/lib/whatsapp/session-routes'

export async function POST() {
  return handleSessionCommand('disconnect')
}
