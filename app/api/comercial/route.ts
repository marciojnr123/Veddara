import { NextRequest, NextResponse } from 'next/server'
import { getSession } from '@/lib/auth'
import { agentQuery } from '@/lib/agent'

export interface DadosComercial {
  periodo: { inicio: string | null; fim: string | null }
  kpis: {
    faturamentoPeriodo: number
    faturamentoAnterior: number
    crescimentoPoP: number
    notasPeriodo: number
    pipelineAberto: number
    pipelineQtd: number
    clientesAtivos: number
    ticketMedio: number
    winRate: number
    faturamentoMeta: number   // faturamento do período SEM frete (para a meta)
  }
  mensal: Array<{ anomes: string; faturamento: number; notas: number }>
  diario: Array<{ dia: string; faturamento: number; notas: number }>
  granularidade: 'mensal' | 'diario'
  anual: Array<{ ano: string; faturamento: number; notas: number }>
  topClientes: Array<{ nome: string; faturamento: number; notas: number }>
  topVendedores: Array<{ nome: string; faturamento: number; notas: number }>
  topProdutos: Array<{ nome: string; faturamento: number }>
  funil: { convertidos: number; perdidos: number; abertos: number; valorPipeline: number }
  novosClientes: Array<{ ano: string; qtd: number }>
  // comparação do mês selecionado vs o mesmo mês no ano anterior (só quando 1 mês)
  compAnoAnterior: { labelAtual: string; labelAnterior: string; fatAtual: number; fatAnterior: number } | null
  // pedidos com plano de pagamento AMOSTRAS E REPOSIÇÕES (paciente, produto, qtd)
  // null = a consulta falhou (diferente de lista vazia)
  amostrasReposicoes: Array<{ paciente: string; produto: string; quantidade: number }> | null
  // judicialização por mês (todo o histórico); null = a consulta falhou
  judicializacaoMensal: Array<{ anomes: string; pedidos: number; quantidade: number }> | null
}

// PaymentTermId (UUID) das condições de pagamento — normalizado (só hex maiúsculo).
// A tabela de tradução não está na base de análise (ver memória consignado-aguardando-tabela).
const PT_AMOSTRAS = '8865622628AF4763B400ACBBD7BE0E0F'   // AMOSTRAS E REPOSIÇÕES (notas simbólicas R$ 0,01)
const PT_JUDICIAL = '2C70CBA5CC0A4DDCAAACD8F15E830D2F'   // JUDICIALIZAÇÃO
const HEXPT = (col: string) => `UPPER(REPLACE(CAST(${col} AS VARCHAR(64)),'-',''))`

// Faturamento igual ao BI: nota Status 1 ou 100 (inclui faturadas com NF pendente/999999),
// item Status 1 e ItemCode >= 1 (o item Status=1 descarta linhas de rascunho, evitando dobrar).
const ST = 'Status IN (1, 100)'
const ITEMF = 'AND ii.Status = 1 AND ii.ItemCode >= 1'
// Empresa (tenant) Veddara — a base de análise tem dados de várias empresas;
// sem este filtro o dash soma notas de outras empresas (igual o BI sempre filtra).
const EMPRESA_ID = '929577C5-3B2C-459C-973E-C46211B8B251'
const fEmp = `AND io.SystemCustomerId = '${EMPRESA_ID}'`

const num = (v: unknown): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const str = (v: unknown): string => String(v ?? '').trim()

// Categorização (igual à aba Vendedores): para os "tops" considerarmos só B2B e B2C,
// excluímos vendedores "sem representante" e parceiros.
function norm(s: string): string {
  return s.toUpperCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim()
}
const SEM = ['CARINA CAVALHEIRO', 'BIANCA MARIA PEREIRA DA COSTA', 'VENDAS DA VEDDARA'].map(norm)
const PARCEIRO = ['CANNACARE LLC', 'FLEXUS SOLUTION LLC', 'HEILEN', 'CANNECT SERVICOS DE INTERNET S/A', 'MYGRAZZ INTERMEDIACAO DE NEGOCIOS LTDA'].map(norm)
function ehExcluido(nome: string): boolean {
  const n = norm(nome)
  const bate = (x: string) => n === x || n.startsWith(x) || x.startsWith(n)
  return SEM.some(bate) || PARCEIRO.some(bate)
}

// Valida formato YYYY-MM-DD (evita injeção de SQL)
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
function validData(s: string | null): string | null {
  if (!s || !DATE_RE.test(s)) return null
  const d = new Date(s + 'T00:00:00')
  return Number.isNaN(d.getTime()) ? null : s
}
function toISO(d: Date): string {
  return d.toISOString().slice(0, 10)
}

export async function GET(req: NextRequest) {
  const session = getSession()
  if (!session) return NextResponse.json({ error: 'Não autenticado' }, { status: 401 })

  const { searchParams } = new URL(req.url)
  const inicio = validData(searchParams.get('inicio'))
  const fim = validData(searchParams.get('fim'))
  const temFiltro = !!(inicio && fim)
  // período de um único mês (filtro "Mês" ou DE/ATÉ dentro do mesmo mês) → usa faturamento diário
  const mesUnico = !!(inicio && fim && inicio.slice(0, 7) === fim.slice(0, 7))

  // Cláusula de período para colunas de data (data inclusiva no fim com +1 dia)
  const fimMais1 = fim ? toISO(new Date(new Date(fim + 'T00:00:00').getTime() + 86400000)) : null
  const fInvoice = temFiltro ? `AND io.DateInvoiceOrder >= '${inicio}' AND io.DateInvoiceOrder < '${fimMais1}'` : ''
  const fEstimate = temFiltro ? `AND eo.DateEstimateOrder >= '${inicio}' AND eo.DateEstimateOrder < '${fimMais1}'` : ''
  const fCliente = temFiltro ? `AND CreateDate >= '${inicio}' AND CreateDate < '${fimMais1}'` : ''

  // Período anterior de mesma duração (para comparação PoP), só quando há filtro
  let prevInicio: string | null = null, prevFim: string | null = null
  if (temFiltro) {
    const di = new Date(inicio + 'T00:00:00')
    const df = new Date(fim + 'T00:00:00')
    const dur = df.getTime() - di.getTime()
    prevFim = toISO(new Date(di.getTime() - 86400000))
    prevInicio = toISO(new Date(di.getTime() - 86400000 - dur))
  }

  // Mensal: dentro do filtro, ou últimos ~24 meses por padrão
  const fMensal = temFiltro
    ? `AND io.DateInvoiceOrder >= '${inicio}' AND io.DateInvoiceOrder < '${fimMais1}'`
    : `AND io.DateInvoiceOrder >= '2024-07-01'`

  try {
    // IDs de vendedores parceiro/sem-representante → excluídos dos "tops" (só B2B e B2C)
    let excludeSp = ''
    try {
      const qSp = await agentQuery(`SELECT sp.Id, sp.Firstname, sp.LastName FROM veddara.EZ_VEDDARA_SALE_SALESPERSON sp`, 3000)
      const ids = qSp.rows.filter(r => ehExcluido(`${str(r[1])} ${str(r[2])}`)).map(r => str(r[0])).filter(Boolean)
      if (ids.length) excludeSp = `AND io.SalespersonId NOT IN (${ids.map(x => `'${x}'`).join(',')})`
    } catch { /* sem exclusão se falhar */ }

    const queries = [
      // 0: faturamento + notas do período (+ faturamento sem frete, p/ a meta)
      agentQuery(`
        SELECT SUM(ii.TOTAL_SALE_PRICE) AS fat, COUNT(DISTINCT io.Id) AS notas,
               SUM(CASE WHEN UPPER(ii.Description) LIKE '%FRETE%' THEN 0 ELSE ii.TOTAL_SALE_PRICE END) AS fat_sem_frete
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice}`, 10),
      // 1: faturamento anual
      agentQuery(`
        SELECT YEAR(io.DateInvoiceOrder) AS ano, SUM(ii.TOTAL_SALE_PRICE) AS fat, COUNT(DISTINCT io.Id) AS notas
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice}
        GROUP BY YEAR(io.DateInvoiceOrder)
        ORDER BY ano`, 100),
      // 2: faturamento mensal
      agentQuery(`
        SELECT YEAR(io.DateInvoiceOrder)*100 + MONTH(io.DateInvoiceOrder) AS anomes,
               SUM(ii.TOTAL_SALE_PRICE) AS fat, COUNT(DISTINCT io.Id) AS notas
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fMensal}
        GROUP BY YEAR(io.DateInvoiceOrder)*100 + MONTH(io.DateInvoiceOrder)
        ORDER BY anomes`, 200),
      // 3: top clientes (só B2B e B2C)
      agentQuery(`
        SELECT TOP 5 c.Name AS nome, SUM(ii.TOTAL_SALE_PRICE) AS fat, COUNT(DISTINCT io.Id) AS notas
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        JOIN veddara.EZ_VEDDARA_CUSTOMER_CUSTOMER c ON io.CustomerId = c.Id
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice} ${excludeSp}
        GROUP BY c.Name
        ORDER BY fat DESC`, 50),
      // 4: top vendedores (só B2B e B2C)
      agentQuery(`
        SELECT TOP 5 sp.Firstname || ' ' || ISNULL(sp.LastName, '') AS nome,
               SUM(ii.TOTAL_SALE_PRICE) AS fat, COUNT(DISTINCT io.Id) AS notas
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        JOIN veddara.EZ_VEDDARA_SALE_SALESPERSON sp ON io.SalespersonId = sp.Id
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice} ${excludeSp}
        GROUP BY sp.Firstname, sp.LastName
        ORDER BY fat DESC`, 50),
      // 5: top produtos (sem frete)
      agentQuery(`
        SELECT TOP 5 ii.Description AS nome, SUM(ii.TOTAL_SALE_PRICE) AS fat
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice} AND UPPER(ISNULL(ii.Description, '')) NOT LIKE '%FRETE%'
        GROUP BY ii.Description
        ORDER BY fat DESC`, 50),
      // 6: funil de orçamentos (por data do orçamento)
      agentQuery(`
        SELECT eo.Status, COUNT(DISTINCT eo.Id) AS qtd, SUM(ei.TOTAL_SALE_PRICE) AS valor
        FROM veddara.EZ_VEDDARA_ESTIMATE_ORDER eo
        JOIN veddara.EZ_VEDDARA_ESTIMATE_ITEM ei ON eo.Id = ei.OrderId
        WHERE eo.SystemCustomerId = '${EMPRESA_ID}' ${fEstimate}
        GROUP BY eo.Status`, 50),
      // 7: clientes ativos (cadastral, não temporal)
      agentQuery(`
        SELECT COUNT(*) AS ativos FROM veddara.EZ_VEDDARA_CUSTOMER_CUSTOMER WHERE Status = 1 AND SystemCustomerId = '${EMPRESA_ID}'`, 10),
      // 8: novos clientes por ano
      agentQuery(`
        SELECT YEAR(CreateDate) AS ano, COUNT(*) AS qtd
        FROM veddara.EZ_VEDDARA_CUSTOMER_CUSTOMER
        WHERE CreateDate IS NOT NULL AND YEAR(CreateDate) >= 2020 AND SystemCustomerId = '${EMPRESA_ID}' ${fCliente}
        GROUP BY YEAR(CreateDate)
        ORDER BY ano`, 50),
    ]

    // 9: faturamento do período anterior (PoP), só quando há filtro
    if (temFiltro && prevInicio && prevFim) {
      const prevFimMais1 = toISO(new Date(new Date(prevFim + 'T00:00:00').getTime() + 86400000))
      queries.push(agentQuery(`
        SELECT SUM(ii.TOTAL_SALE_PRICE) AS fat
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} AND io.DateInvoiceOrder >= '${prevInicio}' AND io.DateInvoiceOrder < '${prevFimMais1}'`, 10))
    }

    // Faturamento diário (só quando o período é de um único mês)
    let idxDiario = -1
    if (mesUnico) {
      idxDiario = queries.length
      queries.push(agentQuery(`
        SELECT YEAR(io.DateInvoiceOrder)*10000 + MONTH(io.DateInvoiceOrder)*100 + DAY(io.DateInvoiceOrder) AS dia,
               SUM(ii.TOTAL_SALE_PRICE) AS fat, COUNT(DISTINCT io.Id) AS notas
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice}
        GROUP BY YEAR(io.DateInvoiceOrder)*10000 + MONTH(io.DateInvoiceOrder)*100 + DAY(io.DateInvoiceOrder)
        ORDER BY dia`, 100))
    }

    // Comparação ano anterior (mesmo mês/dias do ano passado) — só quando 1 mês
    let idxComp = -1
    if (mesUnico && inicio && fimMais1) {
      const prevIni = `${Number(inicio.slice(0, 4)) - 1}${inicio.slice(4)}`
      const prevFimM1 = `${Number(fimMais1.slice(0, 4)) - 1}${fimMais1.slice(4)}`
      idxComp = queries.length
      queries.push(agentQuery(`
        SELECT SUM(ii.TOTAL_SALE_PRICE) AS fat
        FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
        JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
        WHERE io.${ST} ${fEmp} ${ITEMF} AND io.DateInvoiceOrder >= '${prevIni}' AND io.DateInvoiceOrder < '${prevFimM1}'`, 10))
    }

    // Amostras e Judicialização ficam fora do Promise.all principal: se uma falhar,
    // só o quadro dela avisa, e o resto da aba carrega normal.
    const opcional = (nome: string, q: ReturnType<typeof agentQuery>) =>
      q.catch(e => { console.error(`[comercial] ${nome} falhou:`, e); return null })

    // Pedidos com plano AMOSTRAS E REPOSIÇÕES (respeita o filtro de período)
    const pAmostras = opcional('amostras', agentQuery(`
      SELECT c.Name AS paciente, ii.Description AS produto, SUM(ii.Quantity) AS qtd
      FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
      JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
      JOIN veddara.EZ_VEDDARA_CUSTOMER_CUSTOMER c ON io.CustomerId = c.Id
      WHERE io.${ST} ${fEmp} ${ITEMF} ${fInvoice}
        AND ${HEXPT('io.PaymentTermId')} = '${PT_AMOSTRAS}'
      GROUP BY c.Name, ii.Description
      ORDER BY qtd DESC`, 3000))

    // Judicialização por mês — todo o histórico (tendência ao longo dos meses)
    const pJudi = opcional('judicialização', agentQuery(`
      SELECT YEAR(io.DateInvoiceOrder)*100 + MONTH(io.DateInvoiceOrder) AS anomes,
             COUNT(DISTINCT io.Id) AS pedidos, SUM(ii.Quantity) AS qtd
      FROM veddara.EZ_VEDDARA_INVOICE_ORDER io
      JOIN veddara.EZ_VEDDARA_INVOICE_ITEM ii ON io.Id = ii.OrderId
      WHERE io.${ST} ${fEmp} ${ITEMF}
        AND ${HEXPT('io.PaymentTermId')} = '${PT_JUDICIAL}'
      GROUP BY YEAR(io.DateInvoiceOrder)*100 + MONTH(io.DateInvoiceOrder)
      ORDER BY anomes`, 500))

    const res = await Promise.all(queries)
    const [qPeriodo, qAnual, qMensal, qClientes, qVendedores, qProdutos, qFunil, qAtivos, qNovos, qPrev] = res
    const qDiario = idxDiario >= 0 ? res[idxDiario] : null
    const qComp = idxComp >= 0 ? res[idxComp] : null
    const [qAmostras, qJudi] = await Promise.all([pAmostras, pJudi])

    const faturamentoPeriodo = num(qPeriodo.rows[0]?.[0])
    const notasPeriodo = num(qPeriodo.rows[0]?.[1])
    const ticketMedio = notasPeriodo > 0 ? faturamentoPeriodo / notasPeriodo : 0

    // Crescimento PoP
    let faturamentoAnterior = 0
    let crescimentoPoP = 0
    if (temFiltro && qPrev) {
      faturamentoAnterior = num(qPrev.rows[0]?.[0])
      crescimentoPoP = faturamentoAnterior > 0
        ? ((faturamentoPeriodo - faturamentoAnterior) / faturamentoAnterior) * 100
        : 0
    } else {
      // Sem filtro: compara último ano vs penúltimo a partir do anual
      const anos = qAnual.rows.map(r => ({ ano: num(r[0]), fat: num(r[1]) })).sort((a, b) => b.ano - a.ano)
      const atual = anos[0]?.fat ?? 0
      const ant = anos[1]?.fat ?? 0
      faturamentoAnterior = ant
      crescimentoPoP = ant > 0 ? ((atual - ant) / ant) * 100 : 0
    }

    // Funil
    let convertidos = 0, perdidos = 0, abertos = 0, valorPipeline = 0
    for (const r of qFunil.rows) {
      const st = num(r[0]); const qtd = num(r[1]); const valor = num(r[2])
      if (st === 100) convertidos += qtd
      else if (st === 99) perdidos += qtd
      else if (st === 2 || st === 1) { abertos += qtd; valorPipeline += valor }
    }
    const winRate = (convertidos + perdidos) > 0
      ? (convertidos / (convertidos + perdidos)) * 100
      : 0

    // Comparação com o mesmo mês do ano anterior
    let compAnoAnterior: DadosComercial['compAnoAnterior'] = null
    if (mesUnico && qComp && inicio) {
      const MES = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez']
      const mi = Number(inicio.slice(5, 7)) - 1
      const ya = Number(inicio.slice(0, 4))
      compAnoAnterior = {
        labelAtual: `${MES[mi]}/${ya}`,
        labelAnterior: `${MES[mi]}/${ya - 1}`,
        fatAtual: faturamentoPeriodo,
        fatAnterior: num(qComp.rows[0]?.[0]),
      }
    }

    const dados: DadosComercial = {
      periodo: { inicio, fim },
      kpis: {
        faturamentoPeriodo,
        faturamentoAnterior,
        crescimentoPoP,
        notasPeriodo,
        pipelineAberto: valorPipeline,
        pipelineQtd: abertos,
        clientesAtivos: num(qAtivos.rows[0]?.[0]),
        ticketMedio,
        winRate,
        faturamentoMeta: num(qPeriodo.rows[0]?.[2]),
      },
      anual: qAnual.rows.map(r => ({ ano: str(r[0]), faturamento: num(r[1]), notas: num(r[2]) })),
      mensal: qMensal.rows.map(r => ({ anomes: str(r[0]), faturamento: num(r[1]), notas: num(r[2]) })),
      diario: qDiario ? qDiario.rows.map(r => ({ dia: str(r[0]), faturamento: num(r[1]), notas: num(r[2]) })) : [],
      granularidade: mesUnico ? 'diario' : 'mensal',
      topClientes: qClientes.rows.map(r => ({ nome: str(r[0]), faturamento: num(r[1]), notas: num(r[2]) })),
      topVendedores: qVendedores.rows.map(r => ({ nome: str(r[0]), faturamento: num(r[1]), notas: num(r[2]) })),
      topProdutos: qProdutos.rows.map(r => ({ nome: str(r[0]), faturamento: num(r[1]) })),
      funil: { convertidos, perdidos, abertos, valorPipeline },
      novosClientes: qNovos.rows.map(r => ({ ano: str(r[0]), qtd: num(r[1]) })),
      compAnoAnterior,
      amostrasReposicoes: !qAmostras ? null : qAmostras.rows
        .map(r => ({ paciente: str(r[0]) || '(sem nome)', produto: str(r[1]) || '—', quantidade: num(r[2]) }))
        .filter(x => x.quantidade > 0),
      judicializacaoMensal: !qJudi ? null : qJudi.rows
        .map(r => ({ anomes: str(r[0]), pedidos: num(r[1]), quantidade: num(r[2]) }))
        .filter(x => x.anomes),
    }

    return NextResponse.json(dados)
  } catch (e) {
    return NextResponse.json({ error: String(e) }, { status: 500 })
  }
}
