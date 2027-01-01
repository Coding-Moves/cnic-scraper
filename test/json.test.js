import assert from "node:assert/strict";
import test from "node:test";
import { serializeCnicResult } from "../dist/index.js";

function createResult(overrides = {}) {
  const { fields: fieldOverrides = {}, ...resultOverrides } = overrides;
  return {
    fields: {
      cnicNumber: "00001-1234567-8",
      fullName: "  Example   Person ",
      fatherName: "Example Parent",
      dateOfBirth: "11.03.2006",
      gender: "Female",
      currentAddress: " Main Street, Example Town ",
      permanentAddress: "",
      ...fieldOverrides,
    },
    frontImage: Buffer.from("front image"),
    backImage: Buffer.from("back image"),
    portraitImage: Buffer.from("portrait image"),
    sharpness: { front: 120.5, back: 98.25 },
    ...resultOverrides,
  };
}

test("serializes typed JSON fields while preserving CNIC leading zeroes", () => {
  const json = serializeCnicResult(createResult());
  const roundTrip = JSON.parse(JSON.stringify(json));

  assert.equal(roundTrip.schemaVersion, 1);
  assert.equal(roundTrip.cnicNumber, "00001-1234567-8");
  assert.equal(roundTrip.cnicNumberDigits, "0000112345678");
  assert.equal(roundTrip.fullName, "Example Person");
  assert.equal(roundTrip.fatherName, "Example Parent");
  assert.equal(roundTrip.dateOfBirth, "2006-03-11");
  assert.equal(roundTrip.gender, "female");
  assert.equal(roundTrip.currentAddress, "Main Street, Example Town");
  assert.equal(roundTrip.permanentAddress, null);
  assert.equal(roundTrip.portraitImage.mimeType, "image/jpeg");
  assert.equal(roundTrip.portraitImage.base64, Buffer.from("portrait image").toString("base64"));
  assert.deepEqual(roundTrip.sharpness, { front: 120.5, back: 98.25 });
});

test("preserves Urdu UTF-8 address strings in serialized JSON", () => {
  const json = serializeCnicResult(createResult({
    fields: {
      currentAddress: "گلشن مثال فیز 1، لاہور",
      permanentAddress: "مکان نمبر 10، لاہور",
    },
  }));

  const roundTrip = JSON.parse(JSON.stringify(json));
  assert.equal(roundTrip.currentAddress, "گلشن مثال فیز 1، لاہور");
  assert.equal(roundTrip.permanentAddress, "مکان نمبر 10، لاہور");
});

test("serializes invalid or unavailable optional fields as null", () => {
  const json = serializeCnicResult(createResult({
    fields: { fullName: "", fatherName: "", dateOfBirth: "31.02.2006", gender: "", currentAddress: "", permanentAddress: "" },
    portraitImage: Buffer.alloc(0),
  }));

  assert.equal(json.fullName, null);
  assert.equal(json.fatherName, null);
  assert.equal(json.dateOfBirth, null);
  assert.equal(json.gender, null);
  assert.equal(json.currentAddress, null);
  assert.equal(json.permanentAddress, null);
  assert.equal(json.portraitImage, null);
});
