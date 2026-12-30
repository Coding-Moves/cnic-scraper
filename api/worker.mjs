import { DurableObject } from "cloudflare:workers";

const CONTAINER_PORT = 8080;
const CONTAINER_IDLE_MS = 120_000;

function json(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store, max-age=0",
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
  });
}

function withCors(request, response) {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store, max-age=0");
  headers.set("x-content-type-options", "nosniff");
  headers.append("vary", "Origin");
  if (request.headers.has("origin")) {
    headers.set("access-control-allow-origin", "*");
    headers.set("access-control-allow-methods", "GET, POST, OPTIONS");
    headers.set("access-control-allow-headers", "Content-Type");
    headers.set("access-control-max-age", "86400");
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class CnicScraperContainer extends DurableObject {
  starting;
  monitoring;

  constructor(ctx, env) {
    super(ctx, env);
    if (ctx.container.running) this.observeExit();
  }

  async fetch(request) {
    this.starting ??= this.startAndWaitForPort().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.hostname = "container";
    url.port = "";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.ctx.container.getTcpPort(CONTAINER_PORT).fetch(forwarded);
  }

  async startAndWaitForPort() {
    const container = this.ctx.container;
    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "standard-1",
        enableInternet: false,
      });
    }
    this.observeExit();
    await container.setInactivityTimeout(CONTAINER_IDLE_MS);

    const port = container.getTcpPort(CONTAINER_PORT);
    let lastError;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        const response = await port.fetch("http://container/healthz", {
          signal: AbortSignal.timeout(1_000),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error(`Health check returned ${response.status}`);
        return;
      } catch (error) {
        lastError = error;
        await scheduler.wait(250);
      }
    }
    throw new Error("CNIC Scraper container did not become ready", { cause: lastError });
  }

  observeExit() {
    if (this.monitoring) return;
    this.monitoring = this.ctx.container.monitor()
      .catch(() => console.error("CNIC Scraper container exited unexpectedly"))
      .finally(() => {
        this.monitoring = undefined;
      });
    this.ctx.waitUntil(this.monitoring);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/v1/verify" && request.method === "OPTIONS") {
      return withCors(request, new Response(null, { status: 204 }));
    }

    if (url.pathname !== "/v1/verify" && url.pathname !== "/healthz" && url.pathname !== "/openapi.json") {
      return withCors(request, json({ error: { code: "NOT_FOUND", message: "Endpoint not found." } }, 404));
    }

    if (url.pathname === "/v1/verify" && request.method !== "POST") {
      return withCors(request, json({ error: { code: "METHOD_NOT_ALLOWED", message: "Use POST for document verification." } }, 405, { allow: "POST, OPTIONS" }));
    }
    if (url.pathname !== "/v1/verify" && request.method !== "GET") {
      return withCors(request, json({ error: { code: "METHOD_NOT_ALLOWED", message: "Use GET for this endpoint." } }, 405, { allow: "GET" }));
    }

    if (url.pathname === "/v1/verify") {
      const key = request.headers.get("cf-connecting-ip") || "unknown";
      const { success } = await env.API_RATE_LIMITER.limit({ key });
      if (!success) {
        return withCors(request, json(
          { error: { code: "RATE_LIMITED", message: "Too many requests. Wait a minute and try again." } },
          429,
          { "retry-after": "60" },
        ));
      }
    }

    try {
      const backend = env.BACKEND.getByName("cnic-scraper-singleton");
      return withCors(request, await backend.fetch(request));
    } catch {
      return withCors(request, json({ error: { code: "SERVICE_UNAVAILABLE", message: "The service is starting or temporarily unavailable. Please try again." } }, 503));
    }
  },
};
