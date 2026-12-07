import assert from "node:assert/strict";
import { buildFeed, classify, cleanTitle, validateFeed, validateRaw } from "./competitor-ads.mjs";

// Títulos dinâmicos repetidos são reduzidos sem perder partes distintas.
assert.equal(cleanTitle("Ranking de Dividendos | Ranking de Dividendos"), "Ranking de Dividendos");
assert.equal(cleanTitle("A | B | A"), "A | B");

// Regras de tema e oferta.
const cases = [
  ["Plano de Previdência PGBL 2026", "previdencia"],
  ["Offshore, holding ou trust?", "internacional"],
  ["Masterclass Gratuita | Ariane Campolim", "educacao"],
  ["IA, research e estrutura para Renda Variável", "renda_variavel"],
  ["IPCA+11,5%", "renda_fixa"],
  ["Fundo Riza Fortix Pré-Fixado", "renda_fixa"],
  ["Transforme Imposto em Investimento", "imposto"],
  ["Planeje a sucessão do patrimônio", "sucessao_holding"],
  ["Comprar carro novo SEM juros", "consorcio_credito"],
  ["Planejamento é Ademicon", "consorcio_credito"],
  ["Sua evolução no pedal merece a melhor proteção", "seguros"],
  ["Traga seu salário para o BTG", "banco_cartao"],
  ["Simulador Vivendo de Renda", "planejamento_patrimonial"],
  ["Uma oportunidade para começar", "outros"],
];
for (const [title, tema] of cases) assert.equal(classify(title).tema, tema, title);
assert.deepEqual(classify(""), { tema: "sem_texto", oferta: "sem_texto" });
assert.deepEqual(classify("{{product.name}}"), { tema: "sem_texto", oferta: "sem_texto" });
assert.equal(classify("SVN INVESTIMENTOS", "SVN Investimentos").tema, "institucional");
assert.equal(classify("Guia gratuito do dólar").oferta, "isca_digital");
assert.equal(classify(">> Fale agora com um especialista").oferta, "contato_direto");
assert.equal(classify("Abra a conta dos seus filhos").oferta, "produto_conta");
assert.equal(classify("Offshore, holding ou trust?").oferta, "conteudo");

// Fixtures.
const config = {
  concorrentes: Array.from({ length: 6 }, (_, i) => ({
    id: `c${i}`,
    nome: `C${i}`,
    grupo: "g",
    paginas: [{ pageId: `10000000${i}`, nome: `Pagina ${i}` }],
  })),
};
const at = "2026-12-07T12:00:00Z";
const now = Date.parse(at) / 1000;
const snapshot = (date, pages) => ({
  formato: "coleta_bruta_v1",
  fonte: "meta_ad_library",
  metodo: "teste",
  dataColeta: date,
  pais: "BR",
  statusAnuncio: "ACTIVE",
  limitePorPagina: 50,
  paginas: pages,
});
const page = (i, total, ads) => ({
  pageId: `10000000${i}`,
  ativosEstimados: total,
  titulos: ["Guia gratuito do dólar"],
  anuncios: ads,
});

// Coleta inválida é rejeitada, não corrigida.
assert.throws(() => validateRaw(snapshot(at, [page(0, 1, [["123456", now + 9 * 86400, 0]])])), /início inválido/);
assert.throws(() => validateRaw(snapshot(at, [page(0, 0, [["123456", now, 0]])])), /amostra maior/);
assert.throws(() => validateRaw(snapshot(at, [page(0, 2, [["123456", now, 3]])])), /índice de título/);

// Página não coletada fica null; com menos de 6 concorrentes, o feed não é publicado.
const five = snapshot(at, [0, 1, 2, 3, 4].map((i) => page(i, 1, [[`20000000${i}`, now - 86400, 0]])));
assert.throws(() => buildFeed(config, [validateRaw(five)], at), /mínimo 6/);

const prev = snapshot("2026-11-30T12:00:00Z", [0, 1, 2, 3, 4, 5].map((i) => page(i, 1, [[`30000000${i}`, now - 20 * 86400, 0]])));
const pages = [0, 1, 2, 3, 4, 5].map((i) =>
  page(i, i === 0 ? 3 : 2, [
    [`30000000${i}`, now - 20 * 86400, 0],
    [`40000000${i}`, now - 2 * 86400, 0],
  ]),
);
const { feed, status } = buildFeed(config, [validateRaw(prev), validateRaw(snapshot(at, pages))], at);
validateFeed(feed, status);
const c0 = feed.concorrentes[0];
assert.equal(c0.ativosEstimados, 3);
assert.equal(c0.variacaoAtivos, 2);
assert.equal(c0.amostraCompleta, false);
assert.equal(c0.maisAntigoDias, null, "idade máxima só com amostra completa");
assert.equal(c0.novos7d, 1);
assert.equal(c0.novos7dParcial, false);
const c1 = feed.concorrentes[1];
assert.equal(c1.amostraCompleta, true);
assert.equal(c1.maisAntigoDias, 20);
const old = feed.anuncios.find((a) => a.id === "300000001");
assert.equal(old.primeiraColeta, "2026-11-30T12:00:00Z");
assert.deepEqual(c1.serie, [
  { data: "2026-11-30", ativosEstimados: 1 },
  { data: "2026-12-07", ativosEstimados: 2 },
]);
assert.equal(feed.versaoDados, status.versaoDados);

console.log("test-competitor-ads: ok");
