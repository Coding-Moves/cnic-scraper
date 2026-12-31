# CNIC Scraper

An open-source Node.js and TypeScript OCR library with an Express API for reading text from Pakistani CNIC images and two-page PDFs. It returns structured JSON and does not need an API key.

CNIC Scraper reads document text. It does **not** contact NADRA, confirm that a card is authentic, perform biometric matching, or prove who uploaded it.

## Hosted API

The planned endpoint is `https://cnic-scraper.codingmoves.com`. It becomes available after the Vercel project is deployed and its custom domain is connected.

```sh
# Two images
curl -X POST "https://cnic-scraper.codingmoves.com/v1/verify" \
  -F "front=@front.jpg" \
  -F "back=@back.jpg"

# One two-page PDF
curl -X POST "https://cnic-scraper.codingmoves.com/v1/verify" \
  -F "pdf=@cnic-two-pages.pdf"
```

- Send either one two-page PDF up to 4 MiB, or one front and one back image up to 2 MiB each. These limits keep a multipart upload below Vercel's request-size ceiling on the current no-cost setup.
- JPG, PNG, WebP, TIFF, and BMP images are supported by the OCR library.
- `GET /healthz` reports service readiness. `GET /openapi.json` returns the API schema.
- Browser CORS is public and does not allow credentials or cookies. Server-side clients can call the API directly.
- A best-effort limit allows 10 verification requests per minute per IP address in each active serverless instance. It is an abuse guard, not authentication or billing enforcement.
- CNIC numbers are returned as strings so leading zeroes remain intact. Dates use ISO `YYYY-MM-DD`; fields that OCR cannot read are `null`. Urdu-only addresses may not be extracted.

The response contains `schemaVersion`, `cnicNumber`, `cnicNumberDigits`, `fullName`, `fatherName`, `dateOfBirth`, `gender`, `currentAddress`, `permanentAddress`, `portraitImage`, and front/back sharpness scores. The portrait is a cropped JPEG encoded as base64.

## Use the library in your own backend

Requires Node.js 20.9 or newer. Install from GitHub:

```sh
npm install git+https://github.com/Coding-Moves/cnic-scraper.git
```

```ts
import { readFile } from "node:fs/promises";
import { scanCnicFiles, serializeCnicResult } from "cnic-scraper";

const result = await scanCnicFiles([
  { name: "front.jpg", buffer: await readFile(frontPath) },
  { name: "back.jpg", buffer: await readFile(backPath) },
]);

return Response.json(serializeCnicResult(result));
```

Never import this package into browser code. Keep documents and results on a trusted server, enforce your own access controls, and avoid logging OCR text or CNIC identifiers. The library accepts larger files than the hosted endpoint; apps using the hosted endpoint must stay within the limits above.

## Run locally

```sh
npm ci
npm run typecheck
npm test
npm run start:api
```

The API listens on `http://localhost:8080`.

## Deployment

The HTTP API runs as a Node.js Express function on Vercel. The root `index.js` exports the Express app, and Vercel's Git integration can create preview deployments for pull requests and production deployments from the configured production branch. No GitHub Actions deployment token is needed.

To connect it:

1. Import `Coding-Moves/cnic-scraper` as a Vercel project with the repository root as the project root.
2. Keep pull request previews enabled so changes can be checked before merging. Use `/healthz`, `/openapi.json`, and synthetic files under the upload limits for checks.
3. After the production deployment is ready, add `cnic-scraper.codingmoves.com` in the Vercel project's Domains settings.
4. In Cloudflare DNS, create the CNAME record with the exact target Vercel displays. Leave the record DNS-only until Vercel verifies it. The main website can remain hosted on Cloudflare.

The signed-in Vercel account is currently on Hobby. Check Vercel's current plan terms before using that account to run a public Coding Moves production service; this project does not upgrade a plan or incur charges. The public endpoint is not ready until the Vercel project and DNS record are configured.

## Privacy and use limits

The API processes uploads in memory and does not save documents or extracted fields to a database or object store. It avoids logging OCR text, CNIC numbers, or image contents and clears input and processed image buffers after preparing a response where the runtime permits. Vercel and Cloudflare still process network and security metadata needed to run the service.

Ask permission before uploading another person's identity document. OCR can make mistakes. Do not use this tool as the sole basis for account, housing, eligibility, or financial decisions.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Use synthetic data in tests and screenshots. Never add a real CNIC image, number, address, or OCR output to this repository.
