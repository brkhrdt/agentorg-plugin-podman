import { describe, expect, it } from "vitest";
import { tokenizeOptions } from "../src/options.ts";

describe("Podman run options tokenizer", () => {
  it("handles shell-style quoting, empty words, repetition and no expansion", () => {
    expect(tokenizeOptions(`--label='name=a b' --env "JSON={\\"a\\":1}" '$HOME' --repeat --repeat`)).toEqual(["--label=name=a b", "--env", 'JSON={"a":1}', "$HOME", "--repeat", "--repeat"]);
    expect(tokenizeOptions(`--flag="x y" --label ""`)).toEqual(["--flag=x y", "--label", ""]);
    expect(tokenizeOptions("\\; \\\u0024HOME 'a|b' \"x&y\" --privileged --unknown=ok")).toEqual([";", "$HOME", "a|b", "x&y", "--privileged", "--unknown=ok"]);
    expect(tokenizeOptions("  \t ")).toEqual([]);
  });
  it("rejects shell execution and malformed/bounded input", () => {
    for (const value of ["x;touch bad", "$(touch bad)", "`touch bad`", "a|b", "x>y", "'unfinished", '"unfinished', "tail\\", "--", "a\nb", "\u001b[31m"]) expect(() => tokenizeOptions(value)).toThrow();
    expect(() => tokenizeOptions("x".repeat(32769))).toThrow();
    expect(() => tokenizeOptions("a ".repeat(257))).toThrow();
    expect(() => tokenizeOptions("x".repeat(8193))).toThrow();
  });
});
