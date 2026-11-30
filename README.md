# InvestSmart Trends Feed

Feed público de dados reais utilizado pelo **InvestSmart Intelligence**.

## Fonte

Google Trends Public Dataset no BigQuery:

- `bigquery-public-data.google_trends.international_top_terms`
- `bigquery-public-data.google_trends.international_top_rising_terms`

O dataset internacional disponibiliza Top 25 e Top Rising por país e sub-região. O coletor descobre os termos de busca reais do Brasil (`country_code = BR`) nas atualizações das últimas cinco semanas, sem cadastrar palavras-chave de saída. Em seguida, aplica critérios de relevância do mercado financeiro (`collector/finance-relevance.mjs`); não fabrica termos, valores ou índices. Essa classificação temática é uma regra operacional, não uma categoria certificada pelo Google. O mesmo destaque nacional pode ter séries regionais em várias UFs, o que **não significa uma tendência exclusiva daquele estado**.

## Arquivos públicos

- `docs/data/trends.json`
- `docs/data/status.json`

Publicados também pelo GitHub Pages.

## Integridade

A coleta:

- do BigQuery (`collect.mjs`) não usa scraping; os coletores estaduais (`state-trends.mjs` e `explore-trends.mjs`) usam páginas e endpoints públicos não oficiais;
- não gera registros fictícios;
- preserva ausência de dado como ausência, não como índice zero;
- trata o índice como escala relativa 0–100;
- calcula variação como diferença em pontos entre as semanas mais recentes disponíveis;
- apresenta apenas os termos reais cuja relevância financeira foi validada por critérios de domínio;
- não predefine quais palavras de busca aparecerão no dashboard;
- distingue termos nacionais de séries regionais, sem interpretar múltiplas UFs como assuntos independentes;
- se a fonte não retorna dados, não publica um resultado fictício nem declara falsa atualização;
- mantém alerta quando a data de origem é mais antiga que três dias.

## Automação

### Atualizar InvestSmart Trends

Executa diariamente às 15:15 UTC e também manualmente.

Autenticação recomendada: GitHub OIDC + Google Workload Identity Federation, sem chave JSON persistente.

Variáveis exigidas no repositório:

- `GCP_PROJECT_ID`
- `GCP_WORKLOAD_IDENTITY_PROVIDER`
- `GCP_SERVICE_ACCOUNT`

### Monitorar freshness do feed

Executa diariamente às 17:00 UTC.

O limite operacional é 3 dias. Quando ultrapassado, o workflow abre/atualiza uma issue com a label `feed-stale`. Quando a fonte volta ao normal, a issue é fechada automaticamente.

### Atualizar termos financeiros por estado (Explore)

Workflow `explore-trends.yml`, **em lotes**: roda de hora em hora (minuto 23) e cada execução coleta só um lote, em outro runner/IP, para não esbarrar no limite de taxa do Google. São 2 ciclos por dia (05h–13h e 17h–01h UTC), com 9 passos cada: 6 lotes de até 5 UFs (o primeiro inclui o Brasil) e 3 lotes da comparação entre estados. Cada UF é gravada em `docs/data/lotes/explore/uf/<UF>.json`. Depois de cada lote, `explore-batches.mjs merge` junta os pedaços com menos de 48h e só publica o feed quando há ao menos 20 UFs válidas. Uma issue com a label `feed-explore` é aberta se o feed publicado passar de 30h sem atualização. Para rodar manualmente: Actions → "Run workflow", informando o passo de 0 a 8. Não exige credenciais.

Fonte: endpoints públicos **não oficiais** do Google Trends Explore (scraping leve), na **categoria Finanças (id 7)**, **sem palavra-chave de entrada**:

1. **Descoberta por UF** (`geo=BR-XX`, últimos 7 dias): até 25 termos *Top* (índice 0–100 dentro da UF) e 25 *Em alta* (crescimento % ou "Aumento repentino") para cada uma das 27 UFs, além do Brasil.
2. **Comparação entre estados**: os 15 termos presentes em mais UFs recebem o interesse por sub-região (0–100, onde 100 = UF com maior proporção de buscas do termo). É o índice que permite dizer qual estado busca mais um termo.

Arquivos: `docs/data/explore-trends.json`, `docs/data/explore-status.json` e o histórico diário em `docs/data/history/explore/AAAA-MM-DD.json`.

Proteções:
- cookie de sessão, ritmo de 4 a 8 s entre requisições e backoff exponencial para HTTP 429/5xx;
- falha fechada: menos de 20 UFs respondendo, listas idênticas entre UFs (geo ignorado) ou formato alterado bloqueiam a publicação, e o feed anterior é preservado;
- UF sem dado permanece `null`, nunca zero;
- `nucleoInvestimentos` marca os termos que as regras de domínio reconhecem como mercado financeiro/investimentos.

Variáveis opcionais: `EXPLORE_TIME` (padrão `now 7-d`) e `EXPLORE_COMPARE_TERMS` (padrão `15`).

Riscos: por ser fonte não oficial, o Google pode limitar os IPs do GitHub Actions ou mudar o formato. Nesse caso, a alternativa é um runner self-hosted.

## Validação local

```bash
node --check collector/collect.mjs
node collector/validate.mjs
node collector/check-freshness.mjs --max-days=3
node collector/test-explore-trends.mjs
node collector/explore-trends.mjs   # coleta real, ~10–15 min
node collector/validate-explore.mjs
```

A execução real de `collector/collect.mjs` requer o comando `bq` autenticado e `GCP_PROJECT_ID` definido.
