import { z } from "zod";

export const DEFAULT_OPTIONS = "--cap-drop=ALL --security-opt=no-new-privileges";
export const optionsSchema = z.string().max(32768).refine(value => { try { tokenizeOptions(value); return true; } catch { return false; } }, "Invalid Podman run options");

/** Preserve the historical launch policy when upgrading agents with no snapshot. */
export type RuntimeOptionsSnapshot = {
  network: "pasta" | "slirp4netns" | "none";
  containerUid: number;
  containerGid: number;
  env?: string[];
  options?: string;
};

export function legacyRuntimeSnapshot(runtime: RuntimeOptionsSnapshot | undefined, fallback: RuntimeOptionsSnapshot): RuntimeOptionsSnapshot & { options: string } {
  const snapshot = runtime ?? fallback;
  return { ...snapshot, options: runtime?.options ?? DEFAULT_OPTIONS };
}

/** Parse a bounded, non-expanding shell-like word list. Never invokes a shell. */
export function tokenizeOptions(input: string): string[] {
  if (Buffer.byteLength(input, "utf8") > 32768 || /[\0\r\n\x1b\x7f-\x9f]/u.test(input)) throw new Error("Invalid Podman run options text");
  const out: string[] = []; let word = "", started = false, quote = "", escaped = false;
  const finish = () => { if (started) { if (Buffer.byteLength(word, "utf8") > 8192) throw new Error("Podman option token too long"); out.push(word); if (out.length > 256) throw new Error("Too many Podman option tokens"); word = ""; started = false; } };
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!;
    if (escaped) { word += c; started = true; escaped = false; continue; }
    if (quote === "'") { if (c === "'") quote = ""; else word += c; started = true; continue; }
    if (quote === '"') { if (c === '"') { quote = ""; started = true; } else if (c === "\\" && ['"', "\\", "$", "`"].includes(input[i + 1] ?? "")) { escaped = true; } else { word += c; started = true; } continue; }
    if (c === "\\") { escaped = true; started = true; continue; }
    if (c === "'" || c === '"') { quote = c; started = true; continue; }
    if (/[ \t]/.test(c)) { finish(); continue; }
    if ([";", "|", "&", "<", ">", "`"].includes(c) || (c === "$" && input[i + 1] === "(")) throw new Error("Podman options only; shell execution is unsupported");
    word += c; started = true;
  }
  if (escaped || quote) throw new Error("Unterminated quote or escape in Podman options"); finish();
  if (out.includes("--")) throw new Error("Standalone -- is not allowed in Podman options");
  return out;
}
