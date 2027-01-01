import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { CnicScraperError } from "../dist/index.js";
import { createApp } from "../api/server.mjs";
import vercelApp from "../index.js";

async function withServer(app, run) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function imageForm({ front = true, back = true } = {}) {
  const body = new FormData();
  if (front) body.append("front", new Blob(["front test bytes"]), "front.png");
  if (back) body.append("back", new Blob(["back test bytes"]), "back.png");
  return body;
}

test("health and OpenAPI endpoints are available without caching", async () => {
  await withServer(createApp(), async (base) => {
    const root = await fetch(base, { redirect: "manual" });
    assert.equal(root.status, 302);
    assert.equal(root.headers.get("location"), "https://codingmoves.com/lab/cnic-scraper/");

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
    assert.equal(health.headers.get("cache-control"), "no-store, max-age=0");

    const spec = await fetch(`${base}/openapi.json`);
    assert.equal(spec.status, 200);
    assert.equal((await spec.json()).openapi, "3.1.0");
  });

  await withServer(vercelApp, async (base) => {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
  });
});

test("streams real scan progress and the result as newline-delimited JSON", async () => {
  const app = createApp({
    scan: async (_files, { onProgress }) => {
      onProgress({ step: "preparing_files", state: "started" });
      onProgress({ step: "preparing_files", state: "completed" });
      return { frontImage: Buffer.alloc(0), backImage: Buffer.alloc(0), portraitImage: Buffer.alloc(0) };
    },
    serialize: () => ({ schemaVersion: 1, cnicNumber: "00000-0000000-0" }),
  });

  await withServer(app, async (base) => {
    const response = await fetch(`${base}/v1/verify`, {
      method: "POST",
      headers: { Accept: "Application/X-NDJSON; q=0.8" },
      body: imageForm(),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type"), /application\/x-ndjson/u);
    const events = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(events, [
      { type: "progress", step: "preparing_files", state: "started" },
      { type: "progress", step: "preparing_files", state: "completed" },
      { type: "result", result: { schemaVersion: 1, cnicNumber: "00000-0000000-0" } },
    ]);
  });
});

test("prefers JSON when Accept quality values reject or deprioritize progress streams", async () => {
  const app = createApp({
    scan: async () => ({
      frontImage: Buffer.alloc(0),
      backImage: Buffer.alloc(0),
      portraitImage: Buffer.alloc(0),
    }),
    serialize: () => ({ schemaVersion: 1 }),
  });

  await withServer(app, async (base) => {
    for (const accept of [
      "application/x-ndjson;q=0, application/json;q=1",
      "application/x-ndjson;q=0.5, application/json;q=1",
    ]) {
      const response = await fetch(`${base}/v1/verify`, {
        method: "POST",
        headers: { Accept: accept },
        body: imageForm(),
      });
      assert.match(response.headers.get("content-type"), /application\/json/u);
      assert.deepEqual(await response.json(), { schemaVersion: 1 });
    }
  });
});

test("streams processing errors as a terminal error event", async () => {
  const app = createApp({
    scan: async () => { throw new CnicScraperError("BLURRY_IMAGE", "The front image is too blurry."); },
  });

  await withServer(app, async (base) => {
    const response = await fetch(`${base}/v1/verify`, {
      method: "POST",
      headers: { Accept: "application/x-ndjson" },
      body: imageForm(),
    });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse((await response.text()).trim()), {
      type: "error",
      status: 422,
      error: { code: "BLURRY_IMAGE", message: "The front image is too blurry." },
    });
  });
});

test("rejects a one-image request with a specific missing-side error", async () => {
  await withServer(createApp(), async (base) => {
    const response = await fetch(`${base}/v1/verify`, { method: "POST", body: imageForm({ back: false }) });
    assert.equal(response.status, 400);
    assert.deepEqual((await response.json()).error, {
      code: "MISSING_SIDE",
      message: "The back side is missing. Upload the side with the address details.",
    });
  });
});

test("returns typed JSON and clears uploaded and processed image buffers", async () => {
  let inputBuffers;
  const result = {
    frontImage: Buffer.from("normalized front"),
    backImage: Buffer.from("normalized back"),
    portraitImage: Buffer.from("portrait"),
  };
  const app = createApp({
    scan: async (files) => {
      inputBuffers = files.map(({ buffer }) => buffer);
      return result;
    },
    serialize: () => ({
      schemaVersion: 1,
      cnicNumber: "00000-0000000-0",
      cnicNumberDigits: "0000000000000",
      fullName: "Example Person",
      fatherName: null,
      dateOfBirth: null,
      gender: null,
      currentAddress: null,
      permanentAddress: null,
      portraitImage: null,
      sharpness: { front: 100, back: 100 },
    }),
  });

  await withServer(app, async (base) => {
    const response = await fetch(`${base}/v1/verify`, {
      method: "POST",
      headers: { Origin: "http://localhost:3000" },
      body: imageForm(),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    const body = await response.json();
    assert.equal(typeof body.cnicNumber, "string");
    assert.equal(body.cnicNumberDigits, "0000000000000");
  });

  assert.equal(inputBuffers.length, 2);
  assert.ok(inputBuffers.every((buffer) => buffer.every((byte) => byte === 0)));
  assert.ok([result.frontImage, result.backImage, result.portraitImage].every((buffer) => buffer.every((byte) => byte === 0)));
});

test("maps OCR validation failures to a safe 422 JSON error", async () => {
  const app = createApp({ scan: async () => { throw new CnicScraperError("BLURRY_IMAGE", "The front image is too blurry."); } });
  await withServer(app, async (base) => {
    const response = await fetch(`${base}/v1/verify`, { method: "POST", body: imageForm() });
    assert.equal(response.status, 422);
    assert.deepEqual((await response.json()).error, { code: "BLURRY_IMAGE", message: "The front image is too blurry." });
    assert.equal(response.headers.get("cache-control"), "no-store, max-age=0");
  });
});

test("limits each verification client to ten requests per minute per instance", async () => {
  const app = createApp({
    scan: async () => ({ frontImage: Buffer.alloc(0), backImage: Buffer.alloc(0), portraitImage: Buffer.alloc(0) }),
    serialize: () => ({ schemaVersion: 1 }),
    rateLimitOptions: { limit: 1, windowMs: 60_000, now: () => 1_000 },
  });

  await withServer(app, async (base) => {
    const first = await fetch(`${base}/v1/verify`, { method: "POST", body: imageForm() });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("ratelimit-remaining"), "0");

    const second = await fetch(`${base}/v1/verify`, { method: "POST", body: imageForm() });
    assert.equal(second.status, 429);
    assert.deepEqual((await second.json()).error, {
      code: "RATE_LIMITED",
      message: "Too many verification requests. Wait a minute and try again.",
    });
  });
});

test("rejects a PDF that exceeds the Vercel-safe upload limit", async () => {
  await withServer(createApp(), async (base) => {
    const body = new FormData();
    body.append("pdf", new Blob([new Uint8Array(4 * 1024 * 1024 + 1)]), "large.pdf");
    const response = await fetch(`${base}/v1/verify`, { method: "POST", body });
    assert.equal(response.status, 413);
    assert.deepEqual((await response.json()).error, {
      code: "INVALID_FILE",
      message: "A file exceeded the allowed upload size.",
    });
  });
});

test("allows public browser clients without enabling credentialed CORS", async () => {
  await withServer(createApp(), async (base) => {
    const preflight = await fetch(`${base}/v1/verify`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://codingmoves.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Accept, Content-Type",
      },
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
    assert.match(preflight.headers.get("access-control-allow-headers"), /\bAccept\b/u);
    assert.match(preflight.headers.get("access-control-expose-headers"), /\bRateLimit-Remaining\b/u);

    const response = await fetch(`${base}/healthz`, { headers: { Origin: "https://untrusted.example" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.equal(response.headers.get("access-control-allow-credentials"), null);
  });
});
