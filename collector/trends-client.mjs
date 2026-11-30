// Cliente HTTP para os endpoints públicos (não oficiais) do Google Trends Explore.
// Não é API oficial: o formato pode mudar e o Google aplica limite de taxa (HTTP 429).
// Estratégia: cookie de sessão (NID), ritmo lento com variação aleatória e
// backoff exponencial. Nunca executa JavaScript de página.

const ORIGIN = "https://trends.google.com";
export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

/** Remove o prefixo anti-XSSI ")]}'" e interpreta o JSON. Falha fechada. */
export function stripXssi(text) {
  if (typeof text !== "string" || !text.startsWith(")]}'")) {
    throw new Error("Resposta do Google Trends fora do formato esperado (sem prefixo XSSI)");
  }
  const start = text.indexOf("{");
  if (start < 0) throw new Error("Resposta do Google Trends sem objeto JSON");
  return JSON.parse(text.slice(start));
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function createTrendsClient({
  fetchImpl = fetch,
  sleep = defaultSleep,
  minDelayMs = 4000,
  jitterMs = 4000,
  maxAttempts = 5,
  baseBackoffMs = 20000,
  hl = "pt-BR",
  tz = 180,
  log = () => {},
} = {}) {
  const cookies = new Map();
  let lastRequestAt = 0;
  let requests = 0;
  let throttled = 0;

  const headers = () => {
    const h = {
      "user-agent": BROWSER_UA,
      "accept-language": "pt-BR,pt;q=0.9,en;q=0.5",
      accept: "application/json, text/plain, */*",
    };
    if (cookies.size) h.cookie = [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    return h;
  };

  const storeCookies = (res) => {
    const list = typeof res.headers?.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of list) {
      const pair = raw.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > 0) cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };

  const pace = async () => {
    const wait = lastRequestAt + minDelayMs + Math.random() * jitterMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt = Date.now();
  };

  // A página costuma responder 429 mesmo assim, mas entrega o cookie NID,
  // sem o qual os endpoints /api recusam a requisição.
  const warmup = async () => {
    await pace();
    try {
      const res = await fetchImpl(`${ORIGIN}/trends/explore?geo=BR&hl=${hl}`, {
        headers: headers(),
        signal: AbortSignal.timeout(20000),
      });
      storeCookies(res);
      await res.text().catch(() => "");
    } catch (error) {
      log(`Aquecimento de sessão falhou: ${error instanceof Error ? error.message : error}`);
    }
  };

  async function getJSON(path, params) {
    const url = new URL(path, ORIGIN);
    url.searchParams.set("hl", hl);
    url.searchParams.set("tz", String(tz));
    for (const [key, value] of Object.entries(params)) {
      url.searchParams.set(key, typeof value === "string" ? value : JSON.stringify(value));
    }
    if (!cookies.size) await warmup();

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      await pace();
      requests++;
      let res;
      try {
        res = await fetchImpl(url, { headers: headers(), signal: AbortSignal.timeout(30000) });
      } catch (error) {
        if (attempt === maxAttempts) throw error;
        await sleep(baseBackoffMs * attempt);
        continue;
      }
      storeCookies(res);
      if (res.status === 429 || res.status >= 500) {
        throttled++;
        await res.text().catch(() => "");
        if (attempt === maxAttempts) {
          throw new Error(`HTTP ${res.status} em ${url.pathname} após ${maxAttempts} tentativas`);
        }
        const retryAfter = Number(res.headers?.get?.("retry-after"));
        const backoff = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : baseBackoffMs * 2 ** (attempt - 1) + Math.random() * baseBackoffMs;
        log(`HTTP ${res.status} em ${url.pathname}; nova tentativa em ${Math.round(backoff / 1000)}s`);
        await sleep(backoff);
        if (res.status === 429) {
          cookies.clear();
          await warmup();
        }
        continue;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} em ${url.pathname}`);
      return stripXssi(await res.text());
    }
    throw new Error(`Sem resposta válida em ${url.pathname}`);
  }

  return {
    /** comparisonItem: [{ geo, time, keyword? }] */
    explore: (comparisonItem, category) =>
      getJSON("/trends/api/explore", { req: { comparisonItem, category, property: "" } }),
    /** kind: "relatedsearches" | "comparedgeo" */
    widget: (kind, widget) =>
      getJSON(`/trends/api/widgetdata/${kind}`, { req: widget.request, token: widget.token }),
    stats: () => ({ requests, throttled }),
  };
}
