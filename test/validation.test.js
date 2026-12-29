import assert from "node:assert/strict";
import test from "node:test";
import { CnicScraperError, scanCnicFiles } from "../dist/index.js";

async function expectErrorCode(files, code) {
  await assert.rejects(scanCnicFiles(files), (error) => {
    assert.ok(error instanceof CnicScraperError);
    assert.equal(error.code, code);
    return true;
  });
}

test("requires both CNIC sides", async () => {
  await expectErrorCode([], "MISSING_SIDE");
  await expectErrorCode([{ name: "front.jpg", buffer: Buffer.from("image") }], "MISSING_SIDE");
});

test("rejects mixed PDF and image inputs", async () => {
  await expectErrorCode(
    [
      { name: "cnic.pdf", buffer: Buffer.from("%PDF-1.7") },
      { name: "back.jpg", buffer: Buffer.from("image") },
    ],
    "INVALID_SIDES",
  );
});

test("rejects more than two image inputs", async () => {
  await expectErrorCode(
    [
      { name: "one.jpg", buffer: Buffer.from("image") },
      { name: "two.jpg", buffer: Buffer.from("image") },
      { name: "three.jpg", buffer: Buffer.from("image") },
    ],
    "INVALID_SIDES",
  );
});
