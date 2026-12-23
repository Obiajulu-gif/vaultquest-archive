import { describe, expect, it } from "vitest";
import { normalizeText, parseBoundedInteger } from "./boundaryInputs.js";

const malformed: unknown[] = [
  undefined,
  null,
  "",
  "not-a-number",
  "1.5",
  "NaN",
  NaN,
  Infinity,
  -Infinity,
  {},
  [],
  [5],
  true,
  Number.MAX_SAFE_INTEGER + 1,
  "1e309",
];

describe("malformed boundary inputs (fuzz-style)", () => {
  it.each(malformed)("parseBoundedInteger never escapes bounds for %p", (raw) => {
    const value = parseBoundedInteger(raw, { min: 1, max: 100, fallback: 25 });
    expect(Number.isInteger(value)).toBe(true);
    expect(value).toBeGreaterThanOrEqual(1);
    expect(value).toBeLessThanOrEqual(100);
  });

  it.each(malformed)("normalizeText always returns a bounded string for %p", (raw) => {
    const value = normalizeText(raw, 8);
    expect(typeof value).toBe("string");
    expect(value.length).toBeLessThanOrEqual(8);
    expect(value).not.toMatch(/[\u0000-\u001f\u007f]/);
  });

  it("clamps valid inputs within range", () => {
    expect(parseBoundedInteger("50", { min: 1, max: 100, fallback: 25 })).toBe(50);
    expect(parseBoundedInteger(500, { min: 1, max: 100, fallback: 25 })).toBe(100);
    expect(parseBoundedInteger(-5, { min: 1, max: 100, fallback: 25 })).toBe(1);
  });

  it("strips control characters from long text", () => {
    expect(normalizeText("abc\u0000def\u001fghi", 6)).toBe("abcdef");
  });
});
