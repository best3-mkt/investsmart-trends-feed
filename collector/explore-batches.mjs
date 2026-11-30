// Coleta Explore em lotes pequenos: cada execução do workflow consulta poucas UFs
// (outro runner, outro IP), grava um arquivo por UF em docs/data/lotes/explore e a
// etapa "merge" junta os pedaços frescos no mesmo explore-trends.json lido pelo site.
//
// Uso:
//   node collector/explore-batches.mjs run [passo]   # passo 0–8; sem passo = pelo horário UTC
//   node collector/explore-batches.mjs merge
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  EXTRACTION, FINANCE_CATEGORY, DEFAULT_TIME, MIN_UF_SUCCESS, UFS,
  geoFor, relatedFor, selectComparisonTerms,
} from "./explore-trends.mjs";
import { createTrendsClient } from "./trends-client.mjs";

const chunk = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

/** Passos 0–5: UFs (o passo 0 inclui o Brasil). Passos 6–8: comparação entre estados. */
export const STATE_BATCHES = chunk(UFS, 5);
export const COMPARE_TERMS = 15;
export const COMPARE_BATCH_SIZE = 5;
export const TOTAL_STEPS = STATE_BATCHES.length + Math.ceil(COMPARE_TERMS / COMPARE_BATCH_SIZE);
/** Ciclos começam às 05h e 17h UTC; um passo por hora. */
export const CYCLE_START_HOURS = [5, 17];
/** Pedaço com mais de 48h deixa de ser publicado. */
export const MAX_AGE_HOURS = 48;

const DATA_DIR = resolve(import.meta.dirname, "../docs/data");
const lotDir = (dataDir) => resolve(dataDir, "lotes/explore");
const slug = (key) => key.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").toLowerCase().slice(0, 80) || "termo";
const json = (v) => JSON.stringify(v, null, 2) + "\n";
const readJSON = (path) => JSON.parse(readFileSync(path, "utf8"));
const errorText = (e) => String(e instanceof Error ? e.message : e).slice(0, 180);

export function stepForHour(hour) {
  for (const start of CYCLE_START_HOURS) {
    const step = (hour - start + 24) % 24;
    if (step < TOTAL_STEPS) return step;
  }
  return null;
}

const isFresh = (iso, now, maxHours = MAX_AGE_HOURS) => {
  const t = Date.parse(iso ?? "");
  return Number.isFinite(t) && now.getTime() - t <= maxHours * 3600000;
};

/** Lê os pedaços de UF ainda válidos. */
export function loadStateLots(dataDir, now) {
  const dir = resolve(lotDir(dataDir), "uf");
  const out = new Map();
  if (!existsSync(dir)) return out;
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    try {
      const lot = readJSON(resolve(dir, file));
      if ((lot.uf === "BR" || UFS.includes(lot.uf)) && isFresh(lot.consultadoEm, now)) out.set(lot.uf, lot);
    } catch { /* pedaço corrompido é ignorado */ }
  }
  return out;
}

export async function runStep(step, { client, dataDir = DATA_DIR, time = process.env.EXPLORE_TIME || DEFAULT_TIME, now = () => new Date(), log = console.log } = {}) {
  client ??= createTrendsClient({ log, minDelayMs: 6000, jitterMs: 6000, maxAttempts: 4 });
  const dir = lotDir(dataDir);
  mkdirSync(resolve(dir, "uf"), { recursive: true });
  mkdirSync(resolve(dir, "compare"), { recursive: true });

  if (step < STATE_BATCHES.length) {
    const geos = [...(step === 0 ? ["BR"] : []), ...STATE_BATCHES[step]];
    let ok = 0;
    for (const uf of geos) {
      try {
        const r = await relatedFor(client, uf === "BR" ? "BR" : `BR-${uf}`, time);
        writeFileSync(resolve(dir, "uf", `${uf}.json`), json({
          uf, periodo: time, consultadoEm: now().toISOString(),
          status: r.top.length || r.emAlta.length ? "com_dados" : "sem_dados_no_recorte", ...r,
        }));
        ok++;
        log(`${uf}: ${r.top.length} top, ${r.emAlta.length} em alta`);
      } catch (error) {
        // O pedaço anterior (se ainda válido) é mantido.
        log(`${uf}: falha — ${errorText(error)}`);
      }
    }
    return { step, tipo: "ufs", consultadas: geos.length, sucesso: ok };
  }

  const states = [...loadStateLots(dataDir, now()).values()].filter((l) => l.uf !== "BR");
  const terms = selectComparisonTerms(states, COMPARE_TERMS);
  const k = step - STATE_BATCHES.length;
  const slice = terms.slice(k * COMPARE_BATCH_SIZE, (k + 1) * COMPARE_BATCH_SIZE);
  let ok = 0;
  for (const { chave, termo, ufsComPresenca } of slice) {
    try {
      const porUF = await geoFor(client, termo, time);
      writeFileSync(resolve(dir, "compare", `${slug(chave)}.json`), json({ termo, chave, ufsComPresenca, periodo: time, consultadoEm: now().toISOString(), status: "ok", porUF }));
      ok++;
      log(`comparação ${termo}: ok`);
    } catch (error) {
      log(`comparação ${termo}: falha — ${errorText(error)}`);
    }
  }
  return { step, tipo: "comparacao", consultadas: slice.length, sucesso: ok };
}

/** Junta os pedaços válidos; só publica se houver ao menos MIN_UF_SUCCESS UFs frescas. */
export function mergeLots({ dataDir = DATA_DIR, now = () => new Date(), log = console.log } = {}) {
  const at = now();
  const lots = loadStateLots(dataDir, at);
  const estados = UFS.map((uf) => {
    const lot = lots.get(uf);
    if (!lot) return { uf, status: "falha_consulta", consultadoEm: null, motivo: "Sem coleta válida nas últimas 48h", top: [], emAlta: [] };
    return { uf, status: lot.status, consultadoEm: lot.consultadoEm, top: lot.top ?? [], emAlta: lot.emAlta ?? [] };
  });
  const responded = estados.filter((e) => e.status !== "falha_consulta");
  if (responded.length < MIN_UF_SUCCESS) {
    log(`Junção adiada: ${responded.length}/27 UFs com coleta válida (mínimo ${MIN_UF_SUCCESS}). Feed anterior preservado.`);
    return null;
  }

  const selection = selectComparisonTerms(responded, COMPARE_TERMS);
  const compareDir = resolve(lotDir(dataDir), "compare");
  const comparacaoEstados = [];
  for (const { chave, termo, ufsComPresenca } of selection) {
    const path = resolve(compareDir, `${slug(chave)}.json`);
    if (!existsSync(path)) continue;
    try {
      const c = readJSON(path);
      if (c.status === "ok" && isFresh(c.consultadoEm, at) && Array.isArray(c.porUF) && c.porUF.length === 27) {
        comparacaoEstados.push({ termo, chave, ufsComPresenca, status: "ok", consultadoEm: c.consultadoEm, porUF: c.porUF });
      }
    } catch { /* ignorado */ }
  }

  const br = lots.get("BR");
  const nacional = { top: br?.top ?? [], emAlta: br?.emAlta ?? [] };
  const time = br?.periodo ?? responded.map((e) => lots.get(e.uf)?.periodo).find(Boolean) ?? DEFAULT_TIME;
  const datas = responded.map((e) => e.consultadoEm).sort();
  const geradoEm = at.toISOString();
  const status = responded.length === 27 ? "ok" : "parcial";
  const versaoDados = createHash("sha256")
    .update(JSON.stringify({ time, nacional, estados, comparacaoEstados }))
    .digest("hex").slice(0, 16);

  const feed = {
    schemaVersion: 1, status, versaoDados, geradoEm,
    origemExtracao: EXTRACTION,
    fonteOficial: "Google Trends Explore — endpoints públicos não oficiais",
    categoria: FINANCE_CATEGORY, periodo: time,
    coleta: { modo: "lotes", coletaMaisAntiga: datas[0] ?? null, coletaMaisRecente: datas.at(-1) ?? null, validadeHoras: MAX_AGE_HOURS },
    ufConsultadas: 27, ufRespondidas: responded.length,
    ufComDados: estados.filter((e) => e.status === "com_dados").length,
    diagnostico: { requisicoes: null, respostas429ou5xx: null, maiorGrupoListaIdentica: null },
    nacional, estados, comparacaoEstados,
    metodologia: {
      descoberta: "Para cada UF, o Google Trends Explore é consultado na categoria Finanças (id 7) sem palavra-chave; os termos vêm da própria fonte.",
      lotes: "A coleta é feita em lotes de até 5 UFs por hora, cada um em uma execução separada; cada UF informa a data da sua consulta e pedaços com mais de 48h não são publicados.",
      top: "Top: índice relativo 0–100 dentro da UF e do período; 100 = termo mais buscado da lista. Não é volume absoluto.",
      emAlta: "Em alta: crescimento percentual informado pelo Google frente ao período anterior; acima de 5.000% o Google indica 'Aumento repentino'.",
      comparacao: "Comparação entre estados: interesse por sub-região do termo (todas as categorias), 0–100 onde 100 = UF com maior proporção de buscas do termo.",
      ausencias: "UF sem dado ou sem coleta válida não equivale a zero.",
      fonte: "Endpoints não oficiais: sujeitos a limite de taxa e mudanças de formato.",
    },
  };
  const statusFile = {
    status, versaoDados, ultimaVerificacao: geradoEm, origemExtracao: EXTRACTION, periodo: time,
    modoColeta: "lotes", coletaMaisAntiga: feed.coleta.coletaMaisAntiga,
    ufRespondidas: responded.length, ufComDados: feed.ufComDados, termosComparados: comparacaoEstados.length,
  };
  mkdirSync(resolve(dataDir, "history/explore"), { recursive: true });
  writeFileSync(resolve(dataDir, "explore-trends.json"), json(feed));
  writeFileSync(resolve(dataDir, "explore-status.json"), json(statusFile));
  writeFileSync(resolve(dataDir, `history/explore/${geradoEm.slice(0, 10)}.json`), JSON.stringify(feed) + "\n");
  log(JSON.stringify(statusFile));
  return feed;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "run") {
    const step = arg != null && arg !== "" ? Number(arg) : stepForHour(new Date().getUTCHours());
    if (step == null) {
      console.log("Fora da janela de lotes neste horário; nada a coletar.");
    } else if (!Number.isInteger(step) || step < 0 || step >= TOTAL_STEPS) {
      throw new Error(`Passo inválido: ${arg}`);
    } else {
      const result = await runStep(step);
      console.log(JSON.stringify(result));
      if (result.consultadas > 0 && result.sucesso === 0) process.exitCode = 1;
    }
  } else if (cmd === "merge") {
    mergeLots();
  } else {
    throw new Error("Uso: explore-batches.mjs run [passo] | merge");
  }
}
