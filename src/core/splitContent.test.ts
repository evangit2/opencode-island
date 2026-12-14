import { describe, expect, test } from "bun:test";
import { splitContent } from "./splitContent";

describe("splitContent", () => {
  test("short content returns single chunk", () => {
    expect(splitContent("Hello", 10)).toEqual(["Hello"]);
  });

  test("empty content returns single empty string", () => {
    expect(splitContent("", 10)).toEqual([""]);
  });

  test("content longer than maxLength is split", () => {
    const result = splitContent("abcdefghijklmno", 5);
    expect(result).toEqual(["abcde", "fghij", "klmno"]);
  });

  test("grapheme clusters are not split", () => {
    const family = "👨‍👩‍👧‍👦"; // 7 code points, 1 grapheme cluster
    const text = `a${family}b${family}c`;
    const result = splitContent(text, 4);
    expect(result).toEqual(["a", family, "b", family, "c"]);
  });

  test("content exactly at maxLength is single chunk", () => {
    expect(splitContent("12345", 5)).toEqual(["12345"]);
  });

  test("splits at word boundary, never mid-word", () => {
    const result = splitContent("alpha beta gamma delta", 12);
    expect(result).toEqual(["alpha beta", "gamma delta"]);
    for (const c of result) expect(c.length).toBeLessThanOrEqual(12);
  });

  test("prefers paragraph breaks over word breaks", () => {
    const result = splitContent("para one here\n\npara two here", 20);
    expect(result).toEqual(["para one here", "para two here"]);
  });

  test("prefers sentence ends over mid-sentence spaces", () => {
    const result = splitContent("First sentence. Second one here", 20);
    expect(result).toEqual(["First sentence.", "Second one here"]);
  });

  test("long unbroken token still hard-cuts", () => {
    const input = "aaa bbbbbbbbbbbbbbb ccc";
    const result = splitContent(input, 8);
    expect(result[0]).toBe("aaa");
    expect(result[result.length - 1]).toBe("ccc");
    for (const c of result) expect(Array.from(c).length).toBeLessThanOrEqual(8);
    expect(result.join("")).toBe(input.replace(/ /g, ""));
  });
});
