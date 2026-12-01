import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/api-auth'
import { listSchemaTables } from '@/lib/agent'

export async function GET(req: NextRequest) {
  const auth = requireAuth(req, ['admin'])
  if (auth instanceof NextResponse) return auth

  try {
    const tables = await listSchemaTables()
    return NextResponse.json({ tables })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
