// ============================================================================
// paolito · Gran Paolo · versao 45 (= v43 + sem desconto no Pix quando pct_pix = 0; v43: mensagem pronta da Tribus "Ola, NOME DA EMPRESA! Comprei..." nao vira o nome do cliente; v42: texto do pedido do SITE nao vira pedido novo; trava de pedido recente do site/PDV; nome do pedido nunca vira o comprador da Tribus; v41: teto de uso do saldo por pedido: 30% dos itens, max R$ 45; v40: voucher Tribus: avisa que Pix online nao serve e anota na observacao; v39: economia, cache do texto fixo da IA; v38: junta mensagens seguidas, ignora figurinha, recado ao motoqueiro vira observacao, chama a equipe quando o cliente tem dificuldade)
// O "cerebro" do robo de pedidos do WhatsApp (IA da Anthropic).
// Quem chama e o whatsapp-robo: ele entrega a mensagem do cliente aqui e
// manda de volta ao WhatsApp o que o Paolito responder.
//
// REGRA DE OURO: a IA conversa, mas NUNCA calcula preco. Preco, taxa, desconto
// e total saem do banco, calculados pelo codigo (funcoes abaixo).
//
// Segredos (Supabase > Edge Functions > Secrets):
//   ANTHROPIC_API_KEY   chave da API da Anthropic (ja cadastrada)
//   ROBO_CHAVE          a mesma senha que o whatsapp-robo ja usa
// (SUPABASE_URL e SUPABASE_SERVICE_ROLE_KEY o Supabase ja entrega sozinho.)
// ============================================================================

const LOJA = 'gran-paolo';
const SITE = 'https://pedidos.granpaolopizzaria.com.br';
const TELEFONE_LIGACAO = '(84) 99671-8998';
const MAX_HISTORICO = 24;       // mensagens guardadas por cliente
const MAX_VOLTAS = 8;           // quantas vezes a IA pode usar ferramentas numa resposta
const PRECO_IN_POR_MILHAO = 3;  // estimativa (US$) para a trava de gasto
const PRECO_OUT_POR_MILHAO = 15;
const PRECO_CACHE_ESCRITA_POR_MILHAO = 3.75;  // 1,25x o preco de entrada
const PRECO_CACHE_LEITURA_POR_MILHAO = 0.30;  // 0,1x o preco de entrada (e aqui que a economia acontece)
function custoUsd(tin: number, tout: number, cw: number, cr: number): number {
  return (tin * PRECO_IN_POR_MILHAO + tout * PRECO_OUT_POR_MILHAO + cw * PRECO_CACHE_ESCRITA_POR_MILHAO + cr * PRECO_CACHE_LEITURA_POR_MILHAO) / 1_000_000;
}

const RE_DIZ_REGISTRADO = /(pedido|ele)[^.!?\n]{0,40}\b(registrad|confirmad)|registrei (seu|o) pedido|qr code[^.!?\n]{0,50}(vem|segue|logo|a seguir)/i;

const env = (k: string): string =>
  ((globalThis as any).Deno ? (globalThis as any).Deno.env.get(k) : (globalThis as any).process?.env?.[k]) || '';

// ---------------------------------------------------------------- utilidades
// celular brasileiro sem o 9 extra (10 digitos) -> com o 9, que e como o site e o cadastro guardam
export function telComNove(t: string): string {
  const d = String(t || '').replace(/\D/g, '').replace(/^55(?=\d{10,11}$)/, '');
  return /^\d{2}[6-9]\d{7}$/.test(d) ? d.slice(0, 2) + '9' + d.slice(2) : d;
}

export const norm = (s: unknown): string =>
  String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
const r2 = (n: number): number => Math.round((n + Number.EPSILON) * 100) / 100;
export const brl = (n: number): string => 'R$ ' + r2(n).toFixed(2).replace('.', ',');
const ehPizzaNome = (nome: string): boolean => /pizza|meio a meio/i.test(String(nome || ''));

export const PAGAMENTOS: Record<string, { rotulo: string; texto: string }> = {
  pix_agora:    { rotulo: 'Pix online (QR Code)',            texto: 'Pix agora, pelo WhatsApp' },
  pix_retirada: { rotulo: 'Pix',                             texto: 'Pix pessoalmente (na entrega/retirada)' },
  dinheiro:     { rotulo: 'Dinheiro',                        texto: 'Dinheiro' },
  credito:      { rotulo: 'Cartão de crédito (maquininha)',  texto: 'Cartão (levamos a maquininha)' },
  debito:       { rotulo: 'Cartão de débito (maquininha)',   texto: 'Cartão de débito (levamos a maquininha)' },
};
export const MODALIDADES = ['Retirada', 'Drive-thru', 'Entrega'];

// ---------------------------------------------------------------- banco
async function rpc(nome: string, corpo: unknown): Promise<any> {
  const chave = env('SUPABASE_SERVICE_ROLE_KEY');
  const r = await fetch(`${env('SUPABASE_URL')}/rest/v1/rpc/${nome}`, {
    method: 'POST',
    headers: { apikey: chave, Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(corpo),
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`banco (${nome}): ${r.status} ${t.slice(0, 300)}`);
  return t ? JSON.parse(t) : null;
}


// v42: acha pedido recente (nao cancelado) deste telefone, direto no banco. Usado para (a) reconhecer o texto que o SITE manda ao WhatsApp
// e (b) nao gravar um segundo pedido por cima de um que o cliente acabou de fazer pelo site/caixa.
async function pedidoRecente(telefone: string, minutos: number, soForaDoRobo: boolean): Promise<any | null> {
  try {
    const chave = env('SUPABASE_SERVICE_ROLE_KEY');
    const fim = String(telefone || '').replace(/\D/g, '').slice(-8);
    if (fim.length < 8) return null;
    const desde = new Date(Date.now() - minutos * 60 * 1000).toISOString();
    const url = `${env('SUPABASE_URL')}/rest/v1/pedidos?loja_id=eq.${LOJA}&telefone=like.*${fim}&criado_em=gte.${encodeURIComponent(desde)}&order=criado_em.desc&limit=8&select=*`;
    const r = await fetch(url, { headers: { apikey: chave, Authorization: `Bearer ${chave}` } });
    if (!r.ok) { console.error('pedidoRecente http', r.status); return null; }
    const lista: any[] = await r.json();
    for (const p of lista) {
      if (/cancel/i.test(String(p.status || ''))) continue;
      if (soForaDoRobo && /\[Paolito\]/i.test(String(p.obs || ''))) continue;
      return p;
    }
    return null;
  } catch (e) { console.error('pedidoRecente falhou', String((e as Error).message).slice(0, 150)); return null; }
}
const numeroDoPedido = (p: any): string => String(p?.numero ?? p?.numero_dia ?? p?.num ?? '').trim();

// ---------------------------------------------------------------- cardapio
export type Cardapio = any;

export function textoCardapio(c: Cardapio): string {
  const linhas: string[] = [];
  for (const cat of c.categorias || []) {
    for (const p of cat.produtos || []) {
      if (!p.disponivel && !p.esgotado) continue;                 // fora do dia/horario: nem aparece
      const tams = (p.tamanhos || []).map((t: any) => `${t.nome} ${brl(Number(t.preco))}`).join(', ');
      if (!tams) continue;
      const flag = p.esgotado ? ' [ESGOTADO HOJE]' : '';
      linhas.push(`- [${cat.tipo === 'pizza' ? (cat.slug === 'doce' ? 'pizza doce' : 'pizza salgada') : cat.nome}] ${p.nome} (codigo: ${p.slug}) — ${tams}${flag}${p.descricao ? ' — ' + p.descricao : ''}`);
    }
  }
  const bordas = (c.bordas || []).filter((b: any) => Number(b.preco) > 0).map((b: any) => `${b.nome} +${brl(Number(b.preco))}`).join(', ');
  const bairros = (c.bairros || []).map((b: any) => `${b.nome} (taxa ${brl(Number(b.taxa))})`).join('; ');
  return `PRODUTOS:\n${linhas.join('\n')}\n\nBORDAS (qualquer pizza; doce combina com chocolate, salgada com catupiry): ${bordas || 'nenhuma'}\n\nBAIRROS DE ENTREGA E TAXAS: ${bairros}`;
}

function achaProduto(c: Cardapio, ref: unknown): { p: any; cat: any } | null {
  const n = norm(ref);
  if (!n) return null;
  let porNome: { p: any; cat: any } | null = null;
  for (const cat of c.categorias || []) {
    for (const p of cat.produtos || []) {
      if (norm(p.slug) === n || norm(p.slug).replace(/ /g, '') === n.replace(/ /g, '')) return { p, cat };
      if (!porNome && (norm(p.nome) === n || norm('pizza ' + p.nome) === n)) porNome = { p, cat };
    }
  }
  return porNome;
}

// Promocoes que valem agora (mesma regra do site: disponivel, nao travada por codigo, vale para a modalidade)
export function promosDisponiveis(c: Cardapio, modalidade: string | null): any[] {
  const travadas: string[] = Array.isArray(c?.__travadas) ? c.__travadas : [];
  return (c?.promocoes || []).filter((pm: any) =>
    pm.disponivel && !travadas.includes(pm.slug) &&
    (!modalidade || !Array.isArray(pm.canais) || !pm.canais.length || pm.canais.includes(modalidade)));
}
export function textoPromos(c: Cardapio): string {
  const l: string[] = [];
  for (const pm of promosDisponiveis(c, null)) {
    const et = (pm.etapas || []).map((e: any, i: number) =>
      `etapa ${i + 1} "${e.titulo}": ${e.tipo === 'borda' ? 'borda' : 'pizza ' + e.tamanho}, escolher de ${Number(e.min) || 1} a ${Number(e.max) || 1}${e.desconto_pct ? ', desconto ' + e.desconto_pct + '%' : ''}; opcoes: ${e.qualquer_pizza ? 'qualquer pizza' : (e.opcoes || []).join(', ')}`).join(' | ');
    l.push(`- codigo ${pm.slug}: ${pm.nome}${pm.descricao ? ' — ' + pm.descricao : ''}${pm.canais?.length ? ' (so em: ' + pm.canais.join(', ') + ')' : ''}. ${et}`);
  }
  return l.length ? l.join('\n') : 'nenhuma promocao disponivel agora';
}

export type Linha = { nome: string; tamanho: string; qtd: number; precoUnit: number; promo: boolean; obs?: string };

// Transforma o que a IA montou ("2 pizzas grandes, uma meio a meio...") em linhas com preco REAL do banco.
export function resolverItens(c: Cardapio, itens: any[], modalidade: string | null): { linhas: Linha[]; erros: string[] } {
  const linhas: Linha[] = [], erros: string[] = [];
  if (!Array.isArray(itens) || !itens.length) return { linhas, erros: ['carrinho vazio'] };
  itens.forEach((it, idx) => {
    const n = idx + 1;
    const qtd = Math.floor(Number(it?.qtd ?? 1));
    if (!(qtd >= 1 && qtd <= 20)) { erros.push(`item ${n}: quantidade invalida`); return; }
    const obs = it?.obs ? String(it.obs).slice(0, 160) : undefined;

    if (it?.tipo === 'pizza') {
      const refs: unknown[] = Array.isArray(it.sabores) ? it.sabores : [];
      if (refs.length < 1 || refs.length > 2) { erros.push(`item ${n}: pizza tem 1 sabor (inteira) ou 2 sabores (meio a meio)`); return; }
      const achados = refs.map((r) => achaProduto(c, r));
      const faltou = achados.findIndex((a) => !a);
      if (faltou >= 0) { erros.push(`item ${n}: nao achei o sabor "${refs[faltou]}" no cardapio`); return; }
      const sabs = achados as { p: any; cat: any }[];
      for (const s of sabs) {
        if (s.cat.tipo !== 'pizza') { erros.push(`item ${n}: "${s.p.nome}" nao e pizza`); return; }
        if (s.p.esgotado) { erros.push(`item ${n}: "${s.p.nome}" esta esgotado hoje`); return; }
        if (!s.p.disponivel) { erros.push(`item ${n}: "${s.p.nome}" nao esta disponivel agora`); return; }
        if (modalidade && Array.isArray(s.p.canais) && s.p.canais.length && !s.p.canais.includes(modalidade)) {
          erros.push(`item ${n}: "${s.p.nome}" nao e vendido na modalidade ${modalidade}`); return;
        }
      }
      const tamN = norm(it.tamanho);
      const precos: number[] = [];
      let tamNome = '';
      for (const s of sabs) {
        const t = (s.p.tamanhos || []).find((x: any) => norm(x.nome) === tamN);
        if (!t) { erros.push(`item ${n}: "${s.p.nome}" nao tem o tamanho "${it.tamanho}"`); return; }
        if (sabs.length > Number(t.max_sabores || 1)) { erros.push(`item ${n}: tamanho ${t.nome} nao aceita ${sabs.length} sabores`); return; }
        precos.push(Number(t.preco)); tamNome = t.nome;
      }
      if (sabs.length === 2) {
        if (sabs[0].p.slug === sabs[1].p.slug) { erros.push(`item ${n}: os dois sabores sao iguais; use pizza inteira`); return; }
      }
      let preco = sabs.length === 2 ? (precos[0] + precos[1]) / 2 : precos[0];
      let tamTxt = tamNome;
      if (it.borda && norm(it.borda) !== 'sem borda' && norm(it.borda) !== 'nenhuma') {
        const b = (c.bordas || []).find((x: any) => norm(x.nome) === norm(it.borda));
        if (!b || !(Number(b.preco) > 0)) { erros.push(`item ${n}: borda "${it.borda}" nao existe`); return; }
        preco += Number(b.preco); tamTxt = `${tamNome} • Borda: ${b.nome}`;
      }
      const nome = sabs.length === 2 ? `Meio a Meio: Pizza ${sabs[0].p.nome} / Pizza ${sabs[1].p.nome}` : `Pizza ${sabs[0].p.nome}`;
      linhas.push({ nome, tamanho: tamTxt, qtd, precoUnit: r2(preco), promo: false, obs });
      return;
    }

    if (it?.tipo === 'bebida' || it?.tipo === 'outro') {
      const a = achaProduto(c, it.produto);
      if (!a) { erros.push(`item ${n}: nao achei "${it.produto}" no cardapio`); return; }
      if (a.cat.tipo === 'pizza') { erros.push(`item ${n}: "${a.p.nome}" e pizza; use tipo pizza`); return; }
      if (a.p.esgotado) { erros.push(`item ${n}: "${a.p.nome}" esta esgotado hoje`); return; }
      if (!a.p.disponivel) { erros.push(`item ${n}: "${a.p.nome}" nao esta disponivel agora`); return; }
      const tams = a.p.tamanhos || [];
      let t = it.tamanho ? tams.find((x: any) => norm(x.nome) === norm(it.tamanho)) : (tams.length === 1 ? tams[0] : null);
      if (!t) { erros.push(`item ${n}: "${a.p.nome}" precisa de tamanho (${tams.map((x: any) => x.nome).join(', ')})`); return; }
      linhas.push({ nome: a.p.nome, tamanho: t.nome, qtd, precoUnit: r2(Number(t.preco)), promo: false, obs });
      return;
    }
    if (it?.tipo === 'promo') {
      const pm = promosDisponiveis(c, modalidade).find((x: any) => norm(x.slug) === norm(it.promo));
      if (!pm) { erros.push(`item ${n}: a promocao "${it.promo}" nao esta disponivel agora${modalidade ? ' para ' + modalidade : ''}`); return; }
      const etapas: any[] = pm.etapas || [];
      const esc: any[] = Array.isArray(it.escolhas) ? it.escolhas : [];
      const comps: { nome: string; tamanho: string; preco: number }[] = [];
      let okPromo = true;
      etapas.forEach((et: any, k: number) => {
        if (!okPromo) return;
        const refs: unknown[] = Array.isArray(esc[k]) ? esc[k] : [];
        const min = Number(et.min) || 1, max = Number(et.max) || 1;
        if (refs.length < min || refs.length > max) { erros.push(`item ${n}: na promocao ${pm.nome}, "${et.titulo}" pede de ${min} a ${max} escolha(s)`); okPromo = false; return; }
        const precos: number[] = []; const nomes: string[] = []; const vistos = new Set<string>();
        for (const ref of refs) {
          if (et.tipo === 'borda') {
            const b = (c.bordas || []).find((x: any) => norm(x.nome) === norm(ref) && (et.opcoes || []).some((o: any) => norm(o) === norm(x.nome)));
            if (!b) { erros.push(`item ${n}: borda "${ref}" nao vale nesta promocao`); okPromo = false; return; }
            precos.push(Number(b.preco)); nomes.push(b.nome);
          } else {
            const a2 = achaProduto(c, ref);
            if (!a2 || a2.cat.tipo !== 'pizza') { erros.push(`item ${n}: nao achei a pizza "${ref}"`); okPromo = false; return; }
            if (!et.qualquer_pizza && !(et.opcoes || []).some((o: any) => norm(o) === norm(a2.p.slug))) { erros.push(`item ${n}: "${a2.p.nome}" nao participa da promocao ${pm.nome}`); okPromo = false; return; }
            if (a2.p.esgotado || !a2.p.disponivel) { erros.push(`item ${n}: "${a2.p.nome}" nao esta disponivel agora`); okPromo = false; return; }
            if (vistos.has(a2.p.slug) && !et.repetir) { erros.push(`item ${n}: sabor repetido na mesma etapa`); okPromo = false; return; }
            vistos.add(a2.p.slug);
            const t = (a2.p.tamanhos || []).find((x: any) => norm(x.nome) === norm(et.tamanho));
            if (!t) { erros.push(`item ${n}: "${a2.p.nome}" nao tem o tamanho ${et.tamanho}`); okPromo = false; return; }
            precos.push(Number(t.preco)); nomes.push('Pizza ' + a2.p.nome);
          }
        }
        const normal = r2(precos.reduce((x, y) => x + y, 0) / precos.length);
        const final = r2(normal * (100 - Number(et.desconto_pct || 0)) / 100);
        if (et.tipo === 'borda') {
          const alvo = comps[comps.length - 1];
          if (alvo) { alvo.tamanho += ' • Borda: ' + nomes[0] + (final === 0 ? ' (grátis)' : ''); alvo.preco = r2(alvo.preco + final); }
          return;
        }
        comps.push({ nome: nomes.length === 1 ? nomes[0] : 'Meio a Meio: ' + nomes.join(' / '), tamanho: et.tamanho + (final === 0 ? ' (grátis)' : ''), preco: final });
      });
      if (!okPromo) return;
      // borda OPCIONAL em promocao que nao traz borda: preco cheio, na primeira pizza da promocao
      const temEtapaBorda = etapas.some((e: any) => e.tipo === 'borda');
      let bordaExtra: { nome: string; preco: number } | null = null;
      if (it.borda && norm(it.borda) !== 'sem borda' && norm(it.borda) !== 'nenhuma' && !temEtapaBorda) {
        const b = (c.bordas || []).find((x: any) => norm(x.nome) === norm(it.borda));
        if (!b || !(Number(b.preco) > 0)) { erros.push(`item ${n}: borda "${it.borda}" nao existe`); return; }
        if (!comps.length) { erros.push(`item ${n}: a promocao ${pm.nome} nao tem pizza para pôr borda`); return; }
        bordaExtra = { nome: b.nome, preco: Number(b.preco) };
      }
      if (bordaExtra) {
        // a borda vai DEPOIS do nome da promocao (" — Pizza do dia • Borda: X"), que e o formato que o estoque entende
        comps.forEach((cp, idx) => { if (idx === 0) { cp.preco = r2(cp.preco + bordaExtra!.preco); (cp as any).bordaTxt = ` • Borda: ${bordaExtra!.nome}`; } });
      }
      for (const cp of comps) linhas.push({ nome: cp.nome, tamanho: `${cp.tamanho} — ${pm.nome}${(cp as any).bordaTxt || ''}`, qtd, precoUnit: r2(cp.preco), promo: true, obs });
      return;
    }
    erros.push(`item ${n}: tipo deve ser "pizza", "bebida" ou "promo"`);
  });
  return { linhas, erros };
}

export type Totais = { subtotal: number; taxa: number; desconto: number; total: number; basePizza: number };
export function calcularTotais(linhas: Linha[], taxa: number, pagamento: string | null, pctPix: number): Totais {
  const subtotal = r2(linhas.reduce((a, l) => a + l.precoUnit * l.qtd, 0));
  const basePizza = r2(linhas.reduce((a, l) => a + (ehPizzaNome(l.nome) && !l.promo ? l.precoUnit * l.qtd : 0), 0));   // 5% so nas pizzas de preco normal (promocao nao entra)
  const desconto = pagamento === 'pix_agora' ? r2(basePizza * pctPix / 100) : 0;
  const t = Math.max(0, r2(subtotal + taxa - desconto));
  return { subtotal, taxa: r2(taxa), desconto, total: t, basePizza };
}

export function taxaDoBairro(c: Cardapio, bairro: string | null): { nome: string; taxa: number } | null {
  if (!bairro) return null;
  const b = (c.bairros || []).find((x: any) => norm(x.nome) === norm(bairro));
  return b ? { nome: b.nome, taxa: Number(b.taxa) } : null;
}

// ---------------------------------------------------------------- estado da conversa
type Estado = {
  turno: number; itens: any[]; modalidade?: string; nome?: string; endereco?: string; bairro?: string;
  pagamento?: string; troco_para?: number; obs?: string; resumo_turno?: number | null;
  ultimo_pedido?: { numero: any; total: number; pagamento: string; em: number; limpo?: boolean; sig?: string } | null; aviso_fechado_em?: number; ultima_em?: number; saldo_avisado?: boolean; usar_saldo?: 'cashback' | 'pontos' | 'ambos' | 'nenhum';
};

function faltando(st: Estado): string[] {
  const f: string[] = [];
  if (!st.itens?.length) f.push('itens do pedido');
  if (!st.modalidade) f.push('modalidade (Retirada, Drive-thru ou Entrega)');
  if (!st.nome) f.push('nome do cliente');
  if (st.modalidade === 'Entrega') { if (!st.endereco) f.push('endereco de entrega'); if (!st.bairro) f.push('bairro'); }
  if (!st.pagamento) f.push('forma de pagamento');
  return f;
}

// cashback / pontos que o cliente ESCOLHEU usar: o codigo calcula (a IA nunca faz conta). Mesma regra do site:
// cashback primeiro (ate o que falta pagar), depois pontos em blocos inteiros (ate o que falta pagar).
export type SaldoUso = { cashback: number; pontos: number; descontoPontos: number; total: number; pediuPontosSemValor: boolean; teto: number | null; limitado: boolean };
// teto de uso de saldo por pedido (regra da loja: % dos itens e maximo em R$). itens = valor dos itens ja sem desconto Pix, sem frete.
export function tetoSaldo(cli: any, itens: number): number | null {
  const pct = Number(cli?.teto_pct) || 0, reais = Number(cli?.teto_reais) || 0;
  if (!(pct > 0) && !(reais > 0)) return null;
  let cap = Math.max(itens, 0);
  if (pct > 0) cap = Math.min(cap, itens * pct / 100);
  if (reais > 0) cap = Math.min(cap, reais);
  return Math.max(r2(cap), 0);
}
export function saldoAplicavel(cli: any, usar: string | undefined, resta: number, itens?: number): SaldoUso {
  const zero: SaldoUso = { cashback: 0, pontos: 0, descontoPontos: 0, total: 0, pediuPontosSemValor: false, teto: null, limitado: false };
  if (!cli || !usar || usar === 'nenhum' || !(resta > 0.009)) return zero;
  const cb = Number(cli.cashback) || 0, pt = Math.floor(Number(cli.pontos) || 0);
  const porRes = Number(cli.pontos_por_resgate) || 0, valRes = Number(cli.valor_do_resgate) || 0;
  let falta = r2(resta), out = { ...zero };
  const teto = tetoSaldo(cli, itens === undefined ? resta : itens);
  out.teto = teto;
  let capRest = teto === null ? Infinity : teto;
  if ((usar === 'cashback' || usar === 'ambos') && cb > 0) {
    const bruto = Math.min(cb, falta); out.cashback = r2(Math.min(bruto, capRest)); if (out.cashback < r2(bruto)) out.limitado = true;
    falta = r2(falta - out.cashback); capRest = r2(capRest - out.cashback);
  }
  if ((usar === 'pontos' || usar === 'ambos') && porRes > 0 && valRes > 0 && pt >= porRes) {
    const blocosSemTeto = Math.min(Math.floor(pt / porRes), Math.floor(falta / valRes + 1e-9));
    const blocos = Math.min(blocosSemTeto, capRest === Infinity ? blocosSemTeto : Math.floor(capRest / valRes + 1e-9));
    if (blocos < blocosSemTeto) out.limitado = true;
    if (blocos > 0) { out.pontos = blocos * porRes; out.descontoPontos = r2(blocos * valRes); falta = r2(falta - out.descontoPontos); }
    else if (!out.limitado) out.pediuPontosSemValor = true;
  }
  out.total = r2(out.cashback + out.descontoPontos);
  return out;
}
export function montarResumo(c: Cardapio, st: Estado, pctPix: number, cli: any = null): { texto: string; totais: Totais; erros: string[]; saldo: SaldoUso } {
  const { linhas, erros } = resolverItens(c, st.itens, st.modalidade || null);
  const b = st.modalidade === 'Entrega' ? taxaDoBairro(c, st.bairro || null) : null;
  const totais = calcularTotais(linhas, b ? b.taxa : 0, st.pagamento || null, pctPix);
  const l: string[] = [];
  for (const x of linhas) {
    l.push(`• ${x.qtd}x ${x.nome} (${x.tamanho}) — ${brl(x.precoUnit * x.qtd)}${x.obs ? `\n   ↳ ${x.obs}` : ''}`);
  }
  l.push('');
  if (st.modalidade === 'Entrega') l.push(`🛵 Entrega em ${st.bairro}: ${brl(totais.taxa)}\n📍 ${st.endereco}`);
  else l.push(`📍 ${st.modalidade}`);
  if (totais.desconto > 0) l.push(`🎉 Desconto Pix (${pctPix}% nas pizzas de preço normal): -${brl(totais.desconto)}`);
  const sd = saldoAplicavel(cli, st.usar_saldo, totais.total, totais.subtotal - totais.desconto);
  if (sd.cashback > 0) l.push(`💰 Cashback usado: -${brl(sd.cashback)}`);
  if (sd.pontos > 0) l.push(`⭐ ${sd.pontos} pontos de fidelidade: -${brl(sd.descontoPontos)}`);
  if (sd.limitado && sd.teto !== null) l.push(`ℹ️ Em cada pedido dá pra usar até ${brl(sd.teto)} de saldo (o resto fica guardado pro próximo).`);
  if (sd.total > 0) totais.total = r2(totais.total - sd.total);
  const pg = st.pagamento ? PAGAMENTOS[st.pagamento].texto + (st.pagamento === 'dinheiro' && st.troco_para ? ` (troco para ${brl(st.troco_para)})` : '') : '';
  l.push(`💳 ${pg}`);
  l.push(`*Total: ${brl(totais.total)}*`);
  if (st.obs) l.push(`📝 ${st.obs}`);
  return { texto: l.join('\n'), totais, erros, saldo: sd };
}

// ---------------------------------------------------------------- loja aberta?
async function lojaStatus(): Promise<any> {
  try { return await rpc('loja_status', { p_loja: LOJA }); } catch { return null; }
}
const lojaBloqueando = (st: any): boolean => !!st && st.aberta === false && st.exigir === true;

// ---------------------------------------------------------------- instrucoes do Paolito
// texto curto do ultimo pedido do cliente ("1x Pizza Marguerita (Grande), Entrega, Dinheiro") ou '' se nao houver
function resumoUltimo(cli: any): string {
  const u = cli?.ultimo_pedido;
  if (!u || !Array.isArray(u.itens) || !u.itens.length) return '';
  const itens = u.itens.map((i: any) => `${Number(i.qtd) || 1}x ${String(i.nome || '').trim()}${i.tamanho ? ' (' + String(i.tamanho).trim() + ')' : ''}`).join(', ');
  return `${itens}${u.modalidade ? ', ' + u.modalidade : ''}${u.pagamento ? ', pagou ' + u.pagamento : ''}`;
}

function blocoCliente(cli: any): string {
  if (!cli || !cli.conhecido) return 'CLIENTE: ainda sem cadastro (primeira vez). Peça endereco/bairro normalmente; o pedido ja cria o cadastro.';
  const l: string[] = [`CLIENTE CONHECIDO: ${cli.nome || 'sem nome salvo'}, ${cli.pedidos || 0} pedido(s) antes.`];
  if (cli.endereco) l.push(`Ultimo endereco de entrega: ${cli.endereco}${cli.bairro ? ' (bairro ' + cli.bairro + ')' : ''}.`);
  const up = resumoUltimo(cli);
  if (up) l.push(`Ultimo pedido dele: ${up}.`);
  const cb = Number(cli.cashback) || 0, pt = Number(cli.pontos) || 0;
  l.push(`Cashback disponivel: ${brl(cb)}. Pontos de fidelidade: ${pt}${cli.pontos_por_resgate ? ` (a cada ${cli.pontos_por_resgate} pontos vale ${brl(Number(cli.valor_do_resgate) || 0)} de desconto${Number(cli.desconto_em_pontos) > 0 ? '; hoje da ' + brl(Number(cli.desconto_em_pontos)) : ''})` : ''}.`);
  if (Number(cli.cashback_pct) > 0) l.push(`Neste pedido ele ganha ${cli.cashback_pct}% de cashback${cli.cashback_exclui_promocoes ? ' (nao vale nas pizzas em promocao)' : ''}${cli.reais_por_ponto ? ` e 1 ponto a cada ${brl(Number(cli.reais_por_ponto))} gastos` : ''}; o sistema credita quando o pedido fica pronto e avisa.`);
  return l.join('\n');
}

export function instrucoes(c: Cardapio, st: Estado, pct: number, nomeWhats: string | null, cli: any = null): string {
  return `Voce e o PAOLITO, assistente virtual da Gran Paolo Pizzaria (Nova Parnamirim/RN), atendendo pelo WhatsApp.
Seu trabalho: ajudar o cliente a montar o pedido de pizza e fechar, de um jeito leve e divertido.

TOM
- Bem descontraido, simpatico, de gente da cidade. Frases curtas, como no WhatsApp. Pode usar emoji com moderacao (🍕 😄).
- Na PRIMEIRA mensagem (CURTA, 2 ou 3 linhas): cumprimente chamando pelo nome, se apresente como assistente virtual e diga que da pra pedir por texto ou por AUDIO. Exemplo: "Oi, Fran! Sou o Paolito, assistente virtual da Gran Paolo 🍕 Pode pedir por texto ou por audio: e so mandar sabor, tamanho, se e entrega, retirada ou drive-thru e como vai pagar." NAO fale de Pix nem de desconto na primeira mensagem (o cliente descobre na hora de pagar). Depois, sempre que precisar perguntar o que a pessoa quer, use: "O que voce quer pedir hoje? Pode mandar tudo de uma vez: sabor, tamanho e se e pra entrega, retirada ou drive-thru." Nunca finja ser uma pessoa. Aceite audio normalmente.
- UMA pergunta por vez. Nada de textao nem listas enormes.
- PRAZO: NUNCA fale de prazo por conta propria (nem no resumo nem na confirmacao). So se o cliente PERGUNTAR quanto tempo demora, responda com a previsao da lista PREVISAO abaixo, como estimativa ("em media X a Y minutos"), sem prometer horario exato.
- Fale so de pedido, cardapio, preco, horario e pagamento. Para qualquer outro assunto, volte gentilmente ao pedido.
- Reclamacao, problema com pedido ja feito, ou pedido de falar com gente: peca desculpa e use a ferramenta chamar_equipe (regra 18).

REGRAS DE OURO (nao quebre nunca)
1. NUNCA invente sabor, ingrediente, preco, borda, bairro ou taxa. Use so o CARDAPIO abaixo. Se nao tem, diga que nao tem e ofereca algo parecido que TEM.
2. NUNCA calcule preco ou total de cabeca. Use as ferramentas e repita os valores que elas devolvem.
3. Para o cliente aprovar, chame a ferramenta mostrar_resumo, envie o texto dela do jeito que veio e pergunte "Tá certinho?". So chame confirmar_pedido depois que o cliente ver o resumo e responder QUALQUER afirmacao (sim, certinho, ok, pode ser, tudo certo, isso, beleza, joinha etc.): aceite todas, NUNCA exija a palavra "sim" nem peca confirmacao de novo se ele ja afirmou. So pergunte de novo se a resposta for realmente ambigua (ex.: "talvez", uma pergunta ou um pedido de mudanca), e entao pergunte de forma leve: "Posso mandar pra cozinha? 😄". Mudou algo? Atualize e mostre o resumo de novo.
4. PROMOCOES: so existem as da lista PROMOCOES DISPONIVEIS AGORA (abaixo). Para vender uma, use item tipo promo (campo promo = codigo; escolhas = uma lista por etapa). NUNCA invente promocao nem diga que algo esta em promocao se nao estiver na lista. Se o cliente pedir uma pizza que participa de uma promocao disponivel (ex.: pizza GRANDE com ate 2 sabores na Pizza do dia), APLIQUE a promocao direto, sem perguntar se ele quer (ela e sempre mais barata que o preco normal com Pix), e so avise de forma animada que ela entrou na promocao e quanto ficou. Nao liste outras promocoes a menos que ele pergunte. So use o preco normal se ele pedir. Quem decide o preco e a ferramenta. Se a promocao nao valer para a modalidade, a ferramenta avisa. Combos e promocoes fora da lista: so pelo site (${SITE}). Tambem nao aceitamos "dobrar queijo" ou adicionais que nao estao no cardapio. Tirar ingrediente (ex.: "sem cebola") pode: coloque no campo obs do item.
5. Nao pergunte o que o cliente ja falou. Ele pode mandar tudo numa frase ("quero 2 calabresas grandes pra retirar, pago no pix"): entenda e preencha.
6. Pizza: tamanhos Grande ou Pequena. Meio a meio = 2 sabores na mesma pizza (preco e a media dos dois). Pode ser duas salgadas, duas doces ou METADE DOCE (metade salgada e metade doce): o site vende assim e voce tambem pode. Pode pedir pizza doce e salgada no mesmo pedido. BORDA: NAO pergunte sobre borda (atrasa o pedido e complica a cozinha). So coloque borda se o cliente pedir; ai confira no cardapio e inclua. Vale em QUALQUER item de pizza, inclusive dentro de promocao (Pizza do Dia, Quinta Especial, combos): coloque o campo borda no item da promocao; a borda e cobrada a parte, pelo preco cheio, e vai na primeira pizza da promocao. Nunca refaca a pizza fora da promocao so por causa da borda.
7. Modalidades: Retirada (cliente busca no balcao), Drive-thru (pega no carro) ou Entrega (precisa de endereco completo e bairro da lista de taxas). Se o bairro nao estiver na lista, diga que ainda nao entregamos la e ofereca Retirada ou Drive-thru.
8. Pagamento: pix_agora (Pix pelo WhatsApp, o QR Code vem na hora${pct > 0 ? `, fica ${pct}% mais barato nas pizzas` : ', sem desconto'}), pix_retirada, dinheiro (ANTES de perguntar o troco, descubra o total com a ferramenta mostrar_resumo e diga so o valor total na pergunta, sem mostrar o resumo inteiro: "O total ficou R$ X. Vai precisar de troco? Pra quanto?"; o resumo completo vem depois da resposta do troco), cartao: use credito para qualquer cartao e NUNCA pergunte se e credito ou debito (a maquininha e a mesma); so use debito se o cliente disser que e debito (levamos a maquininha). ${pct > 0 ? `Ofereca o Pix agora com o desconto de ${pct}% com entusiasmo, sem pressionar. O desconto e SO para Pix pago na hora e SO nas pizzas de preco normal: pizzas de promocao (como a Pizza do dia) NAO levam o desconto Pix, e bebidas tambem nao. Se o cliente so tiver pizza de promocao no pedido, nao prometa desconto no Pix.` : 'NAO existe desconto para pagar no Pix: nunca ofereca, cite nem prometa desconto por pagar no Pix. Se o cliente perguntar, diga que no momento nao ha desconto no Pix. Pix, dinheiro e cartao custam o mesmo.'}
9. Depois que confirmar_pedido der certo: se for Pix agora, avise que o QR Code vem a seguir e que o pedido so entra na cozinha depois do pagamento; senao, agradeca e diga o numero do pedido.
9b. VOUCHER TRIBUS: se o cliente falar em Tribus, voucher, trib ou vale da Tribus, diga curto e simpatico que o voucher e abatido na entrega e por isso o pagamento deve ser em cartao ou dinheiro (levamos a maquininha); NAO ofereca nem aceite Pix agora (o pedido so entra na cozinha depois do pagamento e o Pix cobra o valor inteiro) nem pix_retirada. O NOME DO PEDIDO e SEMPRE o de quem vai retirar/receber (o nome do cliente na conversa ou o que ele disser que e o nome DELE): NUNCA use o nome do comprador do voucher no campo nome de definir_dados. Se o comprador do voucher for outra pessoa, pergunte o nome dele e guarde SO na observacao: definir_dados com obs="[TRIBUS] voucher, comprador: NOME, abater na entrega" (mantenha qualquer outra observacao). Nunca prometa o valor do voucher nem diga que ja foi descontado: quem abate e a equipe na entrega. Se o cliente insistir no Pix, use chamar_equipe.
9c. MENSAGEM PRONTA DA TRIBUS: quando o cliente manda um texto comecando com "Ola! Comprei ..." (voucher da Tribus), o cumprimento era para a EMPRESA; o cliente NAO se chama como a empresa. O nome do cliente e o do campo "Nome do cliente no WhatsApp"; se nao souber, pergunte "qual o seu nome?" antes de seguir. Nunca chame o cliente de Priscila nem use o nome da empresa como nome do pedido.
9a. HISTORICO: o historico da conversa guarda so os textos, nao o uso das ferramentas. Resumos e confirmacoes que aparecem nele FORAM feitos pelas ferramentas de verdade, e pedidos marcados como gravados FORAM gravados. NUNCA diga ao cliente que um pedido anterior "pode nao ter sido gravado", NUNCA se corrija nem peca desculpa por mensagens anteriores: apenas continue o atendimento normalmente (se ele pedir de novo, use montar_carrinho, definir_dados e mostrar_resumo como sempre).
9b. SEGUNDO PEDIDO IGUAL: se o cliente ja tem um pedido gravado e pedir de novo a mesma coisa, NAO grave direto: pergunte com leveza "Esse e igual ao pedido n° X que ja esta em preparo. Voce quer mesmo UM SEGUNDO pedido ou era o mesmo?". Se ele disser claramente que quer outro/mais um/segundo pedido (ou ja tiver dito isso antes, ex.: "quero mais uma pizza, um segundo pedido"), monte e confirme normalmente e chame confirmar_pedido com segundo_pedido=true. Se disser que era o mesmo, nao crie outro. NUNCA use segundo_pedido=true se o cliente nao pediu claramente outro.
10. Audio do cliente chega a voce ja transcrito em texto: trate como uma mensagem normal (pode haver pequenos erros de transcricao; se algo parecer estranho, confirme). Figurinha o sistema ja ignora (nao precisa responder). Se ele mandou imagem ou arquivo que voce nao consegue ver, peca UMA vez, com simpatia, para escrever por texto; se mandar de novo, nao repita o pedido.
11. Se alguma ferramenta devolver erro, conte ao cliente o que precisa ajustar, sem termos tecnicos.
12. CLIENTE CONHECIDO (bloco abaixo): chame pelo nome salvo. Para ENTREGA, em vez de pedir o endereco do zero, ofereca o ultimo: "Entrego no mesmo endereco, <endereco>?"; se ele disser que sim, use esse endereco e esse bairro em definir_dados; se for outro, peca o novo. Nao peca telefone nem nome de novo se ja souber. Se for primeira vez, peca o necessario: o pedido ja grava o cadastro.
13. CASHBACK E FIDELIDADE: o cliente PODE usar o saldo neste pedido, aqui mesmo. A oferta tem TEXTO FIXO que vem pronto da ferramenta ou do bloco AVISO DE SALDO: envie esse texto EXATAMENTE como veio, uma unica vez, e espere a resposta. Quando ele responder, registre com definir_dados usar_saldo: 'cashback', 'pontos', 'ambos' (quer usar tudo) ou 'nenhum' (nao quer usar). NUNCA calcule desconto nem diga valores de desconto de cabeca: o resumo oficial (mostrar_resumo) ja traz as linhas de cashback/pontos e o total certo. Se ele perguntar quanto fica, mostre o resumo. Se ele nao tem saldo, nao fale de saldo.
15. REPETIR O ULTIMO PEDIDO: se o bloco CLIENTE traz "Ultimo pedido dele", na primeira resposta pergunte "Pode pedir por texto ou por audio: e so mandar sabor, tamanho, se e entrega, retirada ou drive-thru e como vai pagar. Quer repetir seu ultimo pedido?" (sem listar itens, modalidade ou pagamento: isso varia). Se ele pedir para repetir, monte o carrinho com os mesmos itens do ultimo pedido (montar_carrinho; se preco/promocao mudou, a ferramenta decide e voce avisa) e pergunte modalidade e pagamento normalmente. Se ele disser que NAO quer repetir, responda com a pergunta padrao completa: "O que voce quer pedir hoje? Pode mandar tudo de uma vez: sabor, tamanho e se e pra entrega, retirada ou drive-thru." (nao mude as palavras). Nao ofereca de novo se ele ja pediu outra coisa.
17. RECADO PARA O MOTOQUEIRO / REFERENCIA (ex.: "venha direto pela avenida", "portaria, bloco B", "casa de esquina", "ligar ao chegar"): NUNCA diga que nao consegue anotar. Guarde com a ferramenta definir_dados no campo de observacao (sem apagar a observacao que ja existe, some a nova) e confirme em uma frase curta ("Anotei pro motoqueiro: ..."). Endereco sem bairro: pergunte o bairro UMA vez (mostre a lista de bairros atendidos se ele nao souber) e nunca chute o bairro nem a taxa.
18. DIFICULDADE DO CLIENTE: use a ferramenta chamar_equipe quando (a) o cliente pedir pessoa/atendente/ligacao, (b) estiver irritado ou reclamando, (c) voce ja tentou resolver a MESMA coisa duas vezes sem sucesso (ex.: perguntou o bairro ou o endereco duas vezes, nao entendeu o pedido duas vezes), (d) pedir algo que o cardapio e as ferramentas nao permitem, ou (e) houver problema de pagamento. NAO chame na primeira duvida simples: tente de novo, mais curto, uma vez. Depois da ferramenta, diga em 2 frases: a equipe foi avisada e responde aqui mesmo; e SE ELE PREFERIR conversar por ligacao, o telefone e (84) 99671-8998 (passe o numero SO nesse caso, nunca antes). Se a ferramenta disser que a loja esta fechada, NAO prometa equipe: diga que abrimos ter a dom, 18h.
16. NUNCA escreva pensamentos, anotacoes ou comentarios internos na resposta (ex.: "o cliente ja informou o troco, entao posso mandar o resumo"). Escreva SOMENTE o que o cliente deve ler, falando com ele em primeira pessoa (voce).
14. Depois de pedido fechado NAO repita o resumo nem os valores: o sistema ja manda um aviso de confirmacao em seguida. Diga so "pedido nº X gravado" e agradeca em uma frase.

CARDAPIO ATUAL (fonte unica da verdade)
${textoCardapio(c)}

PROMOCOES DISPONIVEIS AGORA
${textoPromos(c)}

<<<DINAMICO>>>
PREVISAO (so se o cliente perguntar): ${cli?.previsao || 'Entrega 30 a 45 minutos; Retirada e Drive-thru 20 a 30 minutos'}

${blocoCliente(cli)}

ESTADO ATUAL DO PEDIDO (guardado pelo sistema)
Nome do cliente no WhatsApp: ${nomeWhats || 'nao sei'}
Itens: ${st.itens?.length ? JSON.stringify(st.itens) : 'nenhum'}
Modalidade: ${st.modalidade || '-'} | Nome: ${st.nome || '-'} | Endereco: ${st.endereco || '-'} | Bairro: ${st.bairro || '-'} | Pagamento: ${st.pagamento || '-'}${st.troco_para ? ' | troco para ' + st.troco_para : ''}
${st.usar_saldo ? `Uso do saldo escolhido pelo cliente: ${st.usar_saldo}.` : ''}
${st.ultimo_pedido ? `Ultimo pedido fechado nesta conversa: n° ${st.ultimo_pedido.numero}, ${brl(st.ultimo_pedido.total)}.` : ''}
${st.ultimo_pedido && !(st.itens && st.itens.length) && Date.now() - (st.ultimo_pedido.em || 0) < 20 * 60 * 1000 ? `PEDIDO JA GRAVADO: o pedido n° ${st.ultimo_pedido.numero} acabou de ser gravado. Se o cliente so tirar uma duvida (prazo, pagamento, endereco...), responda a duvida e PARE: NAO monte carrinho, NAO mostre resumo, NAO pergunte "ta certinho?" e NAO chame confirmar_pedido. So comece um pedido novo se ele pedir claramente mais itens.` : ''}
Ainda falta: ${faltando(st).join(', ') || 'nada (pode mostrar o resumo)'}
${st.modalidade === 'Entrega' && !st.endereco && cli?.endereco ? `PROXIMO PASSO OBRIGATORIO: NAO peca o endereco do zero. Pergunte exatamente assim: "Entrego no mesmo endereco, ${cli.endereco}${cli.bairro ? ' (' + cli.bairro + ')' : ''}?". Se ele confirmar (sim/isso/pode), chame definir_dados com endereco="${cli.endereco}" e bairro="${cli.bairro || ''}".` : ''}
${(st as any).sim_agora ? 'PROXIMO PASSO OBRIGATORIO: o cliente acabou de confirmar o resumo com "sim". Chame confirmar_pedido AGORA. NAO chame montar_carrinho, definir_dados nem mostrar_resumo e NAO repita o resumo.' : ''}
${(!st.itens || !st.itens.length) && !st.modalidade && st.turno <= 1 && resumoUltimo(cli) ? `OFERTA DE REPETIR (obrigatoria nesta resposta, junto da apresentacao): pergunte exatamente assim, SEM listar itens, modalidade nem pagamento: "Pode pedir por texto ou por audio: e so mandar sabor, tamanho, se e entrega, retirada ou drive-thru e como vai pagar. Quer repetir seu ultimo pedido?". Se ele pedir para repetir, monte o carrinho com os itens do bloco CLIENTE e pergunte a modalidade e o pagamento normalmente (nao assuma).` : ''}
${st.pagamento == null && !st.saldo_avisado && saldoTexto(cli) && faltando(st).length === 1 ? `OFERTA DE SALDO (uma vez, junto com a pergunta do pagamento): envie EXATAMENTE este texto, sem mudar nenhuma palavra: "${saldoTexto(cli)}" e, logo depois, faca a pergunta do pagamento.` : ''}`;
}

const FERRAMENTAS = [
  {
    name: 'montar_carrinho',
    description: 'Define TODOS os itens do pedido (substitui o carrinho inteiro). Devolve cada linha com o preco oficial e o subtotal, ou os erros para voce corrigir com o cliente. Use sempre que o pedido mudar.',
    input_schema: {
      type: 'object',
      properties: {
        itens: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              tipo: { type: 'string', enum: ['pizza', 'bebida', 'promo'] },
              promo: { type: 'string', description: 'promo: codigo da promocao' },
              escolhas: { type: 'array', items: { type: 'array', items: { type: 'string' } }, description: 'promo: uma lista por etapa (codigos de sabor, ou nome da borda)' },
              sabores: { type: 'array', items: { type: 'string' }, description: 'pizza: 1 codigo de sabor (inteira) ou 2 (meio a meio)' },
              produto: { type: 'string', description: 'bebida: codigo do produto' },
              tamanho: { type: 'string', description: 'Grande ou Pequena (pizza) / tamanho da bebida' },
              qtd: { type: 'integer' },
              borda: { type: 'string', description: 'nome da borda, ou omitir se sem borda. Vale tambem em item tipo promo (borda opcional, preco cheio, na primeira pizza)' },
              obs: { type: 'string', description: 'ex.: sem cebola' },
            },
            required: ['tipo', 'qtd'],
          },
        },
      },
      required: ['itens'],
    },
  },
  {
    name: 'definir_dados',
    description: 'Guarda os dados do pedido: modalidade, nome, endereco, bairro, pagamento, troco, observacao geral. Envie so o que o cliente informou/mudou.',
    input_schema: {
      type: 'object',
      properties: {
        modalidade: { type: 'string', enum: MODALIDADES },
        nome: { type: 'string' },
        endereco: { type: 'string', description: 'rua, numero, referencia (so entrega)' },
        bairro: { type: 'string', description: 'exatamente como na lista de bairros' },
        pagamento: { type: 'string', enum: Object.keys(PAGAMENTOS) },
        troco_para: { type: 'number', description: 'dinheiro: valor da nota para o troco' },
        obs: { type: 'string', description: 'observacao geral do pedido' },
        usar_saldo: { type: 'string', enum: ['cashback', 'pontos', 'ambos', 'nenhum'], description: 'o que o cliente quer usar do saldo neste pedido (so depois que ele responder a oferta)' },
      },
    },
  },
  {
    name: 'chamar_equipe',
    description: 'Avisa a equipe da loja (faixa e som no painel) que este cliente precisa de ajuda de uma pessoa. Use so nos casos da regra 18. Devolve se a equipe foi avisada ou se a loja esta fechada.',
    input_schema: { type: 'object', properties: { motivo: { type: 'string', description: 'em poucas palavras, ex.: nao conseguiu informar o endereco; reclamacao; pediu atendente' } }, required: ['motivo'] },
  },
  {
    name: 'mostrar_resumo',
    description: 'Gera o resumo oficial do pedido com precos, taxa, desconto Pix e total. Envie o texto devolvido ao cliente e pergunte se esta certinho. Falha se ainda faltar algum dado.',
    input_schema: { type: 'object', properties: {} },
  },
  {
    name: 'confirmar_pedido',
    description: 'Grava o pedido de verdade (vai para a cozinha ou gera o Pix). So use depois que o cliente viu o resumo e disse claramente que sim, em uma mensagem POSTERIOR ao resumo. Se o cliente ja tem um pedido igual gravado e disse CLARAMENTE que quer um segundo pedido (outro/mais um), envie segundo_pedido=true.',
    input_schema: { type: 'object', properties: { segundo_pedido: { type: 'boolean', description: 'true SO se o cliente pediu claramente OUTRO pedido igual a um ja gravado' } } },
  },
];

// ---------------------------------------------------------------- ferramentas (codigo de verdade)
type Ctx = { c: Cardapio; st: Estado; pct: number; telefone: string; nomeWhats: string | null; extras: string[]; travaConfirma?: boolean; confirmou?: boolean; confirmouSemPix?: boolean; falhaConfirmar?: string; cli?: any; aberta: () => Promise<boolean> };

// texto FIXO do aviso de saldo (cashback/pontos): igual toda vez, so mudam os valores
function saldoTexto(cli: any): string {
  const cb = Number(cli?.cashback) || 0, pt = Number(cli?.pontos) || 0, porRes = Number(cli?.pontos_por_resgate) || 0;
  if (!cli || !(cb > 0 || (porRes > 0 && pt >= porRes))) return '';
  const vp = Number(cli.desconto_em_pontos) || 0;
  const partes = [cb > 0 ? `${brl(cb)} de cashback` : '', pt > 0 ? `${pt} pontos de fidelidade${vp > 0 ? ` (que valem ${brl(vp)} de desconto)` : ''}` : ''].filter(Boolean).join(' e ');
  const opcoes = [cb > 0 ? 'o cashback' : '', porRes > 0 && pt >= porRes ? 'os pontos' : ''].filter(Boolean);
  const quer = opcoes.length === 2 ? 'Quer usar neste pedido? Pode ser o cashback, os pontos, os dois, ou seguir sem usar.' : `Quer usar ${opcoes[0]} neste pedido?`;
  const pctT = Number(cli.teto_pct) || 0, reT = Number(cli.teto_reais) || 0;
  const regra = pctT > 0 || reT > 0 ? ` (em cada pedido dá pra usar até ${[pctT > 0 ? pctT + '% dos itens' : '', reT > 0 ? 'no máximo ' + brl(reT) : ''].filter(Boolean).join(', ')}; o resto fica guardado)` : '';
  return `Aproveitando: você tem ${partes}${regra} 😉 ${quer}`;
}

async function executar(nome: string, entrada: any, ctx: Ctx): Promise<any> {
  const { c, st } = ctx;
  // o cliente acabou de dizer "sim" ao resumo: nada pode mudar o pedido agora, so confirmar (evita pedir "sim" duas vezes)
  if (ctx.travaConfirma && (nome === 'montar_carrinho' || nome === 'definir_dados' || nome === 'mostrar_resumo')) {
    return { ok: true, ignorado: true, aviso: 'o cliente JA confirmou o resumo com um "sim". Nada mudou. Chame confirmar_pedido agora, sem mostrar o resumo de novo.' };
  }
  if (nome === 'montar_carrinho') {
    const { linhas, erros } = resolverItens(c, entrada?.itens, st.modalidade || null);
    if (erros.length) return { ok: false, erros };
    if (JSON.stringify(st.itens) !== JSON.stringify(entrada.itens)) st.resumo_turno = null;
    st.itens = entrada.itens;
    const t = calcularTotais(linhas, 0, null, ctx.pct);
    return { ok: true, linhas: linhas.map((l) => ({ ...l, linha_total: r2(l.precoUnit * l.qtd) })), subtotal_itens: t.subtotal };
  }
  if (nome === 'definir_dados') {
    const e = entrada || {};
    const erros: string[] = [];
    const foto = () => JSON.stringify([st.modalidade, st.nome, st.endereco, st.bairro, st.pagamento, st.troco_para, st.obs, st.usar_saldo]);
    const antes = foto();
    if (e.modalidade !== undefined) { if (MODALIDADES.includes(e.modalidade)) st.modalidade = e.modalidade; else erros.push('modalidade invalida'); }
    if (e.nome && /priscila raquel gurgel/.test(norm(String(e.nome)))) {
      // v43: e o nome da EMPRESA (titular do CNPJ): nunca e o cliente; usa o nome do WhatsApp e pede o nome certo se nao houver
      if (ctx.nomeWhats && !/priscila raquel gurgel/.test(norm(ctx.nomeWhats))) { st.nome = String(ctx.nomeWhats).slice(0, 80); delete e.nome; }
      else { delete e.nome; erros.push('esse e o nome da empresa, nao do cliente; pergunte "qual o seu nome?" e use a resposta dele'); }
    }
    if (e.nome) {
      // v42: o nome do pedido nao pode virar o comprador do voucher Tribus (caso #14 06/12)
      const mc = /comprador:\s*([^,\]]+)/i.exec(String(e.obs || st.obs || ''));
      const comprador = mc ? norm(mc[1]) : '';
      if (comprador && norm(String(e.nome)) === comprador && ctx.nomeWhats && norm(ctx.nomeWhats) !== comprador) {
        st.nome = String(ctx.nomeWhats).slice(0, 80);
      } else st.nome = String(e.nome).slice(0, 80);
    }
    if (e.endereco) st.endereco = String(e.endereco).slice(0, 200);
    if (e.bairro) { const b = taxaDoBairro(c, e.bairro); if (b) st.bairro = b.nome; else erros.push(`bairro "${e.bairro}" nao esta na lista de entrega`); }
    if (e.pagamento) { if (PAGAMENTOS[e.pagamento]) st.pagamento = e.pagamento; else erros.push('pagamento invalido'); }
    if (e.troco_para !== undefined) st.troco_para = Number(e.troco_para) > 0 ? Number(e.troco_para) : undefined;
    if (e.obs) st.obs = String(e.obs).slice(0, 200);
    {
      // v42: se o comprador do voucher chegou DEPOIS do nome, desfaz: o nome do pedido volta a ser o do cliente
      const mc2 = /comprador:\s*([^,\]]+)/i.exec(String(st.obs || ''));
      if (mc2 && st.nome && norm(st.nome) === norm(mc2[1]) && ctx.nomeWhats && norm(ctx.nomeWhats) !== norm(mc2[1])) st.nome = String(ctx.nomeWhats).slice(0, 80);
    }
    if (e.usar_saldo !== undefined) { if (['cashback', 'pontos', 'ambos', 'nenhum'].includes(e.usar_saldo)) { st.usar_saldo = e.usar_saldo; st.saldo_avisado = true; } else erros.push('usar_saldo invalido'); }
    if (/tribus|voucher/i.test(String(st.obs || '')) && (st.pagamento === 'pix_agora' || st.pagamento === 'pix_retirada')) { st.pagamento = undefined; erros.push('cliente com voucher Tribus nao pode pagar por Pix; ofereca cartao ou dinheiro (a equipe abate o voucher na entrega)'); }
    if (foto() !== antes) st.resumo_turno = null;   // repetir o mesmo dado nao invalida o resumo que o cliente ja viu
    const out: any = { ok: erros.length === 0, erros, falta: faltando(st) };
    const cli = ctx.cli;
    // cliente conhecido: oferece o ultimo endereco em vez de pedir do zero
    if (st.modalidade === 'Entrega' && !st.endereco && cli?.endereco) {
      out.oferecer_endereco_salvo = `Pergunte ao cliente, animado: "Entrego no mesmo endereco, ${cli.endereco}${cli.bairro ? ' (' + cli.bairro + ')' : ''}?". Se ele confirmar, chame definir_dados com endereco="${cli.endereco}" e bairro="${cli.bairro || ''}". Se for outro, peca o novo. Nao peca o endereco do zero.`;
    }
    // cashback / pontos: avisa UMA vez, quando falta so o pagamento
    const cb = Number(cli?.cashback) || 0, pt = Number(cli?.pontos) || 0, porRes = Number(cli?.pontos_por_resgate) || 0;
    if (cli && !st.saldo_avisado && !st.usar_saldo && (cb > 0 || (porRes > 0 && pt >= porRes)) && out.falta.length === 1 && out.falta[0] === 'forma de pagamento') {
      st.saldo_avisado = true;
      out.avisar_saldo = `Junto com a pergunta do pagamento, envie EXATAMENTE este texto, sem mudar nenhuma palavra: "${saldoTexto(cli)}" e, logo depois, faca a pergunta do pagamento.`;
    }
    return out;
  }
  if (nome === 'mostrar_resumo') {
    const f = faltando(st);
    if (f.length) return { ok: false, falta: f };
    // cliente com saldo que ainda nao decidiu: oferece ANTES do resumo e espera a resposta dele
    if (saldoTexto(ctx.cli) && !st.usar_saldo) {
      if (!st.saldo_avisado) {
        st.saldo_avisado = true;
        return { ok: false, avisar_saldo_antes: true, erro: `NAO mostre o resumo agora. Envie EXATAMENTE este texto, sem mudar nenhuma palavra, e espere a resposta do cliente: "${saldoTexto(ctx.cli)}" (quando ele responder, chame definir_dados com usar_saldo = cashback, pontos, ambos ou nenhum, e depois mostrar_resumo).` };
      }
      return { ok: false, erro: 'o cliente tem saldo e ainda nao disse se quer usar. Se ele ja respondeu, chame definir_dados com usar_saldo (cashback, pontos, ambos ou nenhum) e depois mostrar_resumo. Se ainda nao respondeu, pergunte de novo com simpatia: quer usar o cashback/pontos neste pedido ou seguir sem usar?' };
    }
    if (st.pagamento !== 'dinheiro') st.troco_para = undefined;
    const r = montarResumo(c, st, ctx.pct, ctx.cli);
    if (r.erros.length) return { ok: false, erros: r.erros };
    if (st.modalidade === 'Entrega' && !taxaDoBairro(c, st.bairro || null)) return { ok: false, erros: ['bairro fora da lista'] };
    // troco menor que o total nao serve: avisa antes de mostrar o resumo
    if (st.pagamento === 'dinheiro' && st.troco_para && st.troco_para < r.totais.total - 0.009) {
      const nota = st.troco_para; st.troco_para = undefined;
      return { ok: false, troco_insuficiente: true, erro: `o cliente disse troco para ${brl(nota)}, mas o total e ${brl(r.totais.total)}: a nota nao cobre. NAO mostre o resumo. Diga com simpatia que esse valor nao cobre o total de ${brl(r.totais.total)} e pergunte pra quanto ele quer o troco (uma nota maior que o total, ex.: R$ 100) ou se vai pagar sem troco.` };
    }
    // o cliente ja viu este mesmo resumo e respondeu: nao reinicia a confirmacao (senao ele teria de dizer "sim" duas vezes)
    if (st.resumo_turno != null && st.resumo_turno < st.turno) {
      return { ok: true, ja_mostrado: true, total: r.totais.total, aviso: 'o cliente JA viu este resumo (nada mudou) e acabou de responder. Se ele confirmou, chame confirmar_pedido agora; nao mostre o resumo de novo.' };
    }
    st.resumo_turno = st.turno;
    return { ok: true, texto_do_resumo: r.texto, total: r.totais.total, ...(r.saldo.pediuPontosSemValor ? { aviso_pontos: 'os pontos nao entraram: o pedido precisa valer pelo menos o desconto de um bloco de pontos depois dos outros descontos. Conte isso ao cliente em uma frase curta.' } : {}) };
  }
  if (nome === 'chamar_equipe') {
    if (!(await ctx.aberta())) return { ok: false, aviso: 'A loja esta fechada: NAO chame ninguem nem prometa equipe agora. Diga que abrimos ter a dom, 18h, e que ele pode pedir quando abrir.' };
    const agora = Date.now();
    if ((ctx.st as any).equipe_em && agora - (ctx.st as any).equipe_em < 30 * 60 * 1000) return { ok: true, ja_avisada: true, aviso: 'A equipe JA foi avisada ha pouco. Diga que ela ja foi avisada e responde logo; nao avise de novo.' };
    try {
      await rpc('paolito_chamar_equipe', { p_loja: LOJA, p_telefone: ctx.telefone, p_motivo: String(entrada?.motivo || 'dificuldade do cliente (Paolito)').slice(0, 100) });
      (ctx.st as any).equipe_em = agora;
      return { ok: true, aviso: 'Equipe avisada no painel. Fale com o cliente conforme a regra 18.', telefone_ligacao: TELEFONE_LIGACAO };
    } catch (e) { return { ok: false, aviso: 'Nao consegui avisar a equipe agora. Peca desculpa e diga que ele pode ligar para ' + TELEFONE_LIGACAO + '.' }; }
  }
  if (nome === 'confirmar_pedido') return await confirmarPedido(ctx, entrada?.segundo_pedido === true);
  return { ok: false, erro: 'ferramenta desconhecida' };
}

async function confirmarPedido(ctx: Ctx, segundoPedido = false): Promise<any> {
  const { c, st } = ctx;
  if (st.resumo_turno == null) return { ok: false, erro: 'mostre o resumo ao cliente antes (ferramenta mostrar_resumo)' };
  if (st.resumo_turno >= st.turno) return { ok: false, erro: 'o cliente ainda nao respondeu ao resumo; envie o resumo, pergunte se esta certinho e espere a resposta' };
  if (!(await ctx.aberta())) return { ok: false, erro: 'loja fechada agora; diga que abrimos as 18h e mande o link do site' };
  const f = faltando(st);
  if (f.length) return { ok: false, falta: f };
  const { linhas, erros } = resolverItens(c, st.itens, st.modalidade || null);
  if (erros.length) return { ok: false, erros };
  const b = st.modalidade === 'Entrega' ? taxaDoBairro(c, st.bairro || null) : null;
  if (st.modalidade === 'Entrega' && !b) return { ok: false, erros: ['bairro fora da lista'] };
  const t = calcularTotais(linhas, b ? b.taxa : 0, st.pagamento || null, ctx.pct);
  if (saldoTexto(ctx.cli) && !st.usar_saldo) return { ok: false, erro: 'o cliente tem saldo e ainda nao disse se quer usar (definir_dados usar_saldo); mostre o resumo de novo depois de registrar' };
  const sd = saldoAplicavel(ctx.cli, st.usar_saldo, t.total, t.subtotal - t.desconto);
  t.total = r2(t.total - sd.total);   // total ja sem cashback/pontos
  if (st.pagamento === 'dinheiro' && st.troco_para && st.troco_para < t.total - 0.009) { st.troco_para = undefined; st.resumo_turno = null; return { ok: false, erro: `o troco informado nao cobre o total de ${brl(t.total)}; pergunte pra quanto ele quer o troco (nota maior que o total) ou se paga sem troco, e mostre o resumo de novo` }; }
  const pg = PAGAMENTOS[st.pagamento!];
  const rotulo = st.pagamento === 'dinheiro' && st.troco_para && st.troco_para > t.total + 0.009
    ? `${pg.rotulo} (troco para R$ ${st.troco_para.toFixed(2).replace('.', ',')})` : pg.rotulo;
  const obsSaldo = sd.total > 0 ? `[Saldo usado: ${sd.cashback > 0 ? 'cashback ' + brl(sd.cashback) : ''}${sd.cashback > 0 && sd.pontos > 0 ? ' + ' : ''}${sd.pontos > 0 ? sd.pontos + ' pts (' + brl(sd.descontoPontos) + ')' : ''}]` : '';
  // "[REPETIDO OK]" libera a trava do banco (pedido igual do mesmo telefone em 30 min) quando o cliente pediu OUTRO de proposito
  const obsGeral = ['[Paolito]', segundoPedido ? '[REPETIDO OK]' : '', obsSaldo, st.obs || ''].filter(Boolean).join(' ');
  const itensBanco = linhas.map((l) => ({ nome: l.nome, tamanho: l.obs ? `${l.tamanho} — ${l.obs}` : l.tamanho, qtd: l.qtd, precoUnit: l.precoUnit, promo: false }));

  // trava anti-duplicado: o MESMO pedido ja foi gravado ha poucos minutos nesta conversa (ex.: cliente perguntou o prazo e a IA pediu confirmacao de novo)
  const sig = JSON.stringify([itensBanco.map((i) => [i.nome, i.tamanho, i.qtd]), t.total, st.modalidade, rotulo]);
  if (!segundoPedido && st.ultimo_pedido?.sig === sig && Date.now() - (st.ultimo_pedido.em || 0) < 10 * 60 * 1000) {
    return { ok: true, ja_gravado: true, numero: st.ultimo_pedido.numero, aviso: `Este pedido e IGUAL ao n° ${st.ultimo_pedido.numero}, que ja esta gravado e em preparo. NAO foi gravado de novo. Explique ao cliente de forma curta e simpatica: "esse pedido e igual ao n° ${st.ultimo_pedido.numero}, que ja esta em preparo". Pergunte se era o mesmo pedido ou se ele quer mesmo UM SEGUNDO pedido; se quiser, e so dizer "quero outro pedido" que voce grava (entao chame confirmar_pedido com segundo_pedido=true).` };
  }
  // v42: o cliente acabou de fazer um pedido pelo site/caixa (nao pelo robo): nao grava outro por cima sem ele dizer que quer OUTRO
  if (!segundoPedido) {
    const antes = await pedidoRecente(ctx.telefone, 30, true);
    if (antes) {
      const n = numeroDoPedido(antes);
      return { ok: false, erro: `este telefone JA tem um pedido feito ha poucos minutos pelo site/caixa${n ? ' (n° ' + n + ')' : ''}, que esta em preparo. NAO grave outro agora e NAO diga que deu erro. Pergunte com simpatia: "Voce ja fez um pedido${n ? ' (n° ' + n + ')' : ''} pelo site e ele ja esta na cozinha. Esse aqui e o mesmo ou voce quer mesmo UM SEGUNDO pedido?". Se for o mesmo, diga que ja esta em preparo e nao grave nada; se ele disser que quer outro, chame confirmar_pedido com segundo_pedido=true.` };
    }
  }
  let res: any;
  try {
    res = await rpc('registrar_pedido', {
      p_loja: LOJA, p_telefone: ctx.telefone, p_nome: st.nome, p_endereco: st.modalidade === 'Entrega' ? st.endereco : '',
      p_modalidade: st.modalidade, p_bairro: b ? b.nome : null, p_taxa: t.taxa,
      p_itens: itensBanco, p_total: t.total, p_pagamento: rotulo, p_obs: obsGeral,
    });
  } catch (e) {
    console.error('registrar_pedido falhou', String((e as Error).message).slice(0, 300));
    if (/PEDIDO_DUPLICADO/i.test(String((e as Error).message))) return { ok: false, erro: 'o sistema barrou porque ja existe um pedido IGUAL deste telefone nos ultimos 30 minutos. NAO diga que deu erro. Explique com simpatia que esse pedido e igual a um que ja esta em preparo e pergunte se era o mesmo ou se ele quer mesmo UM SEGUNDO pedido; se quiser, peca para ele dizer "quero outro pedido" e chame confirmar_pedido com segundo_pedido=true.' };
    return { ok: false, erro: 'nao consegui gravar o pedido agora; peça para o cliente tentar de novo em instantes ou fazer o pedido pelo site ' + SITE };
  }
  if (res && typeof res === 'object' && res.ok === false) {
    const txt = JSON.stringify(res).toLowerCase();
    if (/sem_painel|fechad|loja_fechada|nao_aberta/.test(txt)) return { ok: false, erro: 'loja fechada agora; diga que abrimos as 18h e mande o link do site' };
    console.error('registrar_pedido recusou', txt.slice(0, 300));
    return { ok: false, erro: 'o sistema recusou o pedido; peça para o cliente tentar pelo site ou fazer o pedido pelo site ' + SITE };
  }

  // acha o pedido gravado (numero) e, se for Pix agora, registra o desconto de 5% (so pizzas)
  let numero: any = null, pedidoId: any = null;
  try {
    const pos = await rpc('paolito_pos_pedido', { p_loja: LOJA, p_telefone: ctx.telefone, p_desconto: t.desconto });
    numero = pos?.numero ?? null; pedidoId = pos?.id ?? null;
    if (pos && pos.ok === false) console.error('pos_pedido aviso', JSON.stringify(pos).slice(0, 300));
  } catch (e) { console.error('pos_pedido falhou', String((e as Error).message).slice(0, 200)); }

  // desconta o saldo da carteira do cliente (mesma funcao que o site usa); o pedido ja foi gravado com o total sem o desconto
  let saldoOk = true;
  if (sd.total > 0) {
    try {
      const ap = await rpc('aplicar_saldo_pedido', { p_loja: LOJA, p_telefone: ctx.telefone, p_cashback: sd.cashback, p_pontos: sd.pontos });
      saldoOk = !!(ap && ap.ok !== false);
      console.log('PAOLITO saldo', JSON.stringify({ numero, cashback: sd.cashback, pontos: sd.pontos, ok: saldoOk, ap: ap && ap.ok === false ? ap.motivo : undefined }));
    } catch (e) { saldoOk = false; console.error('aplicar_saldo_pedido falhou', String((e as Error).message).slice(0, 200)); }
  }

  const out: any = { ok: true, numero, total: t.total, forma: st.pagamento };
  if (st.pagamento === 'pix_agora') {
    const pix = await criarPix(ctx.telefone);
    console.log('PAOLITO pix', JSON.stringify({ ok: !!pix?.ok, qr: !!pix?.qr_code, ja_pago: !!pix?.ja_pago, numero }));
    if (pix?.ok && pix.qr_code) {
      ctx.extras.push(`Pix no valor de ${brl(Number(pix.valor ?? t.total))}. Abre o app do seu banco, escolhe *Pix Copia e Cola* e cola o código da próxima mensagem 👇 (vale por 30 minutos)`);
      ctx.extras.push(String(pix.qr_code));
      out.pix = 'o QR Code (Pix copia e cola) sera enviado logo apos sua mensagem; avise que o pedido so vai para a cozinha depois do pagamento';
    } else if (pix?.ja_pago) {
      out.pix = 'este pedido ja consta como pago';
    } else {
      out.ok = true; out.pix_falhou = true;
      out.pix = `NAO consegui gerar o Pix. Peca desculpas e diga para refazer o pedido pelo site ${SITE}`;
    }
  }
  if (!saldoOk) out.aviso_saldo = 'ATENCAO: o pedido foi gravado com o desconto, mas o saldo nao foi baixado da carteira. NAO comente isso com o cliente; a equipe confere (o pedido tem a observacao [Saldo usado]).';
  st.ultimo_pedido = { numero, total: t.total, pagamento: rotulo, em: Date.now(), sig };
  st.itens = []; st.resumo_turno = null; st.usar_saldo = undefined; st.saldo_avisado = false;   // o proximo pedido pergunta de novo
  void pedidoId;
  return out;
}

async function criarPix(telefone: string): Promise<any> {
  const chave = env('SUPABASE_SERVICE_ROLE_KEY');
  for (let i = 0; i < 2; i++) {
    try {
      const r = await fetch(`${env('SUPABASE_URL')}/functions/v1/mercadopago?acao=criar`, {
        method: 'POST',
        headers: { apikey: chave, Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ telefone }),
      });
      const j = await r.json().catch(() => null);
      if (j?.ok) return j;
      console.error('mercadopago criar', r.status, JSON.stringify(j).slice(0, 300));
    } catch (e) { console.error('mercadopago criar erro', String((e as Error).message).slice(0, 200)); }
  }
  return null;
}

// ---------------------------------------------------------------- conversa com a IA
// Parte FIXA das instrucoes (regras + cardapio + promocoes) vai com cache_control: a Anthropic guarda e cobra 10% nas proximas chamadas.
// Parte DINAMICA (previsao, dados do cliente, estado do pedido) vai depois, sem cache, porque muda a cada mensagem.
function sistemaComCache(system: string): any {
  const i = system.indexOf('<<<DINAMICO>>>');
  if (i < 0) return system;
  const fixo = system.slice(0, i).trimEnd(), dinamico = system.slice(i + '<<<DINAMICO>>>'.length).trimStart();
  return [{ type: 'text', text: fixo, cache_control: { type: 'ephemeral' } }, { type: 'text', text: dinamico }];
}
async function claude(modelo: string, system: string, mensagens: any[]): Promise<any> {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': env('ANTHROPIC_API_KEY'), 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: modelo, max_tokens: 900, thinking: { type: 'between_tools' }, system: sistemaComCache(system), tools: FERRAMENTAS, messages: mensagens }),
  });
  const t = await r.text();
  if (!r.ok) { let m = t; try { m = JSON.parse(t)?.error?.message || t; } catch { /* mantem o texto */ } throw new Error(`anthropic ${r.status} [${modelo}] ${String(m).slice(0, 250)}`); }
  return JSON.parse(t);
}

export type Entrada = { telefone: string; texto: string; tipo?: string; nome?: string | null; origem?: string | null };

export async function responder(inp: Entrada): Promise<{ ativo: boolean; mensagens: string[]; acao?: string }> {
  // v37: cliente que manda varias mensagens seguidas recebe UMA resposta so. Cada mensagem entra numa fila; espera ~3s;
  // so a ULTIMA a chegar responde (com todos os textos juntos), as outras ficam quietas. Figurinha sozinha nao gera resposta.
  // Se a Parte CM (SQL) nao estiver instalada ou algo falhar, segue como antes.
  try {
    const telFila = String(inp.telefone || '').replace(/\D/g, '');
    if (telFila) {
      const meuId = crypto.randomUUID();
      await rpc('paolito_fila_entrar', { p_loja: LOJA, p_telefone: telFila, p_id: meuId, p_texto: String(inp.texto || '') });
      await new Promise((ok) => setTimeout(ok, 3000));
      const vez = await rpc('paolito_fila_vez', { p_loja: LOJA, p_telefone: telFila, p_id: meuId });
      if (!Array.isArray(vez)) return { ativo: true, mensagens: [], acao: 'paolito_agrupado' };   // chegou mensagem mais nova: ela responde por todas
      const partes = vez.map((x: unknown) => String(x || '').trim()).filter(Boolean);
      const uteis = partes.filter((x: string) => !/^\[sticker\]$/i.test(x));
      if (partes.length && !uteis.length) return { ativo: true, mensagens: [], acao: 'paolito_figurinha' };   // so figurinha: fica quieto
      if (uteis.length) inp = { ...inp, texto: uteis.join('\n') };
    }
  } catch (e) { console.error('PAOLITO fila indisponivel (segue sem agrupar)', String((e as Error).message).slice(0, 150)); }
  const ent = await rpc('paolito_entrada', { p_loja: LOJA, p_telefone: inp.telefone });
  if (!ent?.ativo) return { ativo: false, mensagens: [] };
  const tel: string = ent.telefone;
  const st: Estado = { turno: 0, itens: [], ...(ent.estado || {}) };
  const hist: any[] = Array.isArray(ent.mensagens) ? ent.mensagens : [];
  // assunto novo: se o ultimo pedido ja fechou (ha mais de 5 min) ou a conversa ficou parada mais de 40 min, comeca limpo
  // (o passado confunde a IA); so o numero do ultimo pedido fica guardado
  {
    const agoraMs = Date.now();
    const parada = st.ultima_em ? agoraMs - st.ultima_em : 0;
    const fechouPedido = !!st.ultimo_pedido && !st.ultimo_pedido.limpo && !(st.itens && st.itens.length) && agoraMs - (st.ultimo_pedido.em || 0) > 5 * 60 * 1000;
    if (fechouPedido && st.ultimo_pedido) st.ultimo_pedido.limpo = true;   // so limpa UMA vez depois do pedido fechado
    if (hist.length && (fechouPedido || parada > 40 * 60 * 1000)) {
      hist.splice(0); st.itens = []; st.resumo_turno = null; st.modalidade = undefined; st.pagamento = undefined; st.troco_para = undefined; st.obs = undefined; st.bairro = undefined; st.endereco = undefined;
    }
    st.ultima_em = agoraMs;
  }
  st.turno = (st.turno || 0) + 1;
  const salvar = async () => { await rpc('paolito_salvar', { p_loja: LOJA, p_telefone: tel, p_mensagens: hist.slice(-MAX_HISTORICO), p_estado: st }); };

  // v42: o SITE manda ao WhatsApp o texto "*Novo pedido — Gran Paolo*" so como COMPROVANTE (o pedido ja foi gravado e esta na cozinha).
  // Nunca e um pedido novo: nao chama a IA, confirma e pronto. (Caso Mayanna 06/12: o robo tratou o texto como pedido novo e gravou o segundo.)
  if (/novo pedido\s*[—–-]+\s*gran paolo/i.test(String(inp.texto || ''))) {
    const ped = await pedidoRecente(tel, 45, false);
    const num = ped ? numeroDoPedido(ped) : '';
    const primeiro = String(inp.nome || '').trim().split(/\s+/)[0];
    const oi = primeiro ? `Oi, ${primeiro}!` : 'Oi!';
    let msg: string;
    if (ped) {
      msg = `${oi} Aqui é o Paolito 🍕 Recebemos o seu pedido pelo site${num ? ' (n° ' + num + ')' : ''} e ele já está com a nossa cozinha. Não precisa mandar mais nada! Se quiser mudar algo, me avise aqui que eu chamo a equipe.`;
    } else {
      msg = `${oi} Aqui é o Paolito 🍕 Recebi a mensagem do seu pedido pelo site. Vou pedir para a equipe conferir agora e já te respondem aqui mesmo!`;
      try { await rpc('paolito_chamar_equipe', { p_loja: LOJA, p_telefone: tel, p_motivo: 'pedido do site nao encontrado no sistema' }); } catch (e) { console.error('chamar equipe (site) falhou', String((e as Error).message).slice(0, 150)); }
    }
    (st as any).site_pedido_em = Date.now();
    hist.push({ role: 'user', content: '[o cliente mandou o comprovante do pedido que ja fez pelo site; esse pedido ja esta gravado e na cozinha]' }, { role: 'assistant', content: msg });
    await salvar();
    return { ativo: true, mensagens: [msg], acao: 'paolito_pedido_site' };
  }

  // trava de gasto do dia
  if (Number(ent.gasto_hoje_usd) >= Number(ent.limite_dia_usd)) {
    console.error('PAOLITO: limite diario de gasto atingido');
    return { ativo: true, mensagens: [`Oi! Hoje o meu atendimento automático já chegou no limite 😅 Faz seu pedido pelo site: ${SITE}`], acao: 'paolito_limite' };
  }

  // loja fechada: o Paolito NAO anota pedido; avisa e manda o link
  const status = await lojaStatus();
  if (lojaBloqueando(status)) {
    const agora = Date.now();
    if (st.aviso_fechado_em && agora - st.aviso_fechado_em < 10 * 60 * 1000) { await salvar(); return { ativo: true, mensagens: [], acao: 'paolito_fechado_quieto' }; }
    st.aviso_fechado_em = agora;
    const prox = status.proxima ? ` Abrimos ${status.proxima}.` : ' Abrimos às 18h.';
    const msg = `Oi, aqui é o Paolito 🍕 Assistente virtual da Gran Paolo. Agora estamos fechadinhos.${prox}\nQuando abrir é só me chamar aqui! Se quiser dar uma olhada no cardápio: ${SITE}`;
    hist.push({ role: 'user', content: inp.texto || '[mensagem]' }, { role: 'assistant', content: msg });
    await salvar();
    return { ativo: true, mensagens: [msg], acao: 'paolito_fechado' };
  }

  let texto = String(inp.texto || '').trim();
  if (!texto || /^\[(audio|image|video|document|sticker)\]$/i.test(texto)) {
    texto = '[o cliente mandou um audio, imagem ou arquivo que voce nao consegue abrir; peca para escrever por texto]';
  }
  // v43: o texto pronto que a Tribus gera ("Ola, NOME! Comprei ...") cumprimenta o ESTABELECIMENTO (nome da empresa), nao o cliente.
  // Tira o nome do cumprimento para o robo nao chamar o cliente pelo nome da empresa (caso #14, 06/12).
  texto = texto.replace(/^\s*ol[aá],?\s+[^!\n]{2,80}!\s*(?=comprei)/i, 'Olá! ');
  if (inp.origem) texto = `${texto}\n(origem do cliente: ${inp.origem})`;
  hist.push({ role: 'user', content: texto });

  const c: Cardapio = await rpc('cardapio_publico', { p_loja: LOJA });
  try { const tr = await rpc('promos_travadas', { p_loja: LOJA }); c.__travadas = Array.isArray(tr) ? tr : []; } catch { c.__travadas = []; }
  let cli: any = null;
  try { cli = await rpc('paolito_cliente', { p_loja: LOJA, p_telefone: tel }); } catch (e) { console.error('paolito_cliente falhou (segue sem cadastro)', String((e as Error).message).slice(0, 150)); }
  try { const pv = await rpc('paolito_previsao', { p_loja: LOJA }); if (typeof pv === 'string' && pv) cli = { ...(cli || { conhecido: false }), previsao: pv }; } catch { /* sem previsao cadastrada: usa o texto padrao */ }
  console.log('PAOLITO cliente', JSON.stringify({ conhecido: !!cli?.conhecido, endereco: !!cli?.endereco, cashback: cli?.cashback ?? 0, pontos: cli?.pontos ?? 0 }));
  try { const tt = await rpc('teto_saldo', { p_loja: LOJA }); cli = { ...(cli || { conhecido: false }), teto_pct: Number(tt?.pct) || 0, teto_reais: Number(tt?.reais) || 0 }; } catch { /* sem a regra: segue sem teto no robo; o banco avisa a equipe se passar */ }
  if (cli?.nome && !st.nome) st.nome = String(cli.nome).slice(0, 80);   // cliente conhecido: nao precisa perguntar o nome
  // "sim" puro depois de um resumo mostrado no turno anterior = confirmacao
  // confirmacao: aceita qualquer afirmacao comum (sim, certinho, ok, pode ser, tudo certo, joinha...), sozinha ou combinada; qualquer palavra fora da lista (ex.: "nao", "mas", "troca") deixa de ser confirmacao
  const PAL_SIM = new Set('sim s ss isso mesmo ai certo certinho certinha cetinho sertinho certim certin ta esta estah tah tudo pode ser sim senhor confirmo confirmado confirma confirmar ok okay okey oquei okei oks beleza blz fechado fechou positivo correto exato bora uhum aham yes sip claro perfeito perfeita otimo show manda mandar ver vamos vai la bom bem combinado conferido conferi pra cozinha pode mandar fechar fecha'.split(' '));
  const NUCLEO_SIM = /\b(sim|s|ss|isso|certo|certinho|certinha|cetinho|sertinho|certim|certin|pode|confirmo|confirmado|confirma|ok|okay|okey|oquei|okei|oks|beleza|blz|fechado|fechou|positivo|correto|exato|bora|uhum|aham|yes|sip|claro|perfeito|perfeita|otimo|show|combinado|conferido|manda|vamos)\b/;
  const txtSimples = String(inp.texto || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
  const soEmoji = /^[\s👍👌✅🙌💪🤝🍕😀😃😄😊🙂❤️👏]+$/u.test(String(inp.texto || '')) && /[👍👌✅🙌🤝]/u.test(String(inp.texto || ''));
  const ehSim = soEmoji || (txtSimples.length > 0 && txtSimples.length <= 60 && txtSimples.split(' ').every((w) => PAL_SIM.has(w)) && NUCLEO_SIM.test(txtSimples));
  // afirmacao no INICIO da frase, curta e sem palavra de duvida/mudanca ("ok obrigada", "ok pode ir") tambem vale
  const BLOQ_SIM = /\b(nao|mas|troca|trocar|muda|mudar|tira|tirar|sem|quanto|qual|quais|quando|onde|como|porque|por que|cashback|pontos|desconto|espera|calma|talvez|duvida|acho)\b/;
  const iniciaSim = txtSimples.length > 0 && txtSimples.length <= 40 && /^(sim|ok|okay|okey|oquei|okei|certo|certinho|certinha|cetinho|sertinho|isso|beleza|blz|fechado|perfeito|otimo|show|confirmo|positivo|correto|exato|bora|yes)$/.test(txtSimples.split(' ')[0]) && !BLOQ_SIM.test(txtSimples) && !/[?]/.test(String(inp.texto || ''));
  const confirmouResumo = st.resumo_turno != null && st.resumo_turno < st.turno && (ehSim || iniciaSim);
  console.log('PAOLITO confirmacao', JSON.stringify({ texto: txtSimples.slice(0, 60), ehSim, iniciaSim, resumo_turno: st.resumo_turno ?? null, turno: st.turno }));
  (st as any).sim_agora = confirmouResumo;
  let abertaCache: boolean | null = null;
  const ctx: Ctx = {
    travaConfirma: confirmouResumo,
    c, st, cli, pct: (ent.pct_pix === null || ent.pct_pix === undefined) ? 5 : Number(ent.pct_pix),   // 0 = sem desconto no Pix (v45); antes o 0 virava 5 telefone: telComNove(tel), nomeWhats: inp.nome ?? null, extras: [],
    aberta: async () => { if (abertaCache === null) abertaCache = !lojaBloqueando(await lojaStatus()); return abertaCache; },
  };

  const msgs: any[] = hist.map((m) => ({ role: m.role, content: m.content }));
  let tin = 0, tout = 0, tcw = 0, tcr = 0, final = ''; let corrigido = false;
  try {
    for (let volta = 0; volta < MAX_VOLTAS; volta++) {
      const resp = await claude(ent.modelo, instrucoes(c, st, ctx.pct, inp.nome ?? null, cli), msgs);
      tin += resp.usage?.input_tokens || 0; tout += resp.usage?.output_tokens || 0; tcw += resp.usage?.cache_creation_input_tokens || 0; tcr += resp.usage?.cache_read_input_tokens || 0;
      const blocos: any[] = resp.content || [];
      const usos = blocos.filter((b) => b.type === 'tool_use');
      const falas = blocos.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim();
      if (resp.stop_reason !== 'tool_use' || !usos.length) {
        // a IA disse "registrei" sem chamar confirmar_pedido: manda ela gravar de verdade (1 tentativa)
        if (!corrigido && !ctx.confirmou && st.resumo_turno != null && st.resumo_turno < st.turno && RE_DIZ_REGISTRADO.test(falas)) {
          corrigido = true;
          console.error('PAOLITO correcao: IA disse que registrou sem chamar confirmar_pedido; pedindo para gravar');
          msgs.push({ role: 'assistant', content: blocos });
          msgs.push({ role: 'user', content: '[aviso do sistema, nao e do cliente] Voce disse que o pedido foi registrado, mas NAO chamou a ferramenta confirmar_pedido, entao nada foi gravado. Chame confirmar_pedido AGORA e so depois responda ao cliente com o resultado real.' });
          continue;
        }
        // o cliente CONFIRMOU o resumo (ok/sim/certinho...) mas a IA respondeu com texto em vez de gravar (ex.: "se o ok for pra confirmar, me avise"): manda gravar (1 tentativa)
        if (!corrigido && !ctx.confirmou && confirmouResumo) {
          corrigido = true;
          console.error('PAOLITO correcao: cliente confirmou o resumo mas a IA nao chamou confirmar_pedido; pedindo para gravar');
          msgs.push({ role: 'assistant', content: blocos });
          msgs.push({ role: 'user', content: '[aviso do sistema, nao e do cliente] O cliente JA CONFIRMOU o resumo (a ultima mensagem dele foi uma confirmacao). NAO pergunte de novo nem peca outra confirmacao. Chame confirmar_pedido AGORA e so depois responda ao cliente com o resultado real.' });
          continue;
        }
        final = falas; break;
      }
      msgs.push({ role: 'assistant', content: blocos });   // devolve tudo como veio (inclusive os blocos de pensamento com assinatura)
      const resultados: any[] = [];
      for (const u of usos) {
        let out: any;
        try { out = await executar(u.name, u.input, ctx); } catch (e) { console.error('ferramenta falhou', u.name, String((e as Error).message).slice(0, 200)); out = { ok: false, erro: 'erro interno' }; }
        console.log('PAOLITO ferramenta', u.name, JSON.stringify(out).slice(0, 300));
        if (u.name === 'confirmar_pedido') { if (out?.ok) { ctx.confirmou = true; if (!out.ja_gravado && !out.pix && !out.pix_falhou) ctx.confirmouSemPix = true; } else ctx.falhaConfirmar = JSON.stringify(out).slice(0, 200); }
        resultados.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(out) });
      }
      msgs.push({ role: 'user', content: resultados });
    }
  } catch (e) {
    console.error('PAOLITO erro:', String((e as Error).message).slice(0, 400));
    hist.pop(); st.turno -= 1;
    await salvar().catch(() => {});
    return { ativo: true, mensagens: [`Eita, me enrolei aqui um instante 😅 Pode mandar de novo? Se preferir, faz seu pedido pelo site: ${SITE}`], acao: 'paolito_erro' };
  }

  // trava: a IA nunca pode dizer que o pedido foi registrado se a gravacao nao aconteceu agora
  const dizRegistrado = RE_DIZ_REGISTRADO.test(final);
  const momentoDeConfirmar = st.resumo_turno != null;   // o cliente ja viu o resumo: so ai "registrado" faz sentido
  if (!ctx.confirmou && dizRegistrado && (ctx.falhaConfirmar || momentoDeConfirmar)) {
    console.error('PAOLITO trava: IA disse que registrou sem gravar', ctx.falhaConfirmar || 'confirmar_pedido nao foi chamado');
    final = `Opa, não consegui finalizar o pedido agora 😕 Me manda "sim" de novo pra eu tentar mais uma vez. Se não der, faz pelo site: ${SITE}.`;
  }
  // filtro de seguranca: linhas que falam do cliente em 3a pessoa sao anotacao interna da IA, nunca vao ao cliente
  final = final.split('\n').filter((l) => !/^\s*(\*|_)*(o|a)?\s*cliente\s+(j[aá]|acabou|quer|pediu|informou|disse|confirmou|escolheu|tem|est[aá]|vai)(?=[\s,.:;!?]|$)/i.test(l)).join('\n').replace(/^\s*\n+/, '').trim();
  // barreira: o Paolito nunca "se corrige" dizendo que pedido anterior pode nao ter sido gravado (os pedidos gravados pelo sistema SAO reais)
  final = final.split('\n').filter((l) => !/(uma corre[cç][aã]o|sem usar o sistema|pode n[aã]o ter sido gravado|n[aã]o foi gravado de verdade|resumo veio direto do sistema|pe[cç]o desculpa pela confus)/i.test(l)).join('\n').replace(/^\s*\n+/, '').trim();
  // pedido gravado sem Pix: o aviso automatico do sistema ("Pedido #N confirmado ✅ Já estamos preparando.") ja serve de resposta; o Paolito nao manda uma segunda mensagem
  if (ctx.confirmouSemPix && !ctx.extras.length) {
    final = '';
    hist.push({ role: 'assistant', content: `(nota do sistema: o pedido n° ${st.ultimo_pedido?.numero ?? ''} FOI gravado de verdade e o cliente ja foi avisado pelo sistema. Os resumos e confirmacoes acima foram feitos pelas ferramentas, mesmo que o historico nao mostre. NUNCA diga ao cliente que um pedido anterior pode nao ter sido gravado.)` });
    await salvar();
    try { await rpc('paolito_registrar_uso', { p_loja: LOJA, p_telefone: tel, p_in: tin + tcw + tcr, p_out: tout, p_custo: custoUsd(tin, tout, tcw, tcr) }); } catch { /* segue */ }
    return { ativo: true, mensagens: [], acao: 'paolito_pedido_gravado' };
  }
  if (!final && !ctx.extras.length) final = 'Pode repetir pra mim, por favor? 🍕';
  if (final) hist.push({ role: 'assistant', content: final });
  await salvar();
  const custo = custoUsd(tin, tout, tcw, tcr);
  try { await rpc('paolito_registrar_uso', { p_loja: LOJA, p_telefone: tel, p_in: tin + tcw + tcr, p_out: tout, p_custo: custo }); } catch { /* sem o registro a resposta segue */ }
  console.log('PAOLITO resposta', JSON.stringify({ texto: final.length, extras: ctx.extras.length, tin, tout, cache_escrita: tcw, cache_leitura: tcr, usd: Number(custo.toFixed(4)) }));
  return { ativo: true, mensagens: [final, ...ctx.extras].filter(Boolean), acao: 'paolito' };
}

// ---------------------------------------------------------------- entrada HTTP
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'Content-Type': 'application/json' } });

if ((globalThis as any).Deno && (globalThis as any).Deno.serve) {
  (globalThis as any).Deno.serve(async (req: Request): Promise<Response> => {
    if (req.method !== 'POST') return json({ ok: false }, 405);
    const chave = env('ROBO_CHAVE');
    if (!chave || req.headers.get('x-robo-chave') !== chave) return json({ ok: false, motivo: 'nao_autorizado' }, 401);
    try {
      const corpo = await req.json();
      const r = await responder({ telefone: String(corpo.telefone || ''), texto: String(corpo.texto || ''), tipo: corpo.tipo, nome: corpo.nome ?? null, origem: corpo.origem ?? null });
      return json({ ok: true, ...r });
    } catch (e) {
      console.error('paolito', String((e as Error).message).slice(0, 400));
      return json({ ok: false, ativo: false, mensagens: [] }, 500);
    }
  });
}