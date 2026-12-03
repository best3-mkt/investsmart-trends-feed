import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REFRESH_HOURS, STATE_BATCHES, TOTAL_STEPS, mergeLots, planNext, readAttempts, runPlanned, runStep, stepForHour } from "./explore-batches.mjs";
import { UFS } from "./explore-trends.mjs";

// Agenda: 6 lotes de UFs + 3 de comparação, dois ciclos por dia.
assert.equal(STATE_BATCHES.flat().length, 27);
assert.deepEqual([...new Set(STATE_BATCHES.flat())].sort(), [...UFS].sort());
assert.equal(TOTAL_STEPS, 9);
assert.equal(stepForHour(5), 0);
assert.equal(stepForHour(13), 8);
assert.equal(stepForHour(14), null);
assert.equal(stepForHour(17), 0);
assert.equal(stepForHour(1), 8);
assert.equal(stepForHour(3), null);

const related = (geo) => ({
  default: { rankedList: [
    { rankedKeyword: [["dolar", 100], ["banco", 40], [`banco ${geo}`, 20], ["itau", 12], ["serasa", 10]].map(([query, value]) => ({ query, value })) },
    { rankedKeyword: [{ query: `empréstimo ${geo}`, value: 300, formattedValue: "+300%" }] },
  ] },
});
function fakeClient({ fail = [] } = {}) {
  return {
    async explore(items) {
      const { geo, keyword } = items[0];
      if (keyword) return { widgets: [{ id: "GEO_MAP", token: "t", request: { geo: { country: "BR" }, resolution: "REGION" } }] };
      if (fail.includes(geo)) throw new Error("HTTP 429 após 4 tentativas");
      return { widgets: [{ id: "RELATED_QUERIES", token: "t", request: { restriction: { geo: geo.includes("-") ? { region: geo } : { country: geo } } } }] };
    },
    async widget(kind, widget) {
      if (kind === "comparedgeo") return { default: { geoMapData: [{ geoCode: "BR-SC", value: [100], hasData: [true] }] } };
      return related(widget.request.restriction.geo.region ?? "BR");
    },
  };
}

const dir = mkdtempSync(join(tmpdir(), "lotes-"));
let clock = new Date("2026-11-30T05:23:00Z");
const now = () => clock;
const quiet = () => {};

// Passo 0 inclui o Brasil; uma UF falha e não grava pedaço.
const failGeo = `BR-${STATE_BATCHES[0][1]}`;
const r0 = await runStep(0, { client: fakeClient({ fail: [failGeo] }), dataDir: dir, now, log: quiet });
assert.deepEqual(r0, { step: 0, tipo: "ufs", consultadas: 6, sucesso: 5 });
assert.ok(existsSync(join(dir, "lotes/explore/uf/BR.json")));
assert.ok(!existsSync(join(dir, `lotes/explore/uf/${STATE_BATCHES[0][1]}.json`)));

// Com menos de 20 UFs a junção é adiada e nada é publicado.
assert.equal(mergeLots({ dataDir: dir, now, log: quiet }), null);
assert.ok(!existsSync(join(dir, "explore-trends.json")));

for (let s = 1; s < STATE_BATCHES.length; s++) {
  clock = new Date(clock.getTime() + 3600000);
  await runStep(s, { client: fakeClient(), dataDir: dir, now, log: quiet });
}
for (let s = STATE_BATCHES.length; s < TOTAL_STEPS; s++) {
  clock = new Date(clock.getTime() + 3600000);
  const r = await runStep(s, { client: fakeClient(), dataDir: dir, now, log: quiet });
  assert.equal(r.tipo, "comparacao");
}
assert.ok(readdirSync(join(dir, "lotes/explore/compare")).length >= 1);

const feed = mergeLots({ dataDir: dir, now, log: quiet });
assert.equal(feed.ufRespondidas, 26);
assert.equal(feed.status, "parcial");
assert.equal(feed.estados.find((e) => e.uf === STATE_BATCHES[0][1]).status, "falha_consulta");
assert.equal(feed.nacional.top[0].termo, "dolar");
assert.equal(feed.comparacaoEstados[0].termo, "dolar");
assert.equal(feed.comparacaoEstados[0].porUF.length, 27);
assert.equal(feed.coleta.modo, "lotes");
const status = JSON.parse(readFileSync(join(dir, "explore-status.json"), "utf8"));
assert.equal(status.versaoDados, feed.versaoDados);

// Junção repetida sem pedaço novo não regrava o feed (sem commits vazios).
const firstWrite = readFileSync(join(dir, "explore-status.json"), "utf8");
clock = new Date(clock.getTime() + 60000);
mergeLots({ dataDir: dir, now, log: quiet });
assert.equal(readFileSync(join(dir, "explore-status.json"), "utf8"), firstWrite);

// Pedaços com mais de 48h deixam de valer.
clock = new Date(clock.getTime() + 49 * 3600000);
assert.equal(mergeLots({ dataDir: dir, now, log: quiet }), null);

// ---------- Agendador por defasagem (independe do horário do cron) ----------
const pdir = mkdtempSync(join(tmpdir(), "plano-"));
clock = new Date("2026-12-03T20:00:00Z");

// Sem nenhum pedaço: começa pelo Brasil e pelas UFs, 5 por execução.
const p0 = planNext(pdir, clock);
assert.equal(p0.tipo, "ufs");
assert.equal(p0.geos.length, 5);
assert.equal(p0.geos[0], "BR");
assert.equal(p0.pendentes, 28);

// Execuções encadeadas cobrem as 27 UFs + Brasil e depois as comparações, sem repetir UF.
const seen = new Set();
let runs = 0;
let r;
do {
  clock = new Date(clock.getTime() + 5 * 60000);
  const before = planNext(pdir, clock);
  if (before?.tipo === "ufs") before.geos.forEach((g) => { assert.ok(!seen.has(g), `UF repetida: ${g}`); seen.add(g); });
  r = await runPlanned({ client: fakeClient(), dataDir: pdir, now, log: quiet });
  runs++;
} while (r.pendente && runs < 20);
assert.equal(seen.size, 28, "todas as UFs e o Brasil foram coletados");
assert.equal(r.pendente, false, "ciclo completo encerra o encadeamento");
assert.equal(runs, 6 + 3, "6 lotes de UFs + 3 de comparação");
assert.equal(planNext(pdir, clock), null);
const merged = mergeLots({ dataDir: pdir, now, log: quiet });
assert.equal(merged.ufRespondidas, 27);
assert.ok(merged.comparacaoEstados.length >= 1);

// Depois de REFRESH_HOURS, tudo volta para a fila.
clock = new Date(clock.getTime() + (REFRESH_HOURS + 1) * 3600000);
assert.equal(planNext(pdir, clock).tipo, "ufs");

// Item bloqueado pelo Google não trava a fila: a próxima execução prioriza outros.
const fdir = mkdtempSync(join(tmpdir(), "falha-"));
clock = new Date("2026-12-04T10:00:00Z");
const first = planNext(fdir, clock).geos;
const rf = await runPlanned({ client: fakeClient({ fail: first.filter((g) => g !== "BR").map((g) => `BR-${g}`) }), dataDir: fdir, now, log: quiet });
assert.equal(rf.sucesso, 1, "só o Brasil respondeu");
assert.equal(rf.pendente, true);
assert.ok(readAttempts(fdir)[`uf:${first[1]}`], "tentativa registrada");
clock = new Date(clock.getTime() + 60000);
const next = planNext(fdir, clock).geos;
assert.ok(first.slice(1).every((g) => !next.includes(g)), "UFs que falharam vão para o fim da fila");

console.log("Coleta em lotes: agenda, pedaços por UF, falha isolada, junção mínima, comparação e validade de 48h aprovadas.");
