import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATE_BATCHES, TOTAL_STEPS, mergeLots, runStep, stepForHour } from "./explore-batches.mjs";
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

// Pedaços com mais de 48h deixam de valer.
clock = new Date(clock.getTime() + 49 * 3600000);
assert.equal(mergeLots({ dataDir: dir, now, log: quiet }), null);

console.log("Coleta em lotes: agenda, pedaços por UF, falha isolada, junção mínima, comparação e validade de 48h aprovadas.");
