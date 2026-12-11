// app/api/estoque/route.ts
// Lê o estoque já calculado do Postgres (via endpoint HTTPS da VM). Zero regra de negócio aqui.
import { NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import https from 'https'
export interface EstoqueItem {
  productId: string
  sku: string
  produto: string
  marca: string
  atual: number
  estTristar: number
  estPanama: number          // já incluído no estoqueLogico (não somar de novo)
  estMemphis: number         // estoque em Memphis Colombia (saldo do controle manual; hoje só o produto 162)
  reservado: number
  disponivel: number
  minimo: number
  vendasSemInt: number
  mileSemInt: number
  tristarSemInt: number      // pedidos em rascunho na TriStar (também descontam do estoque)
  qtEnviada: number
  remessasNaoInt: number
  compras: number
  inicial: number
  eua: boolean               // pode vender nos EUA (lista abaixo)
  estoqueLogico: number
  status: string             // vem pronto do banco: OK ou NEG (estoque lógico negativo)
}
const API_URL = process.env.ESTOQUE_API_URL || 'https://173.254.245.217:8443/estoque'
const API_KEY = process.env.ESTOQUE_API_KEY || ''
function fetchEstoque(): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const req = https.request(API_URL, {
      method: 'GET',
      headers: { 'X-API-Key': API_KEY },
      rejectUnauthorized: false,
      timeout: 20000,
    }, res => {
      let body = ''
      res.on('data', c => (body += c))
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error(`API ${res.statusCode}: ${body.slice(0, 200)}`))
        try { resolve(JSON.parse(body)) } catch (e) { reject(e) }
      })
    })
    req.on('error', reject)
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.end()
  })
}
// O cadastro do banco ainda não tem a coluna marca: ela sai da sigla no começo do nome
// (ex.: "NRG OLEO FULL..." = Neurogan). Se o banco passar a mandar marca, ela vale no lugar.
const SIGLAS_MARCA: Record<string, string> = {
  NRG: 'Neurogan', NEUROGAN: 'Neurogan',
  BIOHEALTH: 'Biohealth',
  NANO: 'NanoLab', NANOLAB: 'NanoLab',
  CW: "Charlotte's Web",
  ELX: 'Elixinol',
  VDR: 'Veddara',
}
function marcaDoNome(nome: string): string {
  const sigla = nome.trim().toUpperCase().split(/[\s:]+/)[0] ?? ''
  return SIGLAS_MARCA[sigla] ?? 'Outras'
}
// Produtos liberados para os EUA (Broad, isolado e tópicos), definidos pelo Marcio em 10/12/2026 (+162 em 11/12).
// Os demais aparecem como NÃO. Para mudar a lista, edite estes códigos.
const EUA_SIM = new Set(['95', '121', '154', '162', '164', '167', '168', '170', '174'])
const n = (v: unknown): number => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
export async function GET() {
  const session = getSession()
  if (!session) return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })
  try {
    const rows = await fetchEstoque()
    const itens: EstoqueItem[] = rows.map(r => ({
      productId: String(r.product_id),
      sku: (r.sku_mile as string) ?? '',
      produto: (r.nome as string) ?? '',
      marca: String(r.marca ?? '').trim() || marcaDoNome(String(r.nome ?? '')),
      atual: n(r.est_mile),
      estTristar: n(r.est_tristar),
      estPanama: n(r.est_panama),   // ausente ou nulo = 0
      estMemphis: n(r.est_memphis), // ausente ou nulo = 0
      reservado: 0,
      disponivel: 0,
      minimo: 0,
      vendasSemInt: n(r.vendas_sem_int),
      mileSemInt: n(r.mile_sem_int),
      tristarSemInt: n(r.tristar_sem_int),
      qtEnviada: n(r.qt_enviada),
      remessasNaoInt: n(r.remessas_nao_env),
      compras: n(r.compras),
      inicial: n(r.inicial),
      eua: EUA_SIM.has(String(r.product_id)),
      estoqueLogico: n(r.estoque_logico),
      status: String(r.status ?? ''),
    }))
    return NextResponse.json({ itens }, { headers: { 'Cache-Control': 'no-store' } })
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 })
  }
}
