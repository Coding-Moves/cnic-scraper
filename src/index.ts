import { createRequire } from "node:module";
import sharp from "sharp";
import jsQR from "jsqr";
import Tesseract, { createWorker } from "tesseract.js";
import { pdf } from "pdf-to-img";

const require = createRequire(import.meta.url);
const englishData = require("@tesseract.js-data/eng") as { langPath: string; gzip: boolean };
const urduData = require("@tesseract.js-data/urd") as { langPath: string; gzip: boolean };
const supportedFormats = new Set(["jpeg", "png", "webp", "tiff", "bmp"]);
const maxInputPixels = 40_000_000;
const maxImageBytes = 10 * 1024 * 1024;
const maxPdfBytes = 15 * 1024 * 1024;
const defaultSharpnessThreshold = 80;

export type CnicScraperErrorCode =
  | "MISSING_SIDE"
  | "BLURRY_IMAGE"
  | "INVALID_SIDES"
  | "CNIC_UNREADABLE"
  | "INVALID_FILE"
  | "PROCESSING_FAILED";

export class CnicScraperError extends Error {
  constructor(
    public readonly code: CnicScraperErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "CnicScraperError";
  }
}

export type CnicInputFile = {
  buffer: Buffer;
  name?: string;
  mimeType?: string;
};

export type CnicFields = {
  cnicNumber: string;
  fullName: string;
  fatherName: string;
  dateOfBirth: string;
  gender: string;
  currentAddress: string;
  permanentAddress: string;
};

export type CnicScanStep = "preparing_files" | "checking_clarity" | "reading_sides" | "extracting_fields";
export type CnicProgressEvent = { step: CnicScanStep; state: "started" | "completed" };

export type CnicScanOptions = {
  minSharpness?: number;
  portraitSide?: "left" | "right";
  onProgress?: (event: CnicProgressEvent) => void;
};

export type CnicScanResult = {
  fields: CnicFields;
  frontImage: Buffer;
  backImage: Buffer;
  portraitImage: Buffer;
  sharpness: { front: number; back: number };
};

export type CnicJsonGender = "male" | "female";

export type CnicJsonResult = {
  schemaVersion: 1;
  cnicNumber: string;
  cnicNumberDigits: string;
  fullName: string | null;
  fatherName: string | null;
  dateOfBirth: string | null;
  gender: CnicJsonGender | null;
  currentAddress: string | null;
  permanentAddress: string | null;
  portraitImage: { mimeType: "image/jpeg"; base64: string } | null;
  sharpness: { front: number; back: number };
};

type NormalizedSide = {
  color: Buffer;
  grayscale: Buffer;
  ocrGrayscale: Buffer;
  width: number;
  height: number;
};

type RecognizedSide = {
  text: string;
  color: Buffer;
  rotateRadians: number;
  hasQrCode: boolean;
  hasRegistrarCue: boolean;
};

type SideClassification = "front" | "back" | "unknown";
type TesseractWorker = Awaited<ReturnType<typeof createWorker>>;
type RecognizedSides = { first: RecognizedSide; second: RecognizedSide };

function fail(code: CnicScraperErrorCode, message: string): never {
  throw new CnicScraperError(code, message);
}

function isPdf(buffer: Buffer) {
  return buffer.subarray(0, 5).toString("ascii") === "%PDF-";
}

function validateFiles(files: readonly CnicInputFile[]) {
  if (!files.length) fail("MISSING_SIDE", "Provide both CNIC sides as images or one two-page PDF.");
  for (const file of files) {
    if (!Buffer.isBuffer(file.buffer) || file.buffer.length === 0) {
      fail("INVALID_FILE", "One of the selected CNIC files is empty or unreadable.");
    }
  }

  if (files.length === 1 && isPdf(files[0].buffer)) {
    if (files[0].buffer.length > maxPdfBytes) fail("INVALID_FILE", "The CNIC PDF is larger than 15 MB.");
    return;
  }
  if (files.length === 1) fail("MISSING_SIDE", "Upload two CNIC images or one two-page PDF.");
  if (files.length !== 2 || files.some((file) => isPdf(file.buffer))) {
    fail("INVALID_SIDES", "Upload exactly two CNIC images or one two-page PDF.");
  }
  if (files.some((file) => file.buffer.length > maxImageBytes)) {
    fail("INVALID_FILE", "Each CNIC image must be 10 MB or smaller.");
  }
}

function getBmpDimensions(input: Buffer) {
  if (input.length < 26) fail("INVALID_FILE", "This file is not a readable CNIC image.");

  const dibHeaderSize = input.readUInt32LE(14);
  let width: number;
  let height: number;
  if (dibHeaderSize === 12) {
    width = input.readUInt16LE(18);
    height = input.readUInt16LE(20);
  } else if (dibHeaderSize >= 40) {
    width = input.readInt32LE(18);
    height = input.readInt32LE(22);
  } else {
    fail("INVALID_FILE", "This file is not a supported BMP image.");
  }

  const pixelOffset = input.readUInt32LE(10);
  const pixelCount = width * Math.abs(height);
  if (
    width <= 0 ||
    height === 0 ||
    !Number.isSafeInteger(pixelCount) ||
    pixelCount > maxInputPixels ||
    pixelOffset < 14 + dibHeaderSize ||
    pixelOffset >= input.length
  ) {
    fail("INVALID_FILE", "This BMP image is empty, too large, or malformed.");
  }

  return { width, height: Math.abs(height) };
}

async function decodeBmpToPng(input: Buffer): Promise<Buffer> {
  const dimensions = getBmpDimensions(input);
  try {
    const { createCanvas, loadImage } = await import("@napi-rs/canvas");
    const image = await loadImage(input);
    if (image.width !== dimensions.width || image.height !== dimensions.height) {
      fail("INVALID_FILE", "This BMP image could not be decoded.");
    }
    const canvas = createCanvas(image.width, image.height);
    canvas.getContext("2d").drawImage(image, 0, 0);
    return canvas.toBuffer("image/png");
  } catch (error) {
    if (error instanceof CnicScraperError) throw error;
    fail("INVALID_FILE", "This file is not a readable BMP image.");
  }
}

async function normalizeImage(input: Buffer): Promise<NormalizedSide> {
  const imageInput = input.subarray(0, 2).toString("ascii") === "BM" ? await decodeBmpToPng(input) : input;
  let metadata;
  try {
    metadata = await sharp(imageInput, { limitInputPixels: maxInputPixels, failOn: "error" }).metadata();
  } catch {
    fail("INVALID_FILE", "This file is not a readable CNIC image.");
  }
  if (!metadata.format || !supportedFormats.has(metadata.format) || !metadata.width || !metadata.height || (metadata.pages ?? 1) > 1) {
    fail("INVALID_FILE", "Use one JPG, PNG, WebP, TIFF, or BMP image for each side.");
  }

  const color = await sharp(imageInput, { limitInputPixels: maxInputPixels, failOn: "error" })
    .rotate()
    .resize({ width: 2000, height: 2000, fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 1 })
    .withMetadata({ density: 300 })
    .toBuffer();
  const [grayscale, dimensions] = await Promise.all([
    sharp(color).grayscale().png({ compressionLevel: 1 }).toBuffer(),
    sharp(color).metadata(),
  ]);
  const ocrGrayscale = await sharp(grayscale).normalize().sharpen().png({ compressionLevel: 1 }).toBuffer();
  if (!dimensions.width || !dimensions.height) fail("INVALID_FILE", "This CNIC image could not be decoded.");
  return { color, grayscale, ocrGrayscale, width: dimensions.width, height: dimensions.height };
}

async function getPages(files: readonly CnicInputFile[]): Promise<[Buffer, Buffer]> {
  validateFiles(files);
  if (files.length === 2) return [files[0].buffer, files[1].buffer];

  try {
    const document = await pdf(`data:application/pdf;base64,${files[0].buffer.toString("base64")}`, { scale: 300 / 72 });
    if (document.length < 2) fail("MISSING_SIDE", "The PDF needs a second page with the CNIC back.");
    if (document.length !== 2) fail("INVALID_SIDES", "The CNIC PDF must contain exactly two pages.");
    const [front, back] = await Promise.all([document.getPage(1), document.getPage(2)]);
    return [Buffer.from(front), Buffer.from(back)];
  } catch (error) {
    if (error instanceof CnicScraperError) throw error;
    fail("INVALID_FILE", "This PDF could not be read. Upload a valid two-page PDF or two images.");
  }
}

function normalizeDigits(value: string) {
  return value.replace(/[٠-٩۰-۹]/gu, (digit) => {
    const code = digit.codePointAt(0) ?? 0;
    const base = code >= 0x06f0 ? 0x06f0 : 0x0660;
    return String(code - base);
  });
}

function extractCnicNumber(value: string): string | null {
  const match = normalizeDigits(value).match(/(?<!\d)(\d{5})[\s-]*(\d{7})[\s-]*(\d)(?!\d)/u);
  return match ? `${match[1]}-${match[2]}-${match[3]}` : null;
}

function classifyCnicSide(value: string, evidence: Pick<RecognizedSide, "hasQrCode" | "hasRegistrarCue">): SideClassification {
  const text = normalizeDigits(value).toUpperCase().replace(/[^A-Z0-9\n]/gu, " ");
  const cnicNumber = extractCnicNumber(value);
  const strongFrontMarker = /NATIONAL\s+IDENTITY\s+CARD|IDENTITY\s+NUMBER/u.test(text);
  const supportingFrontMarkers = [/\bPAKISTAN\b/u, /\bFATHER\b/u, /\bNAME\b/u]
    .filter((marker) => marker.test(text)).length;
  const backMarkers = [
    /CURRENT\s+ADDRESS/u,
    /PERMANENT\s+ADDRESS/u,
    /REGISTRAR\s+GENERAL/u,
  ].filter((marker) => marker.test(text)).length;

  if (cnicNumber && (strongFrontMarker || supportingFrontMarkers >= 2)) return "front";
  if (backMarkers >= 1 || evidence.hasQrCode || evidence.hasRegistrarCue) return "back";
  return "unknown";
}

function hasRegistrarCue(value: string) {
  const text = value.toUpperCase().replace(/[^A-Z]/gu, " ");
  return /\bREGISTRAR\b/u.test(text) && /\bGENERAL\b/u.test(text);
}

async function imageHasQrCode(input: Buffer): Promise<boolean> {
  const { data, info } = await sharp(input, { limitInputPixels: maxInputPixels, failOn: "error" })
    .rotate()
    .resize({ width: 1800, height: 1800, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#fff" })
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
  return Boolean(jsQR(pixels, info.width, info.height, { inversionAttempts: "attemptBoth" }));
}

async function calculateSharpness(grayscale: Buffer): Promise<number> {
  const { data, info } = await sharp(grayscale)
    .resize({ width: 900, height: 900, fit: "inside", withoutEnlargement: true })
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 1 || info.width < 4 || info.height < 4) return 0;

  let sum = 0;
  let squaredSum = 0;
  let count = 0;
  for (let y = 1; y < info.height - 1; y += 1) {
    for (let x = 1; x < info.width - 1; x += 1) {
      const index = y * info.width + x;
      const laplacian = 4 * data[index] - data[index - 1] - data[index + 1] - data[index - info.width] - data[index + info.width];
      sum += laplacian;
      squaredSum += laplacian * laplacian;
      count += 1;
    }
  }
  const mean = sum / count;
  return squaredSum / count - mean * mean;
}

async function registrarCueFromCrop(worker: TesseractWorker, grayscale: Buffer, rotateRadians: number) {
  const correctedAngle = -(rotateRadians || 0) * (180 / Math.PI);
  const oriented = Math.abs(correctedAngle) > 0.5
    ? await sharp(grayscale).rotate(correctedAngle).png().toBuffer()
    : grayscale;
  const { width = 0, height = 0 } = await sharp(oriented).metadata();
  if (width < 100 || height < 100) return false;

  const crop = await sharp(oriented)
    .extract({
      left: 0,
      top: Math.round(height * 0.47),
      width: Math.round(width * 0.68),
      height: Math.round(height * 0.22),
    })
    .resize({ width: 1800, fit: "inside", withoutEnlargement: true })
    .png()
    .toBuffer();
  const result = await worker.recognize(crop, { rotateAuto: true });
  const text = result.data.text.toUpperCase().replace(/[^A-Z]/gu, " ");
  return /\bREGISTRAR\b/u.test(text) && /\bGENERAL\b/u.test(text);
}

let sharedWorkerPromise: Promise<TesseractWorker> | null = null;
let workerQueue: Promise<void> = Promise.resolve();
let sharedUrduWorkerPromise: Promise<TesseractWorker> | null = null;
let urduWorkerQueue: Promise<void> = Promise.resolve();

async function createOcrWorker(
  lang: "eng" | "urd",
  data: { langPath: string; gzip: boolean },
  timeoutMs = 25_000,
): Promise<TesseractWorker> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const workerPromise = createWorker(lang, undefined, {
    langPath: data.langPath,
    gzip: data.gzip,
    cacheMethod: "none",
  });
  try {
    return await Promise.race([
      workerPromise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new CnicScraperError("PROCESSING_FAILED", "OCR engine startup timed out. Please retry."));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    workerPromise.then((worker) => worker.terminate().catch(() => undefined), () => undefined);
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function withOcrWorker<T>(run: (worker: TesseractWorker) => Promise<T>): Promise<T> {
  const previous = workerQueue;
  let release!: () => void;
  workerQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;

  try {
    if (!sharedWorkerPromise) {
      sharedWorkerPromise = createOcrWorker("eng", englishData).catch((error) => {
        sharedWorkerPromise = null;
        throw error;
      });
    }
    const worker = await sharedWorkerPromise;
    try {
      return await run(worker);
    } catch (error) {
      if (!(error instanceof CnicScraperError)) {
        sharedWorkerPromise = null;
        await worker.terminate().catch(() => undefined);
      }
      throw error;
    }
  } finally {
    release();
  }
}

async function withUrduOcrWorker<T>(run: (worker: TesseractWorker) => Promise<T>): Promise<T> {
  const previous = urduWorkerQueue;
  let release!: () => void;
  urduWorkerQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await previous;

  try {
    if (!sharedUrduWorkerPromise) {
      sharedUrduWorkerPromise = createOcrWorker("urd", urduData).catch((error) => {
        sharedUrduWorkerPromise = null;
        throw error;
      });
    }
    const worker = await sharedUrduWorkerPromise;
    try {
      return await run(worker);
    } catch (error) {
      if (!(error instanceof CnicScraperError)) {
        sharedUrduWorkerPromise = null;
        await worker.terminate().catch(() => undefined);
      }
      throw error;
    }
  } finally {
    release();
  }
}

async function recognizeSides(worker: TesseractWorker, first: NormalizedSide, second: NormalizedSide): Promise<RecognizedSides> {
  await worker.setParameters({
    tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT,
    preserve_interword_spaces: "1",
  });
  const firstResult = await worker.recognize(first.ocrGrayscale);
  const secondResult = await worker.recognize(second.ocrGrayscale);
  const analyzeSide = async (side: NormalizedSide, result: Awaited<ReturnType<typeof worker.recognize>>) => {
    let text = result.data.text;
    let rotateRadians = result.data.rotateRadians ?? 0;
    let hasQrCode = false;
    let hasRegistrarCue = false;

    if (classifyCnicSide(text, { hasQrCode, hasRegistrarCue }) === "unknown") {
      hasQrCode = await imageHasQrCode(side.color);
      if (!hasQrCode) {
        const rotated = await worker.recognize(side.ocrGrayscale, { rotateAuto: true });
        const rotatedText = rotated.data.text;
        if (classifyCnicSide(rotatedText, { hasQrCode: false, hasRegistrarCue: false }) !== "unknown" || rotatedText.trim().length > text.trim().length) {
          text = rotatedText;
          rotateRadians = rotated.data.rotateRadians ?? 0;
        }
        if (classifyCnicSide(text, { hasQrCode: false, hasRegistrarCue: false }) === "unknown") {
          hasRegistrarCue = await registrarCueFromCrop(worker, side.ocrGrayscale, rotateRadians);
        }
      }
    }

    const correctedAngle = -(rotateRadians || 0) * (180 / Math.PI);
    const color = Math.abs(correctedAngle) > 0.5
      ? await sharp(side.color).rotate(correctedAngle).png({ compressionLevel: 1 }).toBuffer()
      : side.color;
    return { text, color, rotateRadians, hasQrCode, hasRegistrarCue };
  };

  const [firstRecognized, secondRecognized] = await Promise.all([
    analyzeSide(first, firstResult),
    analyzeSide(second, secondResult),
  ]);
  return { first: firstRecognized, second: secondRecognized };
}

const nextFieldLabel = /\b(?:father(?:\s*\/\s*husband)?\s+name|full\s+name|name|gender|sex|date\s+of\s+birth|date\s+of\s+issue|date\s+of\s+expiry|identity\s+number|current\s+address|permanent\s+address|registrar\s+general)\b/iu;

function trimAtNextFieldLabel(value: string): string {
  const nextLabel = nextFieldLabel.exec(value);
  return (nextLabel ? value.slice(0, nextLabel.index) : value)
    .replace(/^\s*[:\-–—|]?\s*/u, "")
    .trim();
}

function valueAfterLabel(text: string, label: RegExp, excludeBefore?: RegExp): string {
  const lines = normalizeDigits(text).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const match = label.exec(line);
    if (!match || (excludeBefore && excludeBefore.test(line.slice(0, match.index)))) continue;
    const candidates = [line.slice(match.index + match[0].length), lines[index + 1] ?? "", lines[index + 2] ?? ""];
    for (const candidate of candidates) {
      const value = trimAtNextFieldLabel(candidate);
      if (value.length > 1) return value.slice(0, 240);
    }
  }
  return "";
}

function valueMatchingAfterLabel(text: string, label: RegExp, valuePattern: RegExp): string {
  const lines = normalizeDigits(text).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  for (let index = 0; index < lines.length; index += 1) {
    const match = label.exec(lines[index]);
    if (!match) continue;
    const candidates = [lines[index].slice(match.index + match[0].length), lines[index + 1] ?? "", lines[index + 2] ?? ""];
    for (const candidate of candidates) {
      const value = trimAtNextFieldLabel(candidate);
      const found = value.match(valuePattern);
      if (found) return found[1] ?? found[0];
    }
  }
  return "";
}

function addressAfterLabel(text: string, label: RegExp): string {
  const lines = normalizeDigits(text).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  const stop = /^(?:permanent|current)\s+address\b|^registrar\s+general\b|^identity\s+number\b/iu;
  const index = lines.findIndex((line) => label.test(line));
  if (index < 0) return "";
  const first = lines[index].replace(label, "").replace(/^\s*[:\-–—|]?\s*/u, "").trim();
  const collected = first ? [first] : [];
  for (let cursor = index + 1; cursor < lines.length && collected.length < 4; cursor += 1) {
    if (stop.test(lines[cursor])) break;
    collected.push(lines[cursor]);
  }
  return collected.join(", ").slice(0, 500);
}

function extractFields(frontText: string, backText: string): CnicFields {
  const date = valueMatchingAfterLabel(
    frontText,
    /(?:^|\b)(?:DATE\s+OF\s+BIRTH|D\.?\s*O\.?\s*B\.?|BIRTH)\b/iu,
    /\d{1,2}[./-]\d{1,2}[./-]\d{4}/u,
  );
  const genderValue = valueMatchingAfterLabel(frontText, /(?:^|\b)(?:GENDER|SEX)\b/iu, /\b(FEMALE|MALE|F|M)\b/iu);
  const gender = /^f(?:emale)?$/iu.test(genderValue) ? "Female" : /^m(?:ale)?$/iu.test(genderValue) ? "Male" : "";
  return {
    cnicNumber: extractCnicNumber(frontText) ?? "",
    fullName: valueAfterLabel(frontText, /(?:^|\b)(?:full\s+)?name\b/iu, /\b(?:father|husband)\s*$/iu),
    fatherName: valueAfterLabel(frontText, /(?:^|\b)father(?:\s*\/\s*husband)?\s+name\b/iu),
    dateOfBirth: date,
    gender,
    currentAddress: addressAfterLabel(backText, /current\s+address\b/iu),
    permanentAddress: addressAfterLabel(backText, /permanent\s+address\b/iu),
  };
}

function cleanUrduAddress(text: string): string {
  const lines = text
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, " ").trim())
    .filter((line) => /[\u0600-\u06FF]/u.test(line));
  if (!lines.length) return "";

  const first = lines[0]
    .replace(/^(?:موجودہ\s*پت[ہھ]?|مستقل\s*پت[ہھ]?)\s*[:：\-–—]?\s*/u, "")
    .replace(/^[\u0600-\u06FF\s]{1,18}[:：]\s*/u, "")
    .trim();
  const collected = first ? [first, ...lines.slice(1)] : lines.slice(1);
  const cleaned = collected
    .map((part) => part.replace(/^[،,:：\s]+|[،,:：\s]+$/gu, "").trim())
    .filter(Boolean)
    .join("، ")
    .slice(0, 500);
  const arabicLetters = cleaned.match(/[\u0600-\u06FF]/gu)?.length ?? 0;
  return arabicLetters >= 4 ? cleaned : "";
}

async function extractUrduAddresses(backColor: Buffer, fields: CnicFields): Promise<CnicFields> {
  if (fields.currentAddress && fields.permanentAddress) return fields;
  const { width = 0, height = 0 } = await sharp(backColor).metadata();
  if (width < 500 || height < 300 || width / height < 1.35 || width / height > 2.1) return fields;

  const cropAddress = async (topRatio: number, heightRatio: number) => {
    const crop = await sharp(backColor)
      .extract({
        left: Math.round(width * 0.12),
        top: Math.round(height * topRatio),
        width: Math.round(width * 0.64),
        height: Math.round(height * heightRatio),
      })
      .resize({ width: 1400, fit: "inside", withoutEnlargement: false })
      .grayscale()
      .normalize()
      .sharpen()
      .png({ compressionLevel: 1 })
      .toBuffer();
    return crop;
  };

  try {
    const [currentCrop, permanentCrop] = await Promise.all([
      !fields.currentAddress ? cropAddress(0.02, 0.25) : null,
      !fields.permanentAddress ? cropAddress(0.30, 0.22) : null,
    ]);

    return await withUrduOcrWorker(async (urduWorker) => {
      await urduWorker.setParameters({
        tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK,
        preserve_interword_spaces: "1",
      });
      const currentText = currentCrop ? (await urduWorker.recognize(currentCrop)).data.text : "";
      const permanentText = permanentCrop ? (await urduWorker.recognize(permanentCrop)).data.text : "";
      return {
        ...fields,
        currentAddress: fields.currentAddress || cleanUrduAddress(currentText),
        permanentAddress: fields.permanentAddress || cleanUrduAddress(permanentText),
      };
    });
  } catch {
    return fields;
  }
}

async function refineImagePairNames(worker: TesseractWorker, frontColor: Buffer, fields: CnicFields): Promise<CnicFields> {
  const { width = 0, height = 0 } = await sharp(frontColor).metadata();
  if (width < 500 || height < 300 || width / height < 1.35 || width / height > 2.1) return fields;

  await worker.setParameters({
    tessedit_pageseg_mode: Tesseract.PSM.SINGLE_BLOCK,
    preserve_interword_spaces: "1",
  });
  const cropField = async (leftRatio: number, topRatio: number, widthRatio: number, heightRatio: number) => {
    const crop = await sharp(frontColor)
      .extract({
        left: Math.round(width * leftRatio),
        top: Math.round(height * topRatio),
        width: Math.round(width * widthRatio),
        height: Math.round(height * heightRatio),
      })
      .resize({ width: 1200, fit: "inside", withoutEnlargement: false })
      .normalize()
      .sharpen()
      .png({ compressionLevel: 1 })
      .toBuffer();
    return (await worker.recognize(crop)).data.text;
  };

  const [nameText, fatherText] = await Promise.all([
    cropField(0.25, 0.17, 0.48, 0.15),
    cropField(0.25, 0.36, 0.52, 0.16),
  ]);
  const name = valueAfterLabel(nameText, /(?:^|\b)(?:full\s+)?name\b/iu, /\b(?:father|husband)\s*$/iu);
  const fatherName = valueAfterLabel(fatherText, /(?:^|\b)father(?:\s*\/\s*husband)?\s+name\b/iu);
  const isUsableName = (value: string) => {
    const words = value.split(/\s+/u).filter(Boolean);
    return words.length >= 2 && words.every((word) => /^[\p{L}][\p{L}'’.-]*$/u.test(word));
  };

  return {
    ...fields,
    fullName: isUsableName(name) ? name : fields.fullName,
    fatherName: isUsableName(fatherName) ? fatherName : fields.fatherName,
  };
}

async function cropPortrait(frontColor: Buffer, portraitSide: "left" | "right"): Promise<Buffer> {
  const { width = 0, height = 0 } = await sharp(frontColor).metadata();
  if (width < 200 || height < 120) fail("CNIC_UNREADABLE", "The CNIC portrait could not be cropped. Upload a clearer front image.");
  const cropWidth = Math.round(width * 0.33);
  return sharp(frontColor)
    .extract({
      left: portraitSide === "right" ? Math.round(width * 0.63) : Math.round(width * 0.04),
      top: Math.round(height * 0.17),
      width: cropWidth,
      height: Math.round(height * 0.66),
    })
    .resize({ width: 420, height: 560, fit: "cover" })
    .jpeg({ quality: 88, mozjpeg: true })
    .toBuffer();
}

function orientationFailure(first: SideClassification, second: SideClassification): CnicScraperError | undefined {
  if ((first === "front" && second === "back") || (first === "back" && second === "front")) return undefined;
  if (first === "front" && second === "front") return new CnicScraperError("INVALID_SIDES", "Two front sides were detected. Upload one front and one back.");
  if (first === "back" && second === "back") return new CnicScraperError("INVALID_SIDES", "Two back sides were detected. Upload the front with the photo and identity number.");
  if (first === "front" || second === "front") return new CnicScraperError("MISSING_SIDE", "The back side could not be identified. Upload the side showing the address details.");
  if (first === "back" || second === "back") return new CnicScraperError("MISSING_SIDE", "The front side could not be identified. Upload the side with the photo and identity number.");
  return new CnicScraperError("INVALID_SIDES", "The files could not be identified as the two sides of a Pakistani CNIC.");
}

export async function scanCnicFiles(files: readonly CnicInputFile[], options: CnicScanOptions = {}): Promise<CnicScanResult> {
  const emit = options.onProgress ?? (() => undefined);
  try {
    emit({ step: "preparing_files", state: "started" });
    const [firstInput, secondInput] = await getPages(files);
    const [first, second] = await Promise.all([normalizeImage(firstInput), normalizeImage(secondInput)]);
    emit({ step: "preparing_files", state: "completed" });

    emit({ step: "checking_clarity", state: "started" });
    const [firstSharpness, secondSharpness] = await Promise.all([
      calculateSharpness(first.grayscale),
      calculateSharpness(second.grayscale),
    ]);
    const thresholdValue = options.minSharpness ?? defaultSharpnessThreshold;
    const threshold = Number.isFinite(thresholdValue) && thresholdValue > 0 ? thresholdValue : defaultSharpnessThreshold;
    const blurrySides = [firstSharpness < threshold, secondSharpness < threshold];
    if (blurrySides.some(Boolean)) {
      fail("BLURRY_IMAGE", blurrySides.every(Boolean)
        ? "Both CNIC sides are too blurry. Retake them in bright, even light."
        : `${blurrySides[0] ? "The first" : "The second"} CNIC side is too blurry. Retake it in bright, even light.`);
    }
    emit({ step: "checking_clarity", state: "completed" });

    emit({ step: "reading_sides", state: "started" });
    return await withOcrWorker(async (worker) => {
      const recognized = await recognizeSides(worker, first, second);
      const firstSide = classifyCnicSide(recognized.first.text, recognized.first);
      const secondSide = classifyCnicSide(recognized.second.text, recognized.second);
      const failure = orientationFailure(firstSide, secondSide);
      if (failure) throw failure;
      const front = firstSide === "front" ? recognized.first : recognized.second;
      const back = firstSide === "back" ? recognized.first : recognized.second;
      let fields = extractFields(front.text, back.text);
      if (!fields.cnicNumber) fail("CNIC_UNREADABLE", "The 13-digit identity number could not be read. Upload a clearer front side.");
      emit({ step: "reading_sides", state: "completed" });

      emit({ step: "extracting_fields", state: "started" });
      if (files.length === 2) fields = await refineImagePairNames(worker, front.color, fields);
      fields = await extractUrduAddresses(back.color, fields);
      const portraitImage = await cropPortrait(front.color, options.portraitSide ?? "right");
      emit({ step: "extracting_fields", state: "completed" });
      return {
        fields,
        frontImage: front.color,
        backImage: back.color,
        portraitImage,
        sharpness: firstSide === "front"
          ? { front: firstSharpness, back: secondSharpness }
          : { front: secondSharpness, back: firstSharpness },
      };
    });
  } catch (error) {
    if (error instanceof CnicScraperError) throw error;
    throw new CnicScraperError("PROCESSING_FAILED", "The CNIC files could not be processed. Check the files and try again.");
  }
}

function nullableText(value: string): string | null {
  const normalized = value.replace(/\s+/gu, " ").trim();
  return normalized || null;
}

function normalizeDateOfBirth(value: string): string | null {
  const match = normalizeDigits(value).trim().match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/u);
  if (!match) return null;

  const day = Number(match[1]);
  const month = Number(match[2]);
  const year = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** Convert OCR output to a JSON-safe object without serializing full card images. */
export function serializeCnicResult(result: CnicScanResult): CnicJsonResult {
  const cnicNumberDigits = result.fields.cnicNumber.replace(/\D/gu, "");
  const gender = /^female$/iu.test(result.fields.gender)
    ? "female"
    : /^male$/iu.test(result.fields.gender)
      ? "male"
      : null;

  return {
    schemaVersion: 1,
    cnicNumber: result.fields.cnicNumber,
    cnicNumberDigits,
    fullName: nullableText(result.fields.fullName),
    fatherName: nullableText(result.fields.fatherName),
    dateOfBirth: normalizeDateOfBirth(result.fields.dateOfBirth),
    gender,
    currentAddress: nullableText(result.fields.currentAddress),
    permanentAddress: nullableText(result.fields.permanentAddress),
    portraitImage: result.portraitImage.length
      ? { mimeType: "image/jpeg", base64: result.portraitImage.toString("base64") }
      : null,
    sharpness: { front: result.sharpness.front, back: result.sharpness.back },
  };
}
