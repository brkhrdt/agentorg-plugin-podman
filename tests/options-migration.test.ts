import { expect, test } from "vitest";
import { podmanServerSettings, startupConfig } from "../src/config.ts";
import { DEFAULT_OPTIONS, legacyRuntimeSnapshot, tokenizeOptions, type RuntimeOptionsSnapshot } from "../src/options.ts";

test("legacy runtime snapshots keep historical hardening across missing execution-environment and runtime shapes", () => {
  const defaultsChangedSinceUpgrade: RuntimeOptionsSnapshot = { network: "none", containerUid: 1000, containerGid: 1000, env: [], options: "" };
  // Legacy agent with no executionEnvironment used inherited runtime; legacy root has none.
  expect(legacyRuntimeSnapshot(undefined, defaultsChangedSinceUpgrade)).toMatchObject({ options: DEFAULT_OPTIONS, network: "none" });
  // An existing container assignment with runtime but no options also gets the historical value.
  expect(legacyRuntimeSnapshot({ network: "pasta", containerUid: 1001, containerGid: 1001, env: [] }, defaultsChangedSinceUpgrade).options).toBe(DEFAULT_OPTIONS);
  // A frozen prior snapshot ignores today's global value; explicit empty survives too.
  expect(legacyRuntimeSnapshot({ network: "pasta", containerUid: 1001, containerGid: 1001, env: [], options: "--custom=old" }, defaultsChangedSinceUpgrade).options).toBe("--custom=old");
  expect(legacyRuntimeSnapshot({ network: "pasta", containerUid: 1001, containerGid: 1001, env: [], options: "" }, defaultsChangedSinceUpgrade).options).toBe("");
});

test("settings migration supplies legacy hardening but preserves an explicit empty named option string", () => {
  const definition = podmanServerSettings(startupConfig({}));
  const migrated = definition.migrate!({ containers: [{ id: "old", options: "" }, { id: "older" }] }, 4) as any;
  expect(migrated.containers[0].options).toBe("");
  expect(migrated.containers[1].options).toBe(DEFAULT_OPTIONS);
  expect(tokenizeOptions(migrated.containers[0].options)).toEqual([]);
});
