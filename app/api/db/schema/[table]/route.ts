import { NextRequest, NextResponse } from 'next/server'
import { requireAuth } from '@/lib/api-auth'
import { agentSchema } from '@/lib/agent'

export async function GET(req: NextRequest, { params }: { params: { table: string } }) {
  const auth = requireAuth(req, ['admin'])
  if (auth instanceof NextResponse) return auth

  try {
    const columns = await agentSchema(params.table)
    return NextResponse.json({ columns })
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
