import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const readJson = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));

const parseCsp = (policy) => {
  expect(typeof policy).toBe("string");
  const directives = new Map();
  for (const entry of policy.split(";")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const [name, ...sources] = trimmed.split(/\s+/);
    const key = name.toLowerCase();
    expect(directives.has(key), `duplicate CSP directive: ${key}`).toBe(false);
    directives.set(key, new Set(sources));
  }
  return directives;
};

it("pins Windows CSP to the base policy minus frame-src", () => {
  const base = parseCsp(
    readJson("../../src-tauri/tauri.conf.json").app?.security?.csp,
  );
  const windows = parseCsp(
    readJson("../../src-tauri/tauri.windows.conf.json").app?.security?.csp,
  );

  expect(base.get("frame-src")).toEqual(
    new Set(["'self'", "https://block.github.io/buzz/embed/"]),
  );
  expect(windows.has("frame-src")).toBe(false);

  base.delete("frame-src");
  expect(windows).toEqual(base);
});
