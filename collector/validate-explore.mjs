// Valida o feed Explore antes da publicação. Qualquer inconsistência aborta o commit.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EXTRACTION, UFS } from "./explore-trends.mjs";

const dir = resolve(import.meta.dirname, "../docs/data");
const feed = JSON.parse(readFileSync(resolve(dir, "explore-trends.json"), "utf8"));
const status = JSON.parse(readFileSync(resolve(dir, "explore-status.json"), "utf8"));

assert.equal(feed.schemaVersion, 1);
assert.ok(["ok", "parcial"].includes(feed.status), "status inválido");
assert.equal(feed.origemExtracao, EXTRACTION);
assert.equal(feed.categoria?.id, 7);
assert.match(feed.versaoDados, /^[a-f0-9]{16}$/);
assert.equal(status.versaoDados, feed.versaoDados, "status e feed de versões diferentes");
assert.ok(Number.isFinite(Date.parse(feed.geradoEm)), "geradoEm inválido");

assert.equal(feed.estados.length, 27, "todas as 27 UFs devem constar na cobertura");
assert.deepEqual(feed.estados.map((e) => e.uf).sort(), [...UFS].sort());

const checkIndex = (v, where) =>
  assert.ok(v === null || (Number.isFinite(v) && v >= 0 && v <= 100), `índice fora de 0–100 em ${where}`);

for (const lista of [feed.nacional, ...feed.estados]) {
  for (const t of lista.top) {
    assert.ok(t.termo && t.termo.length <= 150);
    checkIndex(t.indice, t.termo);
  }
  for (const t of lista.emAlta) {
    assert.ok(t.termo && t.termo.length <= 150);
    assert.ok(t.crescimentoPct === null || Number.isFinite(t.crescimentoPct));
    assert.equal(typeof t.aumentoRepentino, "boolean");
  }
}
const responded = feed.estados.filter((e) => e.status !== "falha_consulta").length;
assert.equal(responded, feed.ufRespondidas);
assert.ok(responded >= 20, "cobertura mínima de 20 UFs");

for (const c of feed.comparacaoEstados) {
  if (c.status !== "ok") continue;
  assert.equal(c.porUF.length, 27, `comparação de ${c.termo} sem as 27 UFs`);
  c.porUF.forEach((p) => checkIndex(p.indice, `${c.termo}/${p.uf}`));
}

console.log(`Feed Explore válido: ${responded}/27 UFs, ${feed.comparacaoEstados.length} termos comparados.`);
