import { describe, expect, it } from "vitest";
import { validateContentType } from "../src/services/contentTypeAllowlist.js";

// #1227 - strict content allow-list.

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d]);
const HTML = new TextEncoder().encode("<html><script>");

describe("content type allow-list (#1227)", () => {
  it("normal: exact types pass and parameters are ignored", () => {
    expect(validateContentType("application/json")).toEqual({ allowed: true, mediaType: "application/json" });
    expect(validateContentType("Application/JSON; charset=utf-8")).toMatchObject({ allowed: true, mediaType: "application/json" });
  });

  it("failure: unlisted, malformed and multi-type headers are rejected with stable codes", () => {
    expect(validateContentType("text/html")).toMatchObject({ allowed: false, code: "NOT_ALLOWED" });
    expect(validateContentType("application/*")).toMatchObject({ allowed: false, code: "MALFORMED" });
    expect(validateContentType("")).toMatchObject({ allowed: false, code: "MALFORMED" });
    expect(validateContentType("text/plain, text/html")).toMatchObject({ allowed: false, code: "MULTIPLE_TYPES" });
  });

  it("retry: a corrected header passes and the check is deterministic", () => {
    expect(validateContentType("text/html").allowed).toBe(false);
    expect(validateContentType("text/plain")).toEqual(validateContentType("text/plain"));
    expect(validateContentType("text/plain").allowed).toBe(true);
  });

  it("authorization: only trusted senders may use the extra types", () => {
    expect(validateContentType("application/pdf")).toMatchObject({ allowed: false, code: "NOT_ALLOWED" });
    expect(validateContentType("application/pdf", { trusted: true })).toMatchObject({ allowed: true });
  });

  it("edge: a declared image that is really markup is rejected", () => {
    expect(validateContentType("image/png", { head: PNG }).allowed).toBe(true);
    expect(validateContentType("image/png", { head: HTML })).toMatchObject({ allowed: false, code: "CONTENT_MISMATCH" });
  });

  it("edge: types without magic bytes ignore the sniff, and +suffix types are not guessed", () => {
    expect(validateContentType("application/json", { head: HTML }).allowed).toBe(true);
    expect(validateContentType("application/vnd.api+json")).toMatchObject({ allowed: false, code: "NOT_ALLOWED" });
  });
});
