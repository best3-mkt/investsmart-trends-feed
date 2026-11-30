// Descoberta por UF dos termos mais buscados e em alta na categoria Finanças do
// Google Trends Explore, sem palavra-chave de entrada: a própria categoria define o
// universo. Em seguida, os termos com maior presença entre UFs recebem um índice
// comparável por estado (interesse por sub-região).
//
// Fonte: endpoints públicos não oficiais do Google Trends (scraping leve).
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isExcludedContext, isFinancialSearch, normalizeTopic } from "./finance-relevance.mjs";
import { createTrendsClient } from "./trends-client.mjs";

export const UFS = [
  "AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS",
  "MG", "PA", "PB", "PR", "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC",
  "SP", "SE", "TO",
];
export const FINANCE_CATEGORY = { id: 7, nome: "Finanças" };
export const DEFAULT_TIME = "now 7-d";
/** O Google exibe "Aumento repentino" (breakout) para crescimentos acima de 5.000%. */
export const BREAKOUT_MIN = 5000;
export const MIN_UF_SUCCESS = 20;
export const EXTRACTION = "google_trends_explore_categoria";

const DATA_DIR = resolve(import.meta.dirname, "../docs/data");

const toNumber = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export function findWidget(explore, id) {
  const widget = Array.isArray(explore?.widgets) ? explore.widgets.find((w) => w?.id === id) : null;
  if (!widget?.token || !widget?.request) throw new Error(`Widget ${id} ausente na resposta do Google`);
  return widget;
}

/** Geo efetivamente aplicado pelo Google ao widget ("BR" ou "BR-SP"). */
export function widgetGeo(widget) {
  const geo = widget?.request?.restriction?.geo ?? widget?.request?.geo ?? {};
  if (typeof geo.region === "string" && geo.region.includes("-")) return geo.region;
  if (geo.country && geo.region) return `${geo.country}-${geo.region}`;
  return geo.country ?? null;
}

export function assertGeo(widget, expected) {
  const got = widgetGeo(widget);
  if (got !== expected) throw new Error(`Google aplicou geo ${got} em vez de ${expected}`);
}

/**
 * Converte rankedList [TOP, RISING] em listas limpas. Variações de acento/caixa
 * ("dolar" e "dólar") são unificadas mantendo a primeira posição informada.
 */
export function parseRelatedQueries(data) {
  const lists = data?.default?.rankedList;
  if (!Array.isArray(lists) || lists.length < 2) {
    throw new Error("Consultas relacionadas fora do formato rankedList [TOP, RISING]");
  }
  const build = (list, map) => {
    const out = [];
    const byKey = new Map();
    for (const raw of Array.isArray(list?.rankedKeyword) ? list.rankedKeyword : []) {
      const termo = typeof raw?.query === "string" ? raw.query.trim() : "";
      if (!termo || isExcludedContext(termo)) continue;
      const chave = normalizeTopic(termo);
      const prior = byKey.get(chave);
      if (prior) {
        if (!prior.variantes.includes(termo)) prior.variantes.push(termo);
        continue;
      }
      const item = { posicao: out.length + 1, termo, chave, variantes: [termo], ...map(raw) };
      item.nucleoInvestimentos = isFinancialSearch(termo);
      byKey.set(chave, item);
      out.push(item);
    }
    return out;
  };
  const top = build(lists[0], (raw) => ({ indice: toNumber(raw.value) }));
  const emAlta = build(lists[1], (raw) => {
    const value = toNumber(raw.value);
    return {
      crescimentoPct: value != null && value < BREAKOUT_MIN ? value : null,
      aumentoRepentino: value != null && value >= BREAKOUT_MIN,
      rotuloFonte: typeof raw.formattedValue === "string" ? raw.formattedValue : null,
    };
  });
  return { top, emAlta };
}

/** Índice 0–100 por UF; UF sem dado fica null (nunca zero). */
export function parseComparedGeo(data) {
  const rows = data?.default?.geoMapData;
  if (!Array.isArray(rows)) throw new Error("geoMapData ausente na resposta do Google");
  const values = new Map();
  for (const row of rows) {
    const match = /^BR-([A-Z]{2})$/.exec(String(row?.geoCode ?? ""));
    if (!match || !UFS.includes(match[1])) continue;
    const hasData = Array.isArray(row.hasData) ? row.hasData[0] === true : true;
    const value = toNumber(row.value?.[0]);
    values.set(match[1], hasData && value != null && value >= 0 && value <= 100 ? value : null);
  }
  if (!values.size) throw new Error("Nenhuma UF brasileira no mapa do Google");
  return UFS.map((uf) => ({ uf, indice: values.has(uf) ? values.get(uf) : null }));
}

/** Termos presentes em mais UFs (Top ou Em alta) ganham a comparação entre estados. */
export function selectComparisonTerms(estados, limit) {
  const stats = new Map();
  for (const estado of estados) {
    for (const item of [...estado.top, ...estado.emAlta]) {
      const s = stats.get(item.chave) ?? { termo: item.termo, ufs: new Set(), peso: 0 };
      s.ufs.add(estado.uf);
      s.peso += item.indice ?? 50;
      stats.set(item.chave, s);
    }
  }
  return [...stats.entries()]
    .sort(([ka, a], [kb, b]) => b.ufs.size - a.ufs.size || b.peso - a.peso || ka.localeCompare(kb))
    .slice(0, limit)
    .map(([chave, s]) => ({ chave, termo: s.termo, ufsComPresenca: s.ufs.size }));
}

export async function relatedFor(client, geo, time) {
  const explore = await client.explore([{ geo, time }], FINANCE_CATEGORY.id);
  const widget = findWidget(explore, "RELATED_QUERIES");
  assertGeo(widget, geo);
  return parseRelatedQueries(await client.widget("relatedsearches", widget));
}

export async function geoFor(client, keyword, time) {
  const explore = await client.explore([{ keyword, geo: "BR", time }], 0);
  const widget = findWidget(explore, "GEO_MAP");
  assertGeo(widget, "BR");
  if (widget.request.resolution !== "REGION") throw new Error("Mapa do Google não está em resolução por UF");
  return parseComparedGeo(await client.widget("comparedgeo", widget));
}

const errorText = (e) => String(e instanceof Error ? e.message : e).slice(0, 180);

export async function collectExplore({
  client,
  time = process.env.EXPLORE_TIME || DEFAULT_TIME,
  compareLimit = Number(process.env.EXPLORE_COMPARE_TERMS || 15),
  outDir = DATA_DIR,
  now = () => new Date(),
  log = console.log,
} = {}) {
  client ??= createTrendsClient({ log });

  const nacional = await relatedFor(client, "BR", time);
  log(`BR: ${nacional.top.length} top, ${nacional.emAlta.length} em alta`);

  const estados = [];
  for (const uf of UFS) {
    const consultadoEm = now().toISOString();
    try {
      const r = await relatedFor(client, `BR-${uf}`, time);
      estados.push({
        uf,
        status: r.top.length || r.emAlta.length ? "com_dados" : "sem_dados_no_recorte",
        consultadoEm,
        ...r,
      });
      log(`${uf}: ${r.top.length} top, ${r.emAlta.length} em alta`);
    } catch (error) {
      estados.push({ uf, status: "falha_consulta", consultadoEm, motivo: errorText(error), top: [], emAlta: [] });
      log(`${uf}: falha — ${errorText(error)}`);
    }
  }

  const responded = estados.filter((e) => e.status !== "falha_consulta");
  if (responded.length < MIN_UF_SUCCESS) {
    throw new Error(`Somente ${responded.length}/27 UFs responderam; feed anterior preservado.`);
  }

  // Se o Google ignorar o geo, várias UFs recebem a mesma lista: bloquear.
  const signatures = new Map();
  for (const e of responded.filter((x) => x.top.length >= 5)) {
    const sig = e.top.map((t) => t.chave).join("|");
    signatures.set(sig, (signatures.get(sig) ?? 0) + 1);
  }
  const largestIdentical = Math.max(0, ...signatures.values());
  if (largestIdentical >= Math.max(3, Math.ceil(responded.length * 0.5))) {
    throw new Error("Listas idênticas entre muitas UFs: sem comprovação geográfica, publicação bloqueada.");
  }

  const comparacaoEstados = [];
  for (const { chave, termo, ufsComPresenca } of selectComparisonTerms(responded, compareLimit)) {
    const consultadoEm = now().toISOString();
    try {
      comparacaoEstados.push({ termo, chave, ufsComPresenca, status: "ok", consultadoEm, porUF: await geoFor(client, termo, time) });
      log(`comparação ${termo}: ok`);
    } catch (error) {
      comparacaoEstados.push({ termo, chave, ufsComPresenca, status: "falha_consulta", consultadoEm, motivo: errorText(error), porUF: [] });
      log(`comparação ${termo}: falha — ${errorText(error)}`);
    }
  }

  const geradoEm = now().toISOString();
  const status = responded.length === 27 ? "ok" : "parcial";
  const versaoDados = createHash("sha256")
    .update(JSON.stringify({ time, nacional, estados: estados.map(({ consultadoEm, ...e }) => e), comparacaoEstados: comparacaoEstados.map(({ consultadoEm, ...c }) => c) }))
    .digest("hex")
    .slice(0, 16);
  const { requests, throttled } = client.stats?.() ?? {};

  const feed = {
    schemaVersion: 1,
    status,
    versaoDados,
    geradoEm,
    origemExtracao: EXTRACTION,
    fonteOficial: "Google Trends Explore — endpoints públicos não oficiais",
    categoria: FINANCE_CATEGORY,
    periodo: time,
    ufConsultadas: 27,
    ufRespondidas: responded.length,
    ufComDados: estados.filter((e) => e.status === "com_dados").length,
    diagnostico: { requisicoes: requests ?? null, respostas429ou5xx: throttled ?? null, maiorGrupoListaIdentica: largestIdentical },
    nacional,
    estados,
    comparacaoEstados,
    metodologia: {
      descoberta: "Para cada UF, o Google Trends Explore é consultado na categoria Finanças (id 7) sem palavra-chave; os termos vêm da própria fonte.",
      top: "Top: índice relativo 0–100 dentro da UF e do período; 100 = termo mais buscado da lista. Não é volume absoluto.",
      emAlta: "Em alta: crescimento percentual informado pelo Google frente ao período anterior; acima de 5.000% o Google indica 'Aumento repentino'.",
      comparacao: "Comparação entre estados: interesse por sub-região do termo (todas as categorias), 0–100 onde 100 = UF com maior proporção de buscas do termo.",
      nucleoInvestimentos: "Marca termos reconhecidos pelas regras de domínio de mercado financeiro/investimentos; os demais pertencem à categoria Finanças do Google (ex.: INSS, Serasa).",
      ausencias: "UF sem dado ou sem lista não equivale a zero; o Google omite regiões com baixo volume.",
      fonte: "Endpoints não oficiais: sujeitos a limite de taxa e mudanças de formato; qualquer mudança faz a coleta falhar sem publicar dados.",
    },
  };
  const statusFile = {
    status,
    versaoDados,
    ultimaVerificacao: geradoEm,
    origemExtracao: EXTRACTION,
    periodo: time,
    ufRespondidas: responded.length,
    ufComDados: feed.ufComDados,
    termosComparados: comparacaoEstados.filter((c) => c.status === "ok").length,
  };

  mkdirSync(resolve(outDir, "history/explore"), { recursive: true });
  const json = (v) => JSON.stringify(v, null, 2) + "\n";
  writeFileSync(resolve(outDir, "explore-trends.json"), json(feed));
  writeFileSync(resolve(outDir, "explore-status.json"), json(statusFile));
  // Histórico: um snapshot compacto por dia (UTC); a última execução do dia prevalece.
  writeFileSync(resolve(outDir, `history/explore/${geradoEm.slice(0, 10)}.json`), JSON.stringify(feed) + "\n");
  log(JSON.stringify(statusFile));
  return feed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await collectExplore();
}
