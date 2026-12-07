// Feed de anúncios de concorrentes (Biblioteca de Anúncios da Meta, Brasil).
//
// A coleta é feita pelo Claude com o conector Meta Ads (ads_library_search), uma
// consulta por page_id, e gravada como coleta bruta em
// docs/data/history/competitor-ads/AAAA-MM-DD.json. Este script NÃO consulta a Meta:
// ele valida as coletas brutas e publica o feed consolidado.
//
// Regras de integridade (mesmas do restante do feed):
// - página não coletada fica null, nunca zero;
// - a Meta não informa investimento nem impressões de anúncios comerciais no Brasil;
//   o feed não estima esses valores;
// - a amostra traz no máximo 50 anúncios por página (os mais recentes); quando a página
//   tem mais anúncios ativos do que a amostra, métricas de amostra são marcadas parciais;
// - tema e oferta saem de regras de domínio auditáveis sobre o título do anúncio.
//
// Uso:
//   node collector/competitor-ads.mjs build      gera competitor-ads.json e o status
//   node collector/competitor-ads.mjs validate   valida as coletas brutas e o feed publicado

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const CONFIG_PATH = resolve(ROOT, "collector/competitor-ads-config.json");
const HISTORY_DIR = resolve(ROOT, "docs/data/history/competitor-ads");
const FEED_PATH = resolve(ROOT, "docs/data/competitor-ads.json");
const STATUS_PATH = resolve(ROOT, "docs/data/competitor-ads-status.json");

export const JANELA_NOVOS_DIAS = 7;
export const MIN_CONCORRENTES = 6;
const DAY = 86400;

// ---------------------------------------------------------------------------
// Classificação por regras de domínio (ordem importa: a primeira regra vence).

export const normalize = (text) =>
  String(text ?? "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();

/** Remove repetições "A | A | B" que a Meta devolve em títulos de anúncios dinâmicos. */
export function cleanTitle(title) {
  const parts = String(title ?? "")
    .split(" | ")
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return [...new Set(parts)].join(" | ");
}

export const TEMAS = [
  ["previdencia", /previd|pgbl|vgbl|aposentad/],
  ["internacional", /dolar|offshore|\btrust\b|exterior|\beua\b|morar fora|visto|lei 14\.?754|la fora|imigr/],
  ["educacao", /masterclass|mentoria|\bcurso|webin|\baula/],
  ["renda_variavel", /renda variavel|\bacoes\b|dividend|swing trade|\btrade\b|bolsa|\bfiis?\b|fundos imobiliarios/],
  ["renda_fixa", /ipca|pre-?fixado|tesouro|\bcdb\b|renda fixa|rendimento-alvo|\btitulos?\b/],
  ["imposto", /imposto|\bdeduz|\bir\b/],
  ["sucessao_holding", /holding|sucess|heranc|estrutura/],
  ["consorcio_credito", /consorcio|credito|financiamento|imovel|\bcarro|\bcarta\b|ademicon/],
  ["seguros", /seguro|protecao/],
  ["banco_cartao", /cartao|cartoes|banking|\bbanco\b|salario|\bconta\b|porto bank/],
  ["planejamento_patrimonial", /patrimon|planej|carteira|investimento|estrategia|vivendo de renda|parar\?/],
];

export const OFERTAS = [
  ["isca_digital", /guia|e-?book|material|simulador|simule|masterclass|webin|ranking|calculadora|gratuit|gratis|mentoria|baixe|acesse/],
  ["contato_direto", /especialista|\bfale\b|converse|agende|whatsapp|consultor/],
  ["produto_conta", /abra|cadastro|cartao|cartoes|\bconta\b|salario|banking|credito pessoal|porto bank/],
];

const isEmptyTitle = (title) => !title || /\{\{.*\}\}/.test(title);

export function classify(title, pageName = "") {
  const clean = cleanTitle(title);
  if (isEmptyTitle(clean)) return { tema: "sem_texto", oferta: "sem_texto" };
  const n = normalize(clean);
  if (pageName && n === normalize(pageName)) return { tema: "institucional", oferta: "institucional" };
  const tema = TEMAS.find(([, re]) => re.test(n))?.[0] ?? "outros";
  const oferta = OFERTAS.find(([, re]) => re.test(n))?.[0] ?? "institucional";
  return { tema, oferta };
}

// ---------------------------------------------------------------------------
// Leitura e validação das coletas brutas.

export function loadConfig(path = CONFIG_PATH) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  const ids = new Set();
  const pages = new Set();
  for (const c of config.concorrentes ?? []) {
    if (!/^[a-z0-9_]+$/.test(c.id) || ids.has(c.id)) throw new Error(`id de concorrente inválido: ${c.id}`);
    ids.add(c.id);
    if (!Array.isArray(c.paginas) || !c.paginas.length) throw new Error(`${c.id} sem páginas`);
    for (const p of c.paginas) {
      if (!/^\d{6,20}$/.test(p.pageId) || pages.has(p.pageId)) throw new Error(`pageId inválido: ${p.pageId}`);
      pages.add(p.pageId);
    }
  }
  return config;
}

/** Valida uma coleta bruta. Lança erro em vez de "corrigir" dados. */
export function validateRaw(raw, label = "coleta") {
  const errors = [];
  if (raw?.formato !== "coleta_bruta_v1") errors.push("formato diferente de coleta_bruta_v1");
  if (raw?.fonte !== "meta_ad_library") errors.push("fonte diferente de meta_ad_library");
  if (!raw?.dataColeta || Number.isNaN(Date.parse(raw.dataColeta))) errors.push("dataColeta inválida");
  if (raw?.statusAnuncio !== "ACTIVE") errors.push("statusAnuncio deve ser ACTIVE");
  if (!Array.isArray(raw?.paginas) || !raw.paginas.length) errors.push("sem páginas");
  const collected = Date.parse(raw?.dataColeta ?? "") / 1000;
  const seenPages = new Set();
  const seenAds = new Set();
  for (const page of raw?.paginas ?? []) {
    const where = `${label} página ${page.pageId}`;
    if (!/^\d{6,20}$/.test(String(page.pageId))) errors.push(`${where}: pageId inválido`);
    if (seenPages.has(page.pageId)) errors.push(`${where}: página repetida`);
    seenPages.add(page.pageId);
    if (!Number.isInteger(page.ativosEstimados) || page.ativosEstimados < 0)
      errors.push(`${where}: ativosEstimados inválido`);
    if (!Array.isArray(page.titulos)) errors.push(`${where}: titulos ausente`);
    if (!Array.isArray(page.anuncios)) {
      errors.push(`${where}: anuncios ausente`);
      continue;
    }
    if (page.anuncios.length > (raw.limitePorPagina ?? 50)) errors.push(`${where}: amostra acima do limite`);
    if (Number.isInteger(page.ativosEstimados) && page.anuncios.length > page.ativosEstimados)
      errors.push(`${where}: amostra maior que o total estimado`);
    for (const ad of page.anuncios) {
      const [id, start, titleIndex] = Array.isArray(ad) ? ad : [];
      if (!/^\d{6,25}$/.test(String(id))) errors.push(`${where}: id de anúncio inválido ${id}`);
      if (seenAds.has(id)) errors.push(`${where}: anúncio repetido ${id}`);
      seenAds.add(id);
      if (!Number.isInteger(start) || start < 1_500_000_000 || start > collected + DAY)
        errors.push(`${where}: início inválido no anúncio ${id}`);
      if (!Number.isInteger(titleIndex) || titleIndex < 0 || titleIndex >= (page.titulos?.length ?? 0))
        errors.push(`${where}: índice de título inválido no anúncio ${id}`);
    }
  }
  if (errors.length) throw new Error(`Coleta inválida (${label}):\n- ${errors.join("\n- ")}`);
  return raw;
}

export function loadHistory(dir = HISTORY_DIR) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .sort()
    .map((file) => validateRaw(JSON.parse(readFileSync(resolve(dir, file), "utf8")), file));
}

// ---------------------------------------------------------------------------
// Consolidação.

const isoDay = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 10);
const median = (values) => {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const countBy = (items, key) =>
  items.reduce((acc, item) => ((acc[item[key]] = (acc[item[key]] ?? 0) + 1), acc), {});

function pageTotals(snapshot, competitor) {
  const pages = competitor.paginas.map((p) => snapshot.paginas.find((x) => x.pageId === p.pageId));
  if (pages.some((p) => !p)) return null;
  return pages.reduce((sum, p) => sum + p.ativosEstimados, 0);
}

export function buildFeed(config, history, generatedAt = new Date().toISOString()) {
  if (!history.length) throw new Error("Nenhuma coleta bruta encontrada.");
  const latest = history.at(-1);
  const previous = history.length > 1 ? history.at(-2) : null;
  const collectedAt = Date.parse(latest.dataColeta) / 1000;

  // Primeira vez em que cada anúncio apareceu em uma coleta.
  const firstSeen = new Map();
  for (const snapshot of history)
    for (const page of snapshot.paginas)
      for (const [id] of page.anuncios) if (!firstSeen.has(id)) firstSeen.set(id, snapshot.dataColeta);

  const anuncios = [];
  const concorrentes = config.concorrentes.map((competitor) => {
    const pages = competitor.paginas.map((meta) => ({
      meta,
      raw: latest.paginas.find((p) => p.pageId === meta.pageId) ?? null,
    }));
    const collected = pages.every((p) => p.raw);
    const ads = [];
    for (const { meta, raw } of pages) {
      if (!raw) continue;
      for (const [id, start, titleIndex] of raw.anuncios) {
        const titulo = cleanTitle(raw.titulos[titleIndex]);
        const { tema, oferta } = classify(titulo, meta.nome);
        const ad = {
          id,
          concorrente: competitor.id,
          pageId: meta.pageId,
          pagina: meta.nome,
          titulo: isEmptyTitle(titulo) ? null : titulo,
          inicio: isoDay(start),
          diasNoAr: Math.max(0, Math.floor((collectedAt - start) / DAY)),
          tema,
          oferta,
          primeiraColeta: firstSeen.get(id),
          snapshotUrl: `https://www.facebook.com/ads/library/?id=${id}`,
        };
        ads.push(ad);
        anuncios.push(ad);
      }
    }

    const ativos = collected ? pageTotals(latest, competitor) : null;
    const anteriores = previous ? pageTotals(previous, competitor) : null;
    const amostraCompleta = collected && pages.every((p) => p.raw.anuncios.length >= p.raw.ativosEstimados);
    const recentes = ads.filter((a) => a.diasNoAr < JANELA_NOVOS_DIAS);
    // Em página com amostra incompleta e todos os anúncios da amostra recentes, a
    // contagem de novos é apenas um piso: pode haver mais anúncios novos fora da amostra.
    const novosParcial = pages.some(
      (p) =>
        p.raw &&
        p.raw.anuncios.length < p.raw.ativosEstimados &&
        p.raw.anuncios.every(([, start]) => collectedAt - start < JANELA_NOVOS_DIAS * DAY),
    );
    const idades = ads.map((a) => a.diasNoAr);

    const porTitulo = new Map();
    for (const ad of ads) {
      const key = ad.titulo ?? "(sem texto)";
      const entry = porTitulo.get(key) ?? { titulo: ad.titulo, variacoes: 0, maisAntigo: ad.inicio, tema: ad.tema, oferta: ad.oferta, exemplo: ad.snapshotUrl };
      entry.variacoes += 1;
      if (ad.inicio < entry.maisAntigo) entry.maisAntigo = ad.inicio;
      porTitulo.set(key, entry);
    }
    const criativos = [...porTitulo.values()]
      .map((c) => ({ ...c, diasNoAr: Math.floor((collectedAt - Date.parse(`${c.maisAntigo}T00:00:00Z`) / 1000) / DAY) }))
      .sort((a, b) => b.variacoes - a.variacoes || b.diasNoAr - a.diasNoAr);

    const serie = history.map((snapshot) => ({
      data: snapshot.dataColeta.slice(0, 10),
      ativosEstimados: pageTotals(snapshot, competitor),
    }));

    return {
      id: competitor.id,
      nome: competitor.nome,
      grupo: competitor.grupo,
      paginas: pages.map(({ meta, raw }) => ({
        pageId: meta.pageId,
        nome: meta.nome,
        ativosEstimados: raw ? raw.ativosEstimados : null,
        amostra: raw ? raw.anuncios.length : null,
        bibliotecaUrl: `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=BR&view_all_page_id=${meta.pageId}`,
      })),
      coletado: collected,
      ativosEstimados: ativos,
      variacaoAtivos: ativos != null && anteriores != null ? ativos - anteriores : null,
      amostra: collected ? ads.length : null,
      amostraCompleta: collected ? amostraCompleta : null,
      novos7d: collected ? recentes.length : null,
      novos7dParcial: collected ? novosParcial : null,
      idadeMedianaDias: collected ? median(idades) : null,
      maisAntigoDias: collected && amostraCompleta && idades.length ? Math.max(...idades) : null,
      temas: collected ? countBy(ads, "tema") : null,
      ofertas: collected ? countBy(ads, "oferta") : null,
      criativos: collected ? criativos : null,
      serie,
    };
  });

  const coletados = concorrentes.filter((c) => c.coletado).length;
  if (coletados < MIN_CONCORRENTES)
    throw new Error(`Apenas ${coletados} concorrentes coletados; mínimo ${MIN_CONCORRENTES}. Feed não publicado.`);

  const body = {
    fonte: "meta_ad_library",
    metodo: latest.metodo,
    pais: latest.pais,
    statusAnuncio: latest.statusAnuncio,
    limitePorPagina: latest.limitePorPagina,
    janelaNovosDias: JANELA_NOVOS_DIAS,
    classificacao: "regras_de_dominio_anuncios_v1",
    dataColeta: latest.dataColeta,
    coletaAnterior: previous?.dataColeta ?? null,
    coletas: history.map((h) => h.dataColeta),
    limitacoes: [
      "A Meta não divulga investimento nem impressões de anúncios comerciais no Brasil; o feed não estima esses valores.",
      "Ativos estimados é a contagem informada pela Biblioteca de Anúncios para cada página.",
      `A amostra traz até ${latest.limitePorPagina} anúncios por página, os mais recentes; com amostra parcial, temas e idades descrevem só esses anúncios.`,
      "Tema e oferta vêm de regras sobre o título do anúncio; anúncios sem texto ou dinâmicos ficam como sem_texto.",
    ],
    concorrentes,
    anuncios: anuncios.sort((a, b) => b.inicio.localeCompare(a.inicio) || a.id.localeCompare(b.id)),
  };
  const versaoDados = createHash("sha256").update(JSON.stringify(body)).digest("hex").slice(0, 16);
  const feed = { status: "ok", versaoDados, geradoEm: generatedAt, ...body };
  const status = {
    status: "ok",
    versaoDados,
    ultimaVerificacao: generatedAt,
    dataColeta: latest.dataColeta,
    fonte: "meta_ad_library",
    classificacao: body.classificacao,
    concorrentesConfigurados: config.concorrentes.length,
    concorrentesColetados: coletados,
    anuncios: anuncios.length,
    coletas: history.length,
  };
  return { feed, status };
}

export function validateFeed(feed, status) {
  const errors = [];
  if (feed?.status !== "ok") errors.push("feed sem status ok");
  if (!feed?.versaoDados || feed.versaoDados !== status?.versaoDados) errors.push("versões de feed e status diferentes");
  if (feed?.fonte !== "meta_ad_library") errors.push("fonte inesperada");
  if (!Array.isArray(feed?.concorrentes) || feed.concorrentes.length < MIN_CONCORRENTES) errors.push("concorrentes insuficientes");
  for (const c of feed?.concorrentes ?? []) {
    if (c.coletado && !(c.ativosEstimados >= 0)) errors.push(`${c.id}: ativos ausentes`);
    if (!c.coletado && c.ativosEstimados !== null) errors.push(`${c.id}: não coletado deve ser null`);
  }
  const ids = new Set();
  for (const a of feed?.anuncios ?? []) {
    if (ids.has(a.id)) errors.push(`anúncio repetido ${a.id}`);
    ids.add(a.id);
  }
  if (errors.length) throw new Error(`Feed de concorrentes inválido:\n- ${errors.join("\n- ")}`);
}

// ---------------------------------------------------------------------------
// CLI

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename);
if (isMain) {
  const command = process.argv[2] ?? "build";
  const config = loadConfig();
  const history = loadHistory();
  if (command === "build") {
    const { feed, status } = buildFeed(config, history);
    // Sem mudança de dados, mantém os arquivos (evita commit só de horário).
    const current = existsSync(FEED_PATH) ? JSON.parse(readFileSync(FEED_PATH, "utf8")) : null;
    if (current?.versaoDados === feed.versaoDados) {
      console.log(`Sem mudança de dados (versão ${feed.versaoDados}).`);
    } else {
      writeFileSync(FEED_PATH, `${JSON.stringify(feed, null, 2)}\n`);
      writeFileSync(STATUS_PATH, `${JSON.stringify(status, null, 2)}\n`);
      console.log(`Feed publicado: ${status.concorrentesColetados}/${status.concorrentesConfigurados} concorrentes, ${status.anuncios} anúncios, versão ${feed.versaoDados}.`);
    }
  } else if (command === "validate") {
    console.log(`${history.length} coleta(s) bruta(s) válida(s).`);
    if (existsSync(FEED_PATH)) {
      validateFeed(JSON.parse(readFileSync(FEED_PATH, "utf8")), JSON.parse(readFileSync(STATUS_PATH, "utf8")));
      console.log("Feed publicado válido.");
    }
  } else {
    console.error(`Comando desconhecido: ${command}`);
    process.exit(1);
  }
}
