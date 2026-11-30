import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  UFS, assertGeo, collectExplore, parseComparedGeo, parseRelatedQueries, selectComparisonTerms,
} from "./explore-trends.mjs";
import { createTrendsClient, stripXssi } from "./trends-client.mjs";

// ---------- Parser de consultas relacionadas ----------
const related = (top, rising) => ({
  default: {
    rankedList: [
      { rankedKeyword: top.map(([query, value]) => ({ query, value, formattedValue: String(value) })) },
      { rankedKeyword: rising.map(([query, value, formattedValue]) => ({ query, value, formattedValue })) },
    ],
  },
});
const parsed = parseRelatedQueries(related(
  [["dolar", 100], ["dólar", 11], ["inss", 11], ["classificação do brasileirão", 9], ["ibovespa", 5]],
  [["restituição do imposto de renda 2026", 650, "Mais 650%"], ["trabuco bradesco", 9850, "Aumento repentino"]],
));
assert.deepEqual(parsed.top.map((t) => t.termo), ["dolar", "inss", "ibovespa"], "acentos unificados e esporte excluído");
assert.deepEqual(parsed.top[0].variantes, ["dolar", "dólar"]);
assert.deepEqual(parsed.top.map((t) => t.posicao), [1, 2, 3]);
assert.equal(parsed.top[0].nucleoInvestimentos, true);
assert.equal(parsed.top[1].nucleoInvestimentos, false, "INSS é Finanças no Google, mas não núcleo de investimentos");
assert.equal(parsed.emAlta[0].crescimentoPct, 650);
assert.equal(parsed.emAlta[1].aumentoRepentino, true);
assert.equal(parsed.emAlta[1].crescimentoPct, null);
assert.throws(() => parseRelatedQueries({ default: {} }), /rankedList/);

// ---------- Mapa por UF ----------
const geo = parseComparedGeo({ default: { geoMapData: [
  { geoCode: "BR-SC", value: [100], hasData: [true] },
  { geoCode: "BR-RR", value: [0], hasData: [false] },
  { geoCode: "US-CA", value: [80], hasData: [true] },
] } });
assert.equal(geo.length, 27);
assert.equal(geo.find((g) => g.uf === "SC").indice, 100);
assert.equal(geo.find((g) => g.uf === "RR").indice, null, "sem dado não vira zero");
assert.equal(geo.find((g) => g.uf === "SP").indice, null, "UF omitida não vira zero");

// ---------- Geo aplicado pelo Google ----------
assertGeo({ request: { restriction: { geo: { region: "BR-SP" } } } }, "BR-SP");
assertGeo({ request: { restriction: { geo: { country: "BR", region: "SP" } } } }, "BR-SP");
assert.throws(() => assertGeo({ request: { restriction: { geo: { country: "BR" } } } }, "BR-SP"), /geo BR/);

// ---------- Seleção para comparação ----------
const sel = selectComparisonTerms([
  { uf: "SP", top: [{ chave: "dolar", termo: "dolar", indice: 100 }, { chave: "inss", termo: "inss", indice: 10 }], emAlta: [] },
  { uf: "RJ", top: [{ chave: "dolar", termo: "dolar", indice: 100 }], emAlta: [] },
], 1);
assert.deepEqual(sel, [{ chave: "dolar", termo: "dolar", ufsComPresenca: 2 }]);

// ---------- Coleta completa com cliente simulado ----------
function fakeClient({ failUFs = [], sameForAll = false } = {}) {
  let n = 0;
  return {
    async explore(items, category) {
      const { geo, keyword } = items[0];
      if (keyword) {
        assert.equal(category, 0);
        return { widgets: [{ id: "GEO_MAP", token: "t", request: { geo: { country: "BR" }, resolution: "REGION", kw: keyword } }] };
      }
      assert.equal(category, 7);
      if (failUFs.includes(geo.slice(3))) throw new Error("HTTP 429 após 5 tentativas");
      return { widgets: [{ id: "RELATED_QUERIES", token: "t", request: { restriction: { geo: geo.includes("-") ? { region: geo } : { country: geo } } } }] };
    },
    async widget(kind, widget) {
      n++;
      if (kind === "comparedgeo") return { default: { geoMapData: [{ geoCode: "BR-SP", value: [100], hasData: [true] }] } };
      const geo = widget.request.restriction.geo.region ?? "BR";
      const local = sameForAll ? "x" : geo;
      return related(
        [["dolar", 100], ["banco", 40], [`banco ${local}`, 20], ["itau", 12], ["serasa", 10]],
        [[`empréstimo ${local}`, 300, "Mais 300%"]],
      );
    },
    stats: () => ({ requests: n, throttled: 0 }),
  };
}
const outDir = mkdtempSync(join(tmpdir(), "explore-"));
const fixedNow = () => new Date("2026-11-27T12:00:00Z");
const feed = await collectExplore({ client: fakeClient({ failUFs: ["AC", "RR"] }), outDir, now: fixedNow, compareLimit: 3, log: () => {} });
assert.equal(feed.status, "parcial");
assert.equal(feed.ufRespondidas, 25);
assert.equal(feed.estados.length, 27);
assert.equal(feed.estados.find((e) => e.uf === "AC").status, "falha_consulta");
assert.equal(feed.comparacaoEstados.length, 3);
assert.equal(feed.comparacaoEstados[0].termo, "dolar");
assert.equal(feed.comparacaoEstados[0].porUF.length, 27);
const status = JSON.parse(readFileSync(join(outDir, "explore-status.json"), "utf8"));
assert.equal(status.versaoDados, feed.versaoDados);
assert.ok(existsSync(join(outDir, "history/explore/2026-11-27.json")));

// Poucas UFs respondendo: falha fechada.
await assert.rejects(
  collectExplore({ client: fakeClient({ failUFs: UFS.slice(0, 8) }), outDir, now: fixedNow, log: () => {} }),
  /UFs responderam/,
);
// Mesma lista para todas as UFs: geo não comprovado.
await assert.rejects(
  collectExplore({ client: fakeClient({ sameForAll: true }), outDir, now: fixedNow, log: () => {} }),
  /idênticas/,
);

// ---------- Cliente HTTP: XSSI, cookie e backoff em 429 ----------
assert.deepEqual(stripXssi(")]}',\n{\"a\":1}"), { a: 1 });
assert.throws(() => stripXssi("<html>"), /XSSI/);

const calls = [];
const responses = [
  { status: 429, body: "", cookie: "NID=abc; Path=/" }, // aquecimento
  { status: 429, body: "" },                             // 1ª tentativa
  { status: 429, body: "", cookie: "NID=def; Path=/" }, // novo aquecimento
  { status: 200, body: ")]}'\n{\"widgets\":[]}" },     // 2ª tentativa
];
const fakeFetch = async (url, init) => {
  calls.push({ url: String(url), cookie: init.headers.cookie ?? null });
  const r = responses.shift();
  return {
    status: r.status,
    ok: r.status < 400,
    headers: { getSetCookie: () => (r.cookie ? [r.cookie] : []), get: () => null },
    text: async () => r.body,
  };
};
const sleeps = [];
const client = createTrendsClient({ fetchImpl: fakeFetch, sleep: async (ms) => { sleeps.push(ms); }, minDelayMs: 0, jitterMs: 0, baseBackoffMs: 1000 });
assert.deepEqual(await client.explore([{ geo: "BR-SP", time: "now 7-d" }], 7), { widgets: [] });
assert.equal(calls.length, 4);
assert.equal(calls[1].cookie, "NID=abc");
assert.equal(calls[3].cookie, "NID=def");
assert.ok(new URL(calls[1].url).searchParams.get("req").includes('"category":7'));
assert.ok(sleeps.some((ms) => ms >= 1000), "aplicou backoff");
assert.deepEqual(client.stats(), { requests: 2, throttled: 1 });

console.log("Explore por UF: parser, geo, ausências, falha fechada, histórico e backoff 429 aprovados.");
