# CNIC Scraper

A reusable, server-side TypeScript module for reading the front and back of a Pakistani CNIC from either two images or one two-page PDF. It normalizes the files, checks image clarity, classifies the two sides, extracts supported English fields, and returns a cropped portrait buffer.

This folder contains document processing only. It does not connect to a database, save files, issue a profile badge, call NADRA, or perform biometric matching. Each project can connect the returned result to its own private storage and duplicate-check flow.

## Requirements

- Node.js 20.9 or newer
- A Node.js server environment; do not import this package into browser code

## Build

```sh
npm install
npm run build
```

The package is not published to npm yet. Until a release is published, use it from another project with the local folder or GitHub repository.

## Use from another local project

From the other project, install this folder by path. Adjust the relative path for your workspace:

```sh
npm install file:../cnic-scraper
```

Then call the scraper from a server route or other trusted server code:

```ts
import { readFile } from "node:fs/promises";
import { scanCnicFiles } from "cnic-scraper";

const result = await scanCnicFiles([
  { name: "front.jpg", buffer: await readFile(frontPath) },
  { name: "back.jpg", buffer: await readFile(backPath) },
]);

// Keep these values server-side and save images in private storage.
const { fields, frontImage, backImage, portraitImage } = result;
```

For a PDF, pass one file instead:

```ts
const result = await scanCnicFiles([
  { name: "cnic.pdf", buffer: await readFile(pdfPath) },
]);
```

After the repository is available to your app, the same call works with the GitHub package source:

```sh
npm install git+https://github.com/Muawiya-contact/cnic-scraper.git
```

You can receive processing updates without exposing OCR text:

```ts
const result = await scanCnicFiles(files, {
  portraitSide: "right", // default for the supported CNIC layout
  onProgress: (event) => {
    console.info(event.step, event.state);
  },
});
```

## What it checks

1. Accepts exactly two supported images, or one PDF with exactly two pages.
2. Normalizes image pages to PNG and grayscale buffers, then checks sharpness.
3. Uses Tesseract.js OCR to find the front-side CNIC number and labels.
4. Recognizes a back through address or registrar labels, QR-code presence, or a focused “Registrar General” crop when OCR cannot classify it.
5. Retries automatic orientation detection only for sides that remain unknown.
6. Returns extracted fields plus normalized front/back buffers and a portrait crop.

The portrait crop defaults to the right side of the front, matching the CNIC layout supported here. Set `portraitSide: "left"` for a card layout with the photo on the left.

The QR detector uses only whether a QR code exists. The decoded payload is discarded and is not returned or logged.

## Returned fields

`fields` contains `cnicNumber`, `fullName`, `fatherName`, `dateOfBirth`, `gender`, `currentAddress`, and `permanentAddress`. English OCR is used for extraction; Urdu address transcription is not included yet, so address fields on Urdu-only cards can be empty.

## Errors

`scanCnicFiles()` throws `CnicScraperError`. Check its `code` property for `MISSING_SIDE`, `BLURRY_IMAGE`, `INVALID_SIDES`, `CNIC_UNREADABLE`, `INVALID_FILE`, or `PROCESSING_FAILED`. Do not include the uploaded image, OCR text, or CNIC number in application logs.

## Duplicate checks and profile badges

Those are application concerns. A consuming project should calculate a keyed fingerprint of the normalized CNIC number, enforce uniqueness in its own database, store the images privately, and issue a badge only after the surrounding product flow succeeds. A readable card and a matching format do not establish official government authenticity.

## Development checks

```sh
npm run typecheck
npm test
```
