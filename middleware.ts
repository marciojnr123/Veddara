import { NextRequest, NextResponse } from 'next/server'

const PUBLIC_PATHS = ['/login', '/api/auth/login', '/api/health']

export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl

  // Arquivos estáticos do /public (logo, mapa do Mercado…) não são dados sensíveis:
  // liberados para todos, inclusive na tela de login (antes de entrar).
  const arquivoEstatico = !pathname.startsWith('/api/') && /\.[a-z0-9]+$/i.test(pathname)
  if (arquivoEstatico || PUBLIC_PATHS.some(p => pathname.startsWith(p))) {
    return NextResponse.next()
  }

  // Verifica apenas a presença do token (cookie ou header Bearer) — a validação
  // do JWT ocorre em Node.js dentro de cada API route / server component.
  const header = req.headers.get('authorization')
  const bearer = header?.startsWith('Bearer ') ? header.slice(7).trim() : undefined
  const token = req.cookies.get('auth_token')?.value || bearer
  if (!token) {
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })
    }
    return NextResponse.redirect(new URL('/login', req.url))
  }

  // Cargos com acesso restrito: só as abas listadas (páginas + APIs delas).
  // Lê o cargo do payload do JWT (sem verificar assinatura — só p/ gating de rota;
  // a validação real da assinatura ocorre nas API routes via getSession).
  const restrito = ACESSO_RESTRITO[rolePayload(token) ?? '']
  if (restrito) {
    const permitido =
      pathname.startsWith('/api/auth') ||
      restrito.abas.some(a => pathname.startsWith(a) || pathname.startsWith(`/api${a}`))
    if (!permitido) {
      if (pathname.startsWith('/api/')) {
        return NextResponse.json({ error: 'Acesso negado' }, { status: 403 })
      }
      return NextResponse.redirect(new URL(restrito.abas[0], req.url))
    }
  }

  // A Consulta (/dashboard) é só do admin, mas é para onde o login manda todo mundo:
  // os demais cargos seguem para a Comercial. As rotas /api/db/* validam o cargo de verdade.
  if (pathname.startsWith('/dashboard') && rolePayload(token) !== 'admin') {
    return NextResponse.redirect(new URL('/comercial', req.url))
  }

  return NextResponse.next()
}

// Abas liberadas por cargo restrito (a primeira é a página inicial do cargo).
// Os demais cargos seguem o menu normal.
const ACESSO_RESTRITO: Record<string, { abas: string[] }> = {
  estoque: { abas: ['/estoque', '/controle'] },
  so_estoque: { abas: ['/estoque'] },
  socio: { abas: ['/comercial', '/mercado', '/vendedores', '/estoque'] },
}

// Decodifica o payload do JWT (base64url) só para ler o cargo. Não valida assinatura.
function rolePayload(token: string): string | null {
  try {
    const part = token.split('.')[1]
    if (!part) return null
    const b64 = part.replace(/-/g, '+').replace(/_/g, '/')
    const json = atob(b64)
    return (JSON.parse(json)?.role as string) ?? null
  } catch {
    return null
  }
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
}
