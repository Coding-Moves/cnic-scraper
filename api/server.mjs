import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";
import multer from "multer";
import { CnicScraperError, scanCnicFiles, serializeCnicResult } from "../dist/index.js";

const MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 4 * 1024 * 1024;
const OPENAPI = JSON.parse(readFileSync(new URL("./openapi.json", import.meta.url), "utf8"));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PDF_BYTES, files: 2, fields: 0, parts: 2 },
});

function setPrivateResponseHeaders(response) {
  response.set("Cache-Control", "no-store, max-age=0");
  response.set("Pragma", "no-cache");
  response.set("X-Content-Type-Options", "nosniff");
}

function sendError(response, status, code, message) {
  setPrivateResponseHeaders(response);
  return response.status(status).json({ error: { code, message } });
}

function wantsProgressStream(request) {
  return request.accepts(["application/json", "application/x-ndjson"]) === "application/x-ndjson";
}

function inputsFromFiles(files) {
  const pdfs = files.pdf ?? [];
  const fronts = files.front ?? [];
  const backs = files.back ?? [];

  if (pdfs.length) {
    if (pdfs.length !== 1 || fronts.length || backs.length) {
      throw new CnicScraperError("INVALID_SIDES", "Upload one two-page PDF or one front and one back image.");
    }
    if (pdfs[0].size > MAX_PDF_BYTES) {
      throw new CnicScraperError("INVALID_FILE", "The CNIC PDF must be 4 MB or smaller.");
    }
    return [{ name: pdfs[0].originalname, mimeType: pdfs[0].mimetype, buffer: pdfs[0].buffer }];
  }

  if (!fronts.length && !backs.length) {
    throw new CnicScraperError("MISSING_SIDE", "Upload both image sides or one two-page PDF.");
  }
  if (!fronts.length) {
    throw new CnicScraperError("MISSING_SIDE", "The front side is missing. Upload the side with the portrait and identity number.");
  }
  if (!backs.length) {
    throw new CnicScraperError("MISSING_SIDE", "The back side is missing. Upload the side with the address details.");
  }
  if (fronts.length !== 1 || backs.length !== 1) {
    throw new CnicScraperError("INVALID_SIDES", "Upload exactly one front image and one back image.");
  }
  if (fronts[0].size > MAX_IMAGE_BYTES || backs[0].size > MAX_IMAGE_BYTES) {
    throw new CnicScraperError("INVALID_FILE", "Each CNIC image must be 2 MB or smaller.");
  }
  return [fronts[0], backs[0]].map((file) => ({
    name: file.originalname,
    mimeType: file.mimetype,
    buffer: file.buffer,
  }));
}

function statusFor(code) {
  if (code === "BLURRY_IMAGE" || code === "CNIC_UNREADABLE") return 422;
  if (code === "PROCESSING_FAILED") return 500;
  return 400;
}

function errorFromMulter(error) {
  if (!(error instanceof multer.MulterError)) return undefined;
  if (error.code === "LIMIT_FILE_SIZE") {
    return { status: 413, code: "INVALID_FILE", message: "A file exceeded the allowed upload size." };
  }
  return { status: 400, code: "INVALID_SIDES", message: "Upload one PDF or exactly one front and one back image." };
}

function createRateLimiter({ limit = 10, windowMs = 60_000, now = Date.now } = {}) {
  const requestsByIp = new Map();
  return (request, response, next) => {
    const timestamp = now();
    const clientIp = request.ip || request.socket.remoteAddress || "unknown";
    let window = requestsByIp.get(clientIp);
    if (!window || timestamp >= window.resetAt) window = { count: 0, resetAt: timestamp + windowMs };
    window.count += 1;
    requestsByIp.delete(clientIp);
    requestsByIp.set(clientIp, window);
    if (requestsByIp.size > 5_000) requestsByIp.delete(requestsByIp.keys().next().value);

    response.set("RateLimit-Limit", String(limit));
    response.set("RateLimit-Remaining", String(Math.max(0, limit - window.count)));
    response.set("RateLimit-Reset", String(Math.ceil(window.resetAt / 1000)));
    if (window.count > limit) {
      return sendError(response, 429, "RATE_LIMITED", "Too many verification requests. Wait a minute and try again.");
    }
    return next();
  };
}

export function createApp({
  app = express(),
  scan = scanCnicFiles,
  serialize = serializeCnicResult,
  rateLimitOptions,
} = {}) {
  app.disable("x-powered-by");
  app.set("trust proxy", 1);
  const rateLimit = createRateLimiter(rateLimitOptions);
  app.use((request, response, next) => {
    if (request.get("origin")) {
      response.set("Access-Control-Allow-Origin", "*");
      response.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      response.set("Access-Control-Allow-Headers", "Content-Type, Accept");
      response.set("Access-Control-Expose-Headers", "RateLimit-Limit, RateLimit-Remaining, RateLimit-Reset");
      response.set("Access-Control-Max-Age", "86400");
    }
    if (request.method === "OPTIONS") return response.status(204).end();
    return next();
  });

  app.get("/", (_request, response) => {
    response.redirect(302, "https://codingmoves.com/lab/cnic-scraper/");
  });

  app.get("/healthz", (_request, response) => {
    setPrivateResponseHeaders(response);
    response.json({ status: "ok" });
  });

  app.get("/openapi.json", (_request, response) => {
    setPrivateResponseHeaders(response);
    response.json(OPENAPI);
  });

  app.post("/v1/verify", rateLimit, upload.fields([
    { name: "pdf", maxCount: 1 },
    { name: "front", maxCount: 1 },
    { name: "back", maxCount: 1 },
  ]), async (request, response) => {
    const allFiles = Object.values(request.files ?? {}).flat();
    const inputBuffers = allFiles.map((file) => file.buffer);
    const progressStream = wantsProgressStream(request);
    let result;
    try {
      const inputs = inputsFromFiles(request.files ?? {});
      if (progressStream) {
        setPrivateResponseHeaders(response);
        response.set("X-Accel-Buffering", "no");
        response.type("application/x-ndjson");
        response.flushHeaders();
        result = await scan(inputs, {
          onProgress: (event) => {
            if (!response.destroyed) response.write(`${JSON.stringify({ type: "progress", ...event })}\n`);
          },
        });
        if (response.destroyed) return;
        response.write(`${JSON.stringify({ type: "result", result: serialize(result) })}\n`);
        return response.end();
      }

      result = await scan(inputs);
      const body = JSON.stringify(serialize(result));
      setPrivateResponseHeaders(response);
      return response.status(200).type("application/json").send(body);
    } catch (error) {
      const status = error instanceof CnicScraperError ? statusFor(error.code) : 500;
      const code = error instanceof CnicScraperError ? error.code : "PROCESSING_FAILED";
      const message = error instanceof CnicScraperError
        ? error.message
        : "The document could not be processed. Try again with clearer files.";
      if (progressStream && response.headersSent) {
        if (!response.destroyed) {
          response.write(`${JSON.stringify({ type: "error", status, error: { code, message } })}\n`);
          response.end();
        }
        return;
      }
      if (error instanceof CnicScraperError) {
        return sendError(response, status, code, message);
      }
      return sendError(response, status, code, message);
    } finally {
      for (const buffer of inputBuffers) buffer.fill(0);
      if (result) {
        result.frontImage.fill(0);
        result.backImage.fill(0);
        result.portraitImage.fill(0);
      }
    }
  });

  app.use((error, _request, response, _next) => {
    const multerError = errorFromMulter(error);
    if (multerError) {
      return sendError(response, multerError.status, multerError.code, multerError.message);
    }
    return sendError(response, 500, "PROCESSING_FAILED", "The document could not be processed. Try again.");
  });

  app.use((_request, response) => sendError(response, 404, "NOT_FOUND", "Endpoint not found."));
  return app;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const port = Number(process.env.PORT || 8080);
  const server = createApp().listen(port, "0.0.0.0", () => {
    process.stdout.write(`CNIC Scraper API listening on port ${port}\n`);
  });
  server.requestTimeout = 120_000;
  server.headersTimeout = 30_000;
}
