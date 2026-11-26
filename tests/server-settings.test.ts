import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OrganizationServer } from "../../agentorg/src/server.ts";
import { OrganizationClient } from "agent-organization/client";
import type { AgentRecord, Operation, ServerEvent } from "agent-organization/types";
import type { ServerPlugin, ServerSettingsView } from "agent-organization/plugin";
import { createPodmanPlugin, type PodmanPluginOptions } from "../src/index.ts";
import { RpcClient } from "../src/rpc.ts";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const fn of cleanups.splice(0)) await fn(); });
async function fixture(startTimeoutMs = 3000) {
  const dir = mkdtempSync(join(tmpdir(), "podman-server-settings-"));
  const workspace = join(dir, "workspace"); mkdirSync(workspace);
  const log = join(dir, "commands.jsonl"), alternateLog = join(dir, "alternate.jsonl");
  writeFileSync(log, ""); writeFileSync(alternateLog, "");
  const volumeFile = join(dir, "volumes.json"), imageFile = join(dir, "images.json");
  writeFileSync(imageFile, JSON.stringify({
    'test:v1': 'a'.repeat(64), 'test:v2': 'b'.repeat(64), 'test:v3': 'c'.repeat(64), 'test:v4': 'd'.repeat(64),
    'explicit:v1': 'e'.repeat(64), 'custom:v3': 'f'.repeat(64), 'operator:v3': '1'.repeat(64), 'operator:v4': '2'.repeat(64),
  }));
  const records = Object.fromEntries(["pi", "extra", "rogue"].map(name => {
    const mountpoint = join(dir, name); mkdirSync(mountpoint);
    return [name, { Name: name, Driver: "local", Options: {}, CreatedAt: "2026-01-01", Mountpoint: mountpoint }];
  }));
  writeFileSync(volumeFile, JSON.stringify(records));
  function executable(name: string, log: string) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\nexport FAKE_PODMAN_VOLUMES='${volumeFile}'\nexport FAKE_PODMAN_IMAGES='${imageFile}'\nexport FAKE_PODMAN_LOG='${log}'\nexec '${process.execPath}' '${join(dirname(fileURLToPath(import.meta.url)), "fixtures/podman.mjs")}' "$@"\n`);
    chmodSync(path, 0o700); return path;
  }
  const podman = executable("podman", log), alternate = executable("alternate-podman", alternateLog);
  const mcpCommands: string[] = [];
  const harness: ServerPlugin = { apiVersion: 1, name: "fixture", setup(host) {
    host.registerHarness({ name: "fixture", launch(context) {
      const mcp = context.mcpServers[0]!;
      if (!('command' in mcp)) throw new Error('Expected stdio MCP helper');
      mcpCommands.push(mcp.command);
      return { command: "fixture", args: [], cwd: context.agent.settings.cwd,
        env: { ORG_PI_CONFIG: "legacy-config", PUBLIC_CONFIG: "new-config", HOST_SECRET: "not-public" } };
    } });
  } };
  let server: OrganizationServer, client: OrganizationClient;
  const defaults: PodmanPluginOptions = { podmanExecutable: podman, defaultImage: "test:v1" };
  const start = async (options: PodmanPluginOptions = {}) => {
    server = await OrganizationServer.start({ dataDir: join(dir, "data"), socketPath: join(dir, "data/server.sock"), recover: false,
      plugins: [harness, createPodmanPlugin({ ...defaults, ...options })], limits: { startTimeoutMs, stopTimeoutMs: 1000, killTimeoutMs: 100 } });
    client = await OrganizationClient.connect(server.organization.socketPath);
  };
  const commands = (file = log): string[][] => readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
  const runs = (file = log) => commands(file).filter(args => args[0] === "run");
  const group = () => client.request<ServerSettingsView>("organization.settings.get", { namespace: "podman" });
  const mutate = async (method: string, params: unknown) => client.wait(await client.request<Operation>(method, params));
  const create = (parentId: string | null = null, image?: string) => mutate("agent.create", { parentId, settings: { harness: "fixture", cwd: workspace, extensions: { podman: { ...(image && { image }), readWriteDirs: [workspace] } } } });
  await start();
  cleanups.push(async () => { client.close(); await server.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, workspace, imageFile, log, alternateLog, podman, alternate, commands, runs, mcpCommands, group, mutate, create,
    get client() { return client; }, get server() { return server; },
    async update(patch: Record<string, unknown> = {}, reset: string[] = []) {
      return client.request<ServerSettingsView>("organization.settings.update", { namespace: "podman", expectedRevision: (await group()).revision, patch, reset });
    },
    async restart(options: PodmanPluginOptions = {}) { client.close(); await server.close(); await start(options); },
  };
}
const bootstrap = (run: string[]) => JSON.parse(run[run.indexOf("--entrypoint") + 3]!);

test('volume destinations are independently scoped to Default and named configurations', async () => {
  const f = await fixture();
  const volumes = JSON.parse(readFileSync(join(f.dir, 'volumes.json'), 'utf8'));
  const mountpoint = volumes.pi.Mountpoint;
  writeFileSync(join(mountpoint, 'sentinel'), 'unchanged');
  const originalIdentity = statSync(mountpoint, { bigint: true });
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/legacy/.pi' });

  const initial = await f.group();
  const defaults = initial.fields.find(field => field.key === 'containers')!.itemDefaults!;
  const profile = (id: string, name: string, destination: string) => ({ ...defaults, id, name, image: 'test:v1',
    cwd: f.workspace, readWriteDirs: [f.workspace], readOnlyVolumes: ['pi'], readWriteVolumes: [], volumeDestinations: { pi: destination } });
  const scopedContract = {
    readWriteDirs: [f.workspace], readOnlyVolumes: ['pi'],
    defaultVolumeDestinations: { pi: '/home/pi/.pi' },
    containers: [profile('a', 'A', '/home/podman/.pi'), profile('b', 'B', '/home/fixture/.pi')],
  };
  const saved = await f.update(scopedContract);
  expect(saved.values.volumeRegistrations).toEqual({ pi: { destination: '/home/legacy/.pi', readOnly: false } });
  const profileChoices = await f.client.request<any>('podman.choices.volumes.ro', {});
  const globalChoices = await f.client.request<any>('podman.choices.volumes.defaults.ro', {});
  expect(profileChoices.choices.find((choice: any) => choice.value === 'pi')).not.toHaveProperty('edit');
  expect(globalChoices.choices.find((choice: any) => choice.value === 'pi').edit.endpoint).toBe('podman.volume.update');

  const launch = async (id: string, name: string, parentId: string | null) => {
    const op = await f.mutate('agent.create', { parentId, settings: { harness: 'fixture', cwd: f.workspace,
      extensions: { podman: { profile: { id, name, revision: (await f.group()).revision } } } } });
    expect(op.status, JSON.stringify(op.error)).toBe('completed'); return (op.result as AgentRecord).id;
  };
  const root = await launch('default', 'Default', null);
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root })).settings.extensions?.podman).toMatchObject({ configVolumeDestinations: { pi: '/home/pi/.pi' } });
  const injected = await f.mutate('agent.modify', { agentId: root, settings: { extensions: { podman: { configVolumeDestinations: { pi: '/home/attacker/.pi' } } } } });
  expect(injected.error?.code).toBe('FORBIDDEN');
  await launch('a', 'A', root); await launch('b', 'B', root);
  const launchRuns = f.runs();
  expect(launchRuns.map(args => args.filter(arg => arg.startsWith('pi:/')))).toEqual([
    ['pi:/home/pi/.pi:ro,nocopy'], ['pi:/home/podman/.pi:ro,nocopy'], ['pi:/home/fixture/.pi:ro,nocopy'],
  ]);
  for (const [run, destination] of launchRuns.map((args, index) => [args, ['/home/pi/.pi', '/home/podman/.pi', '/home/fixture/.pi'][index]!] as const)) {
    const identity = bootstrap(run).volumes[0];
    expect(identity).toMatchObject({ path: destination, readOnly: true });
    expect(identity.dev).toBe(originalIdentity.dev.toString()); expect(identity.ino).toBe(originalIdentity.ino.toString());
  }
  const inherited = await f.create(root);
  expect(inherited.status).toBe('completed');
  expect((inherited.result as AgentRecord).settings.extensions?.podman).toMatchObject({ configVolumeDestinations: { pi: '/home/pi/.pi' } });
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:ro,nocopy');

  // Existing assignment retains its server-derived snapshot across unrelated catalog edits/restarts.
  const resetA = { ...profile('a', 'A', '/unused'), volumeDestinations: {} };
  await f.update({ defaultVolumeDestinations: { pi: '/home/pi/.pi' }, containers: [resetA, scopedContract.containers[1]] });
  expect((await f.mutate('agent.modify', { agentId: root, settings: { options: { thinking: 'high' } } })).status).toBe('completed');
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root })).settings.extensions?.podman).toMatchObject({ configVolumeDestinations: { pi: '/home/pi/.pi' } });
  expect((await f.mutate('agent.restart', { agentId: root })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:ro,nocopy');

  // Reselecting A after deleting its key uses the legacy registration, not Default's map.
  const aReset = await launch('a', 'A', root);
  expect(f.runs().at(-1)).toContain('pi:/home/legacy/.pi:ro,nocopy');
  // Removing a Default key resets only Default to the legacy registration.
  const reset = await f.update({ defaultVolumeDestinations: {}, containers: [resetA, scopedContract.containers[1]] });
  const defaultReset = await f.mutate('agent.create', { parentId: root, settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { profile: { id: 'default', name: 'Default', revision: reset.revision } } } } });
  expect(defaultReset.status, JSON.stringify(defaultReset.error)).toBe('completed');
  expect(f.runs().at(-1)).toContain('pi:/home/legacy/.pi:ro,nocopy');
  expect(aReset).toBeTruthy();

  // Safety checks precede no destructive operation: fake-engine volume identity and data remain stable.
  expect(statSync(mountpoint, { bigint: true }).dev).toBe(originalIdentity.dev);
  expect(statSync(mountpoint, { bigint: true }).ino).toBe(originalIdentity.ino);
  expect(readFileSync(join(mountpoint, 'sentinel'), 'utf8')).toBe('unchanged');
  const volumeCommands = f.commands().filter(args => args[0] === 'volume');
  expect(volumeCommands.length).toBeGreaterThan(0);
  expect(volumeCommands.every(args => ['inspect', 'ls'].includes(args[1]!))).toBe(true);
  expect(volumeCommands.some(args => args[1] === 'inspect' && args.includes('pi'))).toBe(true);
  expect(volumeCommands.some(args => args[1] === 'ls')).toBe(true);
}, 60_000);

test.each(['Named', 'Default'])('legacy preflight ignores %s profile destinations for ungranted volumes', async profileName => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/legacy/pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/legacy/extra' });
  const defaults = (await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!;
  const named = { ...defaults, id: `profile-${profileName.toLowerCase()}`, name: profileName, image: 'test:v1', readOnlyVolumes: ['extra'],
    volumeDestinations: { extra: '/home/named/pi/child' } };
  await f.update({ containers: [named] });
  expect((await f.client.request<any>('organization.snapshot')).agents).toHaveLength(0);
  const group = await f.group();
  await expect(f.client.request('podman.volume.update', { name: 'pi', destination: '/home/named/pi', expectedRevision: group.revision }))
    .resolves.toMatchObject({ name: 'pi', destination: '/home/named/pi' });
}, 20_000);

test('legacy destination preflight checks named-profile assignments even with no active agents', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/legacy/pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/legacy/extra' });
  const defaults = (await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!;
  const named = { ...defaults, id: 'named', name: 'Named', image: 'test:v1', readOnlyVolumes: ['pi', 'extra'],
    volumeDestinations: { extra: '/home/named/pi/child' } };
  await f.update({ readOnlyVolumes: ['pi', 'extra'], defaultVolumeDestinations: { pi: '/home/default/pi', extra: '/home/default/extra' }, containers: [named] });
  expect((await f.client.request<any>('organization.snapshot')).agents).toHaveLength(0);
  const group = await f.group();
  await expect(f.client.request('podman.volume.update', { name: 'pi', destination: '/home/named/pi', expectedRevision: group.revision }))
    .rejects.toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringContaining('live default volume extra') });
}, 20_000);

test('legacy destination edit preflight resolves trusted agent snapshots like launch validation', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/legacy/pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/legacy/extra' });
  const defaults = (await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!;
  const profile = (id: string, destinations: Record<string, string>) => ({ ...defaults, id, name: id, image: 'test:v1',
    cwd: f.workspace, readWriteDirs: [f.workspace], readOnlyVolumes: ['pi', 'extra'], readWriteVolumes: [], volumeDestinations: destinations });
  const scopedProfile = profile('scoped', { pi: '/home/scoped/pi', extra: '/home/scoped/extra' });
  const fallbackProfile = profile('fallback', {});
  await f.update({ containers: [scopedProfile] });
  const create = async (id: string, parentId: string | null) => f.mutate('agent.create', { parentId, settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { profile: { id, name: id, revision: (await f.group()).revision } } } } });
  const scoped = await create('scoped', null);
  expect(scoped.status, JSON.stringify(scoped.error)).toBe('completed');
  const editPi = async (destination: string) => f.client.request('podman.volume.update', {
    name: 'pi', destination, expectedRevision: (await f.group()).revision,
  });
  // Although this global fallback would collide with extra, the active agent's trusted scoped paths do not.
  await editPi('/home/legacy/extra');
  await editPi('/home/legacy/pi');
  await f.update({ containers: [scopedProfile, fallbackProfile] });
  const fallback = await create('fallback', (scoped.result as AgentRecord).id);
  expect(fallback.status, JSON.stringify(fallback.error)).toBe('completed');
  // The second agent resolves through the global fallback, so the same collision must now be rejected.
  await expect(editPi('/home/legacy/extra')).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
}, 30_000);

test("Podman declares public server fields; validation/auth are authoritative and reads/saves do not probe", async () => {
  const f = await fixture();
  const group = await f.group();
  expect(group.plugin).toBe("podman"); expect(group.version).toBe(7); expect(group.revision).toBe(0);
  expect(group.fields.map(field => field.key).sort()).toEqual(Object.keys(group.defaults).sort());
  expect(group.fields.filter(field => field.effect === "restart").map(field => field.key).sort())
    .toEqual(["volumes", "podmanExecutable", "mcpExecutable", "entrypointExecutable"].sort());
  expect(group.values).toEqual(group.defaults); expect(group.effective).toEqual(group.defaults);
  expect(group.defaults.defaultOptions).toBe('--cap-drop=ALL --security-opt=no-new-privileges');
  expect(group.fields.find(field => field.key === 'defaultOptions')?.editor).toBe('text');
  expect(group.fields.find(field => field.key === 'volumes')?.deprecated).toBe(true);
  expect(group.fields.find(field => field.key === 'defaultVolumeDestinations')?.editor).toBe('object-map');
  expect(group.fields.find(field => field.key === 'containers')?.itemFields?.find(field => field.key === 'volumeDestinations')?.editor).toBe('object-map');
  expect(group.fields.filter(field => !field.deprecated && /^(readOnly|readWrite)/.test(field.key)).map(field => field.key))
    .toEqual(['readOnlyDirs', 'readWriteDirs', 'readOnlyVolumes', 'readWriteVolumes']);
  expect(await f.client.request<any>('podman.defaults', {})).toEqual({ readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] });
  const snapshot: any = await f.client.request("organization.snapshot");
  expect(snapshot.capabilities.serverSettings.groups.find((g: any) => g.namespace === "podman").fields).toEqual(group.fields);
  expect(snapshot.capabilities.plugins.podman.serverSettingsNamespace).toBe("podman");
  expect(snapshot.capabilities.plugins.podman.directoryExtras).toBe(true);
  group.values.env = ["MUTATED"]; expect((await f.group()).values.env).not.toEqual(["MUTATED"]);
  const commandCount = f.commands().length;
  const invalid = [
    { defaultImage: "--option" }, { defaultImage: "two images" }, { defaultOptions: `--label='unterminated` }, { defaultOptions: 'run; touch /tmp/unsafe' }, { defaultOptions: '--' }, { containerUid: 0 }, { containerGid: 65536 }, { containerUid: 1.5 },
    { network: "host" }, { env: ["invalid=name"] }, { env: ["A", "A"] }, { env: [3] },
    { podmanExecutable: "-bad" }, { mcpExecutable: "x\0y" }, { entrypointExecutable: "" },
    { readOnlyDirs: ['/same'], readWriteDirs: ['/same'] }, { readOnlyDirs: [''] },
    { readOnlyVolumes: ['pi'], readWriteVolumes: ['pi'] }, { readWriteVolumes: ['--bad'] },
    { volumes: { pi: { destination: "relative" } } }, { volumes: { pi: { destination: "/home/pi/../pi" } } },
    { volumes: { pi: { destination: "/home/pi/.pi,ro=false" } } }, { volumes: { "--bad": { destination: "/home/pi/.pi" } } },
    { defaultVolumeDestinations: { pi: "relative" } }, { containers: [{ ...((await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!), id: 'bad', name: 'Bad', volumeDestinations: { pi: '/home/pi/../escape' } }] },
    { volumes: { pi: { destination: "/home/pi/.pi", readOnly: "false" } } },
    { volumes: { pi: { destination: "/home/pi/.pi", apiKey: "not-allowed" } } }, { env: { API_KEY: "not-allowed" } },
  ];
  for (const patch of invalid) await expect(f.update(patch)).rejects.toMatchObject({ code: "INVALID_PARAMS" });
  for (const patch of [
    { volumes: { pi: { destination: "/usr/local/bin" } } },
    { defaultVolumeDestinations: { pi: "/usr/local/bin" } },
    { mcpExecutable: "/home/pi/helpers/mcp", volumes: { pi: { destination: "/home/pi/helpers" } } },
  ]) await expect(f.update(patch)).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining("podman:") });
  expect((await f.group()).revision).toBe(0); expect(f.commands()).toHaveLength(commandCount);
  const root = (await f.create()).result as AgentRecord;
  for (const method of ["organization.settings.list", "organization.settings.get", "organization.settings.update"])
    await expect(f.server.organization.request(method, {}, { kind: "agent", id: root.id })).rejects.toMatchObject({ code: "FORBIDDEN" });
  const run = f.runs()[0]!;
  const relay = new RpcClient(run.find(arg => arg.startsWith("ORG_SOCKET="))!.slice("ORG_SOCKET=".length));
  try {
    await expect(relay.request("organization.settings.update", {})).rejects.toThrow("only MCP");
    const tools: any = await relay.request("mcp.list");
    expect(tools.tools.some((tool: any) => /settings/.test(tool.name))).toBe(false);
  } finally { relay.close(); }
  // This phase validates public configuration, not container capabilities/existence.
  const beforeSave = f.commands().length;
  expect((await f.update({ defaultImage: "locally-missing:latest" })).values.defaultImage).toBe("locally-missing:latest");
  expect(f.commands()).toHaveLength(beforeSave);
}, 15_000);

test("client volume registration is durable and restored to catalog after server restart", async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  expect((await f.group()).values).toHaveProperty('volumeRegistrations.pi.destination', '/home/pi/.pi');
  await f.restart();
  expect((await f.client.request<any>('podman.volumes', {})).volumes.find((v: any) => v.name === 'pi'))
    .toMatchObject({ destination: '/home/pi/.pi', readOnly: false });
}, 15_000);

test("retained volume grants fail closed after server restart loses their destination", async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], readWriteVolumes: ['pi'] } } } });
  expect(created.status).toBe('completed');
  const root = created.result as AgentRecord;
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:rw,nocopy');
  await f.restart();
  const runCount = f.runs().length;
  const restarted = await f.mutate('agent.restart', { agentId: root.id });
  expect(restarted.status, JSON.stringify(restarted.error ?? restarted)).toBe('completed');
  expect(f.runs()).toHaveLength(runCount + 1);
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:rw,nocopy');
}, 15_000);

test('volume destination edits persist with revision fencing and preflight active grants', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], readOnlyVolumes: ['pi'] } } } });
  expect(created.status).toBe('completed');
  const before = await f.group();
  await expect(f.client.request('podman.volume.update', { name: 'pi', destination: '/home/pi/stale', expectedRevision: before.revision - 1 })).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(f.client.request('podman.volume.update', { name: 'pi', destination: `${f.workspace}/nested`, expectedRevision: before.revision })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(f.update({ volumeRegistrations: { pi: { destination: '/home/pi/bypass', readOnly: false } } })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(((await f.group()).values.volumeRegistrations as any).pi.destination).toBe('/home/pi/.pi');
  const changed = await f.client.request<any>('podman.volume.update', { name: 'pi', destination: '/home/pi/.pi-new', expectedRevision: before.revision });
  expect(changed.destination).toBe('/home/pi/.pi-new');
  expect(((await f.group()).values.volumeRegistrations as any).pi.destination).toBe('/home/pi/.pi-new');
  const root = created.result as AgentRecord;
  await expect(f.server.organization.request('podman.volume.update', { name: 'pi', destination: '/home/pi/agent', expectedRevision: (await f.group()).revision }, { kind: 'agent', id: root.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await f.mutate('agent.restart', { agentId: root.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi-new:ro,nocopy');
  await f.restart();
  expect((await f.client.request<any>('podman.volumes', {})).volumes.find((v: any) => v.name === 'pi').destination).toBe('/home/pi/.pi-new');
}, 20_000);

test('failed settings persistence leaves the registration and effective catalog unchanged', async () => {
  const f = await fixture();
  const store = f.server.organization.store as any;
  const original = store.saveServerSettings.bind(store);
  store.saveServerSettings = (record: any) => {
    if (record.namespace === 'podman' && record.overrides.volumeRegistrations?.pi) throw new Error('injected settings persistence failure');
    return original(record);
  };
  try {
    await expect(f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' })).rejects.toThrow('injected settings persistence failure');
  } finally { store.saveServerSettings = original; }
  expect((await f.group()).values.volumeRegistrations).toEqual({});
  expect((await f.client.request<any>('podman.volumes', {})).volumes.find((v: any) => v.name === 'pi')?.destination).toBeUndefined();
  expect(f.runs()).toHaveLength(0);
}, 15_000);

test('concurrent edit and registration preserve both settings mappings without stale overwrite', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/one' });
  const revision = (await f.group()).revision;
  const peer = await OrganizationClient.connect(f.server.organization.socketPath);
  try {
    const outcomes = await Promise.allSettled([
      peer.request('podman.volume.update', { name: 'pi', destination: '/home/pi/edited', expectedRevision: revision }),
      f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' }),
    ]);
    const registrations = (await f.group()).values.volumeRegistrations as any;
    expect(registrations.extra.destination).toBe('/home/pi/extra');
    if (outcomes[0]?.status === 'rejected') expect(outcomes[0].reason).toMatchObject({ code: 'CONFLICT' });
    else expect(registrations.pi.destination).toBe('/home/pi/edited');
    if (registrations.pi.destination !== '/home/pi/edited') {
      const current = await f.group();
      await peer.request('podman.volume.update', { name: 'pi', destination: '/home/pi/edited', expectedRevision: current.revision });
    }
    expect(((await f.group()).values.volumeRegistrations as any).pi.destination).toBe('/home/pi/edited');
  } finally { peer.close(); }
}, 15_000);

test('multiple durable volume grants preserve each RO/RW mode through server restart', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/one' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/two' });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], readOnlyVolumes: ['pi'], readWriteVolumes: ['extra'] } } } });
  expect(created.status).toBe('completed');
  const root = created.result as AgentRecord;
  expect(f.runs().at(-1)).toContain('pi:/home/pi/one:ro,nocopy');
  expect(f.runs().at(-1)).toContain('extra:/home/pi/two:rw,nocopy');
  const revision = (await f.group()).revision;
  await expect(f.client.request('podman.volume.update', { name: 'pi', destination: '/home/pi/two/nested', expectedRevision: revision })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(f.client.request('podman.volume.update', { name: 'pi', destination: '/usr/local/bin/agentorg-podman-mcp', expectedRevision: revision })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(((await f.group()).values.volumeRegistrations as any).pi.destination).toBe('/home/pi/one');
  await f.restart();
  expect((await f.mutate('agent.restart', { agentId: root.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('pi:/home/pi/one:ro,nocopy');
  expect(f.runs().at(-1)).toContain('extra:/home/pi/two:rw,nocopy');
}, 20_000);

test("global run options replace built-ins wholesale and explicit empty adds no options", async () => {
  const f = await fixture(15_000);
  await f.update({ defaultOptions: `--log-driver=journald --label='global line'` });
  const firstOperation = await f.create();
  expect(firstOperation.status, JSON.stringify(firstOperation.error ?? firstOperation)).toBe('completed');
  const first = firstOperation.result as AgentRecord;
  const firstRun = f.runs().at(-1)!;
  expect(first.settings.extensions?.podman).toMatchObject({ runtime: { options: `--log-driver=journald --label='global line'` } });
  expect(firstRun).toContain('--log-driver=journald'); expect(firstRun).toContain('--label=global line');
  expect(firstRun).not.toContain('--cap-drop=ALL'); expect(firstRun).not.toContain('--security-opt=no-new-privileges');
  expect((await f.mutate('agent.remove', { agentId: first.id })).status).toBe('completed');
  await f.update({ defaultOptions: '' });
  const secondOperation = await f.create();
  expect(secondOperation.status, JSON.stringify(secondOperation.error ?? secondOperation)).toBe('completed');
  const second = secondOperation.result as AgentRecord;
  expect(second.settings.extensions?.podman).toMatchObject({ runtime: { options: '' } });
  const secondRun = f.runs().at(-1)!;
  expect(secondRun).not.toContain('--log-driver=journald'); expect(secondRun).not.toContain('--cap-drop=ALL');
  expect(secondRun).not.toContain('--security-opt=no-new-privileges');
}, 60_000);

test("server defaults do not retarget assigned containers; reset restores startup defaults", async () => {
  const f = await fixture();
  const root = (await f.create()).result as AgentRecord;
  const peer = await OrganizationClient.connect(f.server.organization.socketPath);
  const events: ServerEvent[] = []; peer.onEvent(event => { if (event.type === "organization.settings.changed") events.push(event); });
  await peer.request("subscribe", { types: ["organization.settings.changed"] });
  try {
    const saved = await f.update({ defaultImage: "test:v2", network: "none", containerUid: 2000, containerGid: 2001, env: ["PUBLIC_CONFIG"] });
    expect(saved.restartRequired).toEqual([]); expect(saved.effective).toEqual(saved.values);
    expect(await peer.request<ServerSettingsView>("organization.settings.get", { namespace: "podman" })).toEqual(saved);
    expect(f.runs()).toHaveLength(1);
    expect(await f.client.request<AgentRecord>("agent.get", { agentId: root.id })).toEqual(root);
    expect(bootstrap(f.runs()[0]!).env).toMatchObject({ ORG_PI_CONFIG: "legacy-config" });
    const child = await f.create(root.id); expect(child.status).toBe("completed");
    const run = f.runs().at(-1)!;
    // Existing root assignment is frozen; server defaults affect only explicit reselection/new root assignments.
    expect(run).toContain("test:v1"); expect(run[run.indexOf("--network") + 1]).toBe("pasta");
    expect(run).toContain("--userns=keep-id:uid=1000,gid=1000"); expect(run[run.indexOf("--user") + 1]).toBe("1000:1000");
    expect(bootstrap(run).env.PUBLIC_CONFIG).toBeUndefined();
    expect(bootstrap(run).env.ORG_PI_CONFIG).toBe("legacy-config"); expect(bootstrap(run).env.HOST_SECRET).toBeUndefined();
    expect((await f.create(root.id, "explicit:v1")).status).toBe("completed"); expect(f.runs().at(-1)).toContain("explicit:v1");
    const revision = saved.revision;
    await expect(peer.request("organization.settings.update", { namespace: "podman", expectedRevision: 0, patch: { network: "pasta" } })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await f.update({ network: "none" })).revision).toBe(revision); // No-op save.
    expect((await f.update({}, ["defaultImage", "network", "containerUid", "containerGid", "env"])).overridden).toEqual([]);
    expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed");
    const resetRun = f.runs().at(-1)!;
    expect(resetRun).toContain("test:v1"); expect(resetRun).toContain("--userns=keep-id:uid=1000,gid=1000");
    expect(resetRun[resetRun.indexOf("--network") + 1]).toBe("pasta");
    expect(bootstrap(resetRun).env.ORG_PI_CONFIG).toBe("legacy-config"); expect(bootstrap(resetRun).env.PUBLIC_CONFIG).toBeUndefined();
    expect(events).toHaveLength(2); expect(JSON.stringify(events)).not.toContain("test:v2");
  } finally { peer.close(); }
}, 15_000);

test('four grant defaults are durable and live for future launches without persisting implicit volume grants', async () => {
  const f = await fixture(), directory = join(f.dir, 'config'); mkdirSync(directory);
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  const defaults = { readOnlyDirs: [directory], readWriteDirs: [f.workspace], readOnlyVolumes: ['pi'], readWriteVolumes: ['extra'] };
  const group = await f.update(defaults); expect(group.restartRequired).toEqual([]); expect(group.effective).toMatchObject(defaults);
  expect(group.fields.find(field => field.key === 'containers')!.itemDefaultsFrom).toMatchObject(Object.fromEntries(Object.keys(defaults).map(key => [key, key])));
  const copy = await f.client.request<any>('podman.defaults', {}); copy.readOnlyVolumes.push('not-saved');
  expect(await f.client.request<any>('podman.defaults', {})).toEqual(defaults);
  // Operator defaults mount on future launches without becoming agent-persisted grants.
  const created = await f.create(); expect(created.status).toBe('completed');
  const root = created.result as AgentRecord;
  expect(root.settings.extensions?.podman).toMatchObject({ readOnlyDirs: [], readWriteDirs: [f.workspace], readOnlyVolumes: [], readWriteVolumes: [] });
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:ro,nocopy');
  const count = f.runs().length;
  await f.update({ readOnlyVolumes: [] }); expect(f.runs()).toHaveLength(count);
  expect(await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).toEqual(root);
  const restarted = await f.mutate('agent.restart', { agentId: root.id }); expect(restarted.status).toBe('completed');
  expect(f.runs().at(-1)).not.toContain('pi:/home/pi/.pi:ro,nocopy');
  await f.restart(); expect(await f.client.request<any>('podman.defaults', {})).toEqual({ ...defaults, readOnlyVolumes: [] });
  await f.update({}, Object.keys(defaults));
  expect(await f.client.request<any>('podman.defaults', {})).toEqual({ readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] });
}, 15_000);

test('operator live volume mode overrides an opposite named-profile snapshot', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  const profile = { id: 'read-only-profile', name: 'Read only', image: 'test:v1', options: '', network: 'none',
    containerUid: 1000, containerGid: 1000, env: [], cwd: '', readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: ['pi'], readWriteVolumes: [] };
  await f.update({ containers: [profile], readWriteVolumes: ['pi'] });
  const group = await f.group();
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { profile: { id: profile.id, name: profile.name, revision: group.revision }, readWriteDirs: [f.workspace] } } } });
  expect(created.status).toBe('completed');
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:rw,nocopy');
}, 15_000);

test('client modify validates live volume defaults without persisting or restarting them', async () => {
  const f = await fixture(); const directory = join(f.dir, 'config'); mkdirSync(directory);
  await f.client.request('podman.volume.configure', { name: 'pi', destination: directory });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], readOnlyDirs: [directory] } } } });
  expect(created.status).toBe('completed'); const root = created.result as AgentRecord;
  await f.update({ readOnlyVolumes: ['pi'] });
  const unchanged = await f.client.request<AgentRecord>('agent.get', { agentId: root.id });
  const runsBefore = f.runs().length;
  const rejected = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: { readWriteDirs: [f.workspace], readOnlyDirs: [directory] } } } });
  expect(rejected.status).toBe('failed'); expect(rejected.error?.code).toBe('INVALID_PARAMS');
  expect(await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).toEqual(unchanged);
  expect(f.runs()).toHaveLength(runsBefore);
  await f.update({ readOnlyVolumes: ['extra'] });
  const modified = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: { readWriteDirs: [f.workspace], readOnlyDirs: [directory] } } } });
  expect(modified.status).toBe('completed');
  expect(f.runs()).toHaveLength(runsBefore);
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman)
    .toMatchObject({ readOnlyVolumes: [], readWriteVolumes: [] });
}, 20_000);

test('removing a deleted directory grant without metadata prunes stale provenance', async () => {
  const f = await fixture();
  const extraDir = join(f.dir, 'deleted-extra'); mkdirSync(extraDir);
  const configDir = join(f.dir, 'config-mount'); mkdirSync(configDir);
  const defaults = (await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!;
  const profile: any = { ...defaults, id: 'profile-config', name: 'Configured', image: 'test:v1', options: '', cwd: '', readWriteDirs: [configDir] };
  const catalog = await f.update({ containers: [profile] });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace, extensions: { podman: {
    profile: { id: profile.id, name: profile.name, revision: catalog.revision }, image: profile.image,
    runtime: { network: profile.network, containerUid: profile.containerUid, containerGid: profile.containerGid, env: profile.env, options: profile.options },
    configGrants: { readOnlyDirs: [], readWriteDirs: [configDir], readOnlyVolumes: [], readWriteVolumes: [] },
    readOnlyDirs: [extraDir], readWriteDirs: [f.workspace], directoryExtras: { readOnlyDirs: [extraDir], readWriteDirs: [] },
  } } } });
  expect(created.status, JSON.stringify(created.error)).toBe('completed');
  const agent = created.result as AgentRecord;
  expect((await f.mutate('agent.stop', { agentId: agent.id })).status).toBe('completed');
  rmSync(extraDir, { recursive: true, force: true });
  const modified = await f.mutate('agent.modify', { agentId: agent.id, settings: { extensions: { podman: {
    readOnlyDirs: [], readWriteDirs: [f.workspace],
  } } } });
  expect(modified.status, JSON.stringify(modified.error)).toBe('completed');
  const saved = (await f.client.request<AgentRecord>('agent.get', { agentId: agent.id })).settings.extensions?.podman as any;
  expect(saved.readOnlyDirs).toEqual([]);
  expect(saved.readWriteDirs).toEqual([configDir, f.workspace].sort());
  expect(saved.directoryExtras).toEqual({ readOnlyDirs: [], readWriteDirs: [] });
  const beforeInvalidMetadata = await f.client.request<AgentRecord>('agent.get', { agentId: agent.id });
  const invalidMetadata = await f.mutate('agent.modify', { agentId: agent.id, settings: { extensions: { podman: {
    directoryExtras: { readOnlyDirs: [extraDir], readWriteDirs: [] },
  } } } });
  expect(invalidMetadata.status).toBe('failed');
  expect(invalidMetadata.error?.code).toBe('INVALID_PARAMS');
  const afterInvalidMetadata = await f.client.request<AgentRecord>('agent.get', { agentId: agent.id });
  expect(afterInvalidMetadata.revision).toBe(beforeInvalidMetadata.revision);
  expect(afterInvalidMetadata.settings).toEqual(beforeInvalidMetadata.settings);
  expect((await f.mutate('agent.restart', { agentId: agent.id })).status).toBe('completed');
  const mounts: string[] = [];
  const run = f.runs().at(-1)!;
  for (let i = 0; i < run.length - 1; i++) if (run[i] === '--mount') mounts.push(run[i + 1]!);
  expect(mounts.some(mount => mount.includes(extraDir))).toBe(false);
  expect(mounts.some(mount => mount.includes(f.workspace))).toBe(true);
  expect(mounts.some(mount => mount.includes(configDir))).toBe(true);
});

test('directoryExtras metadata round-trips but cannot create mounts without matching effective grants', async () => {
  const f = await fixture();
  const extraDir = join(f.dir, 'explicit-extra'); mkdirSync(extraDir);
  const hostDir = join(f.dir, 'host-transition-extra'); mkdirSync(hostDir);
  const defaults = (await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!;
  const profileB: any = { ...defaults, id: 'profile-b', name: 'Profile B', image: 'test:v1', options: '', cwd: '', readWriteDirs: [f.workspace] };
  const profileC: any = { ...profileB, id: 'profile-c', name: 'Profile C', readWriteDirs: [] };
  const catalogSave = await f.update({ containers: [profileB, profileC] });
  const configGrants = { readOnlyDirs: [], readWriteDirs: [f.workspace], readOnlyVolumes: [], readWriteVolumes: [] };
  const directoryExtras = { readOnlyDirs: [extraDir, hostDir], readWriteDirs: [f.workspace] };
  const runtime = (profile: typeof profileB) => ({ network: profile.network, containerUid: profile.containerUid, containerGid: profile.containerGid, env: profile.env, options: profile.options });
  const selection = (profile: typeof profileB, revision: number, extras = directoryExtras) => ({
    image: profile.image, imageInherited: false, profile: { id: profile.id, name: profile.name, revision }, runtime: runtime(profile),
    configGrants: profile.readWriteDirs.length ? configGrants : { readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] },
    readOnlyDirs: profile.id === profileB.id ? [extraDir, hostDir] : [], readWriteDirs: [f.workspace], directoryExtras: extras,
  });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: selection(profileB, catalogSave.revision) } } });
  expect(created.status, JSON.stringify(created.error)).toBe('completed');
  const root = created.result as AgentRecord;
  expect(f.runs()[0]!.some(argument => argument.includes(extraDir))).toBe(true); // normalized directory grant reached launch mounts
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman)
    .toMatchObject({ readWriteDirs: [f.workspace], directoryExtras });
  const wrongModeChild = await f.mutate('agent.create', { parentId: root.id, settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readOnlyDirs: [f.workspace], directoryExtras: { readOnlyDirs: [f.workspace], readWriteDirs: [] } } } } });
  expect(wrongModeChild.status, JSON.stringify(wrongModeChild.error)).toBe('completed');
  const wrongModeRecord = wrongModeChild.result as AgentRecord;
  const wrongModeSaved = (await f.client.request<AgentRecord>('agent.get', { agentId: wrongModeRecord.id })).settings.extensions?.podman as any;
  expect(wrongModeSaved.readOnlyDirs).not.toContain(f.workspace);
  expect(wrongModeSaved.readWriteDirs).toContain(f.workspace);
  expect(wrongModeSaved.directoryExtras).toEqual({ readOnlyDirs: [], readWriteDirs: [] });
  expect(f.runs().at(-1)!.some(argument => argument.includes(f.workspace))).toBe(true);
  const partialModify = await f.client.request<any>('podman.modify', { agentId: root.id, expectedRevision: root.revision, imageScope: 'node',
    settings: { extensions: { podman: { image: 'test:v3' } } } });
  expect(partialModify.errors).toEqual([]);
  let persisted = (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman as any;
  expect(persisted).toMatchObject({ readOnlyDirs: [extraDir, hostDir], readWriteDirs: [f.workspace], directoryExtras });
  const clearedRo = await f.client.request<any>('podman.modify', { agentId: root.id,
    expectedRevision: (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).revision, imageScope: 'node',
    settings: { extensions: { podman: { image: 'test:v2', readOnlyDirs: [hostDir] } } } });
  expect(clearedRo.errors).toEqual([]);
  persisted = (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman as any;
  const directoryExtrasAfterClear = { readOnlyDirs: [hostDir], readWriteDirs: [f.workspace] };
  expect(persisted).toMatchObject({ readOnlyDirs: [hostDir], readWriteDirs: [f.workspace], directoryExtras: directoryExtrasAfterClear });
  expect(persisted.readOnlyDirs).not.toContain(extraDir);
  const piDestination = join(f.dir, 'pi-destination'); mkdirSync(piDestination);
  await f.client.request('podman.volume.configure', { name: 'pi', destination: piDestination });
  const volumeOnly = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: {
    image: 'test:v2', configGrants, readOnlyDirs: [hostDir], readWriteDirs: [f.workspace], readWriteVolumes: ['pi'], directoryExtras: directoryExtrasAfterClear,
  } } } });
  expect(volumeOnly.status, JSON.stringify(volumeOnly.error)).toBe('completed');
  persisted = (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman as any;
  expect(persisted.directoryExtras).toEqual(directoryExtrasAfterClear);
  const removedMarker = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: {
    readOnlyDirs: [hostDir], readWriteDirs: [], readWriteVolumes: ['pi'],
  } } } });
  expect(removedMarker.status).toBe('completed');
  persisted = (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman as any;
  expect(persisted.readOnlyDirs).not.toContain(extraDir);
  expect(persisted.readOnlyDirs).toContain(hostDir);
  expect(persisted.readWriteDirs).toContain(f.workspace); // mandatory Profile B default remains effective
  expect(persisted.directoryExtras.readOnlyDirs).not.toContain(extraDir);
  expect(persisted.directoryExtras.readOnlyDirs).toContain(hostDir);
  expect(persisted.directoryExtras.readWriteDirs).not.toContain(f.workspace);
  const currentCatalog = await f.client.request<any>('podman.profiles', {});
  const { directoryExtras: _priorExtras, ...profileCSwitch } = selection(profileC, currentCatalog.revision);
  profileCSwitch.readOnlyDirs = [hostDir];
  const switched = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: profileCSwitch } } });
  expect(switched.status, JSON.stringify(switched.error)).toBe('completed');
  persisted = (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman as any;
  expect(persisted.profile.id).toBe(profileC.id);
  expect(persisted.directoryExtras.readWriteDirs).not.toContain(f.workspace);
  const canonicalChild = await f.mutate('agent.create', { parentId: root.id, settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], directoryExtras: { readOnlyDirs: [], readWriteDirs: ['.'] } } } } });
  expect(canonicalChild.status, JSON.stringify(canonicalChild.error)).toBe('completed');
  const canonicalChildRecord = canonicalChild.result as AgentRecord;
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: canonicalChildRecord.id })).settings.extensions?.podman)
    .toMatchObject({ directoryExtras: { readOnlyDirs: [], readWriteDirs: [f.workspace] } });
  expect((await f.mutate('agent.stop', { agentId: root.id })).status).toBe('completed');
  const toHost = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: { executionEnvironment: 'host' } } } });
  expect(toHost.status, JSON.stringify(toHost.error)).toBe('completed');
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman)
    .toMatchObject({ executionEnvironment: 'host' });
  const backToContainer = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman:
    selection(profileC, currentCatalog.revision, { readOnlyDirs: [], readWriteDirs: [] }) } } });
  expect(backToContainer.status, JSON.stringify(backToContainer.error)).toBe('completed');
  persisted = (await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman as any;
  expect(persisted.readOnlyDirs).not.toContain(hostDir);
  expect(persisted.directoryExtras).toEqual({ readOnlyDirs: [], readWriteDirs: [] });
  const malformed = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: {
    directoryExtras: { readOnlyDirs: 'not-an-array', readWriteDirs: [] }, readWriteDirs: [f.workspace],
  } } } });
  expect(malformed.status).toBe('failed'); expect(malformed.error?.code).toBe('INVALID_PARAMS');
  const metadataOnly = await f.mutate('agent.create', { parentId: root.id, settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], directoryExtras: { readOnlyDirs: [f.dir], readWriteDirs: [] } } } } });
  expect(metadataOnly.status).toBe('failed'); expect(metadataOnly.error?.code).toBe('INVALID_PARAMS');
  const childResult = await f.mutate('agent.create', { parentId: root.id, settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace] } } } });
  expect(childResult.status).toBe('completed');
  const child = childResult.result as AgentRecord;
  const childPodman = (await f.client.request<AgentRecord>('agent.get', { agentId: child.id })).settings.extensions?.podman as any;
  expect(childPodman.readOnlyDirs).not.toContain(extraDir);
  expect(childPodman.directoryExtras?.readOnlyDirs ?? []).not.toContain(extraDir);
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman)
    .toMatchObject({ readWriteDirs: [f.workspace], directoryExtras: { readOnlyDirs: [], readWriteDirs: [] } });
}, 20_000);

test('registration preflight uses live registered mapping instead of pending restart-only mapping', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  const pending = await f.update({ readOnlyVolumes: ['pi', 'extra'],
    volumes: { pi: { destination: '/home/pi/pi-after-restart', readOnly: false } } });
  expect(pending.restartRequired).toContain('volumes');
  const before = await f.group();
  await expect(f.client.request('podman.volume.update', { name: 'extra', destination: '/home/pi/.pi/nested', expectedRevision: before.revision }))
    .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(((await f.group()).values.volumeRegistrations as any).extra.destination).toBe('/home/pi/extra');
}, 15_000);

test('registration edits preflight destinations against live defaults without active agents', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  await f.update({ readOnlyVolumes: ['pi'] });
  const before = await f.group();
  await expect(f.client.request('podman.volume.update', { name: 'extra', destination: '/home/pi/.pi/nested', expectedRevision: before.revision }))
    .rejects.toMatchObject({ code: 'INVALID_PARAMS', message: expect.stringContaining('live default volume pi') });
}, 15_000);

test('live volume defaults are enforced on root and descendants without persisting implicit grants', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  await f.client.request('podman.volume.configure', { name: 'rogue', destination: '/home/pi/rogue' });
  await f.update({ readOnlyVolumes: ['pi'], readWriteVolumes: ['extra'] });
  const profiles = await f.client.request<any>('podman.profiles', {});
  expect(profiles.profiles[0]).toMatchObject({ id: 'default', readOnlyVolumes: [], readWriteVolumes: [] });
  const rootCreate = await f.create(); expect(rootCreate.status).toBe('completed');
  const root = rootCreate.result as AgentRecord;
  const makeRpc = (agent: AgentRecord) => {
    const run = f.runs().find(args => args.includes(`ORG_AGENT_ID=${agent.id}`))!;
    return new RpcClient(run.find(arg => arg.startsWith('ORG_SOCKET='))!.slice('ORG_SOCKET='.length));
  };
  const createSubagent = async (rpc: RpcClient, readWriteVolumes: string[] = []) => {
    const response: any = await rpc.request('mcp.call', { name: 'create_subagent', arguments: {
      settings: { harness: 'fixture', cwd: f.workspace }, readWriteDirs: [f.workspace], ...(readWriteVolumes.length && { readWriteVolumes }),
    } });
    return f.client.wait(JSON.parse(response.content[0].text));
  };
  const rootRpc = makeRpc(root);
  let child: AgentRecord, grandchild: AgentRecord;
  try {
    // The RO default is not delegation authority for an RW extra request.
    const denied = await createSubagent(rootRpc, ['pi']); expect(denied.error?.code).toBe('FORBIDDEN');
    const childCreate = await createSubagent(rootRpc); expect(childCreate.status).toBe('completed');
    child = childCreate.result as AgentRecord;
  } finally { rootRpc.close(); }
  const childRpc = makeRpc(child!);
  try {
    const runCount = f.runs().length;
    const unauthorized = await createSubagent(childRpc, ['rogue']);
    expect(unauthorized.error?.code).toBe('FORBIDDEN'); expect(f.runs()).toHaveLength(runCount);
    const grandchildCreate = await createSubagent(childRpc); expect(grandchildCreate.status).toBe('completed');
    grandchild = grandchildCreate.result as AgentRecord;
  } finally { childRpc.close(); }
  for (const agent of [root, child!, grandchild!]) {
    const run = f.runs().find(args => args.includes(`ORG_AGENT_ID=${agent.id}`))!;
    expect(run).toContain('pi:/home/pi/.pi:ro,nocopy');
    expect(run).toContain('extra:/home/pi/extra:rw,nocopy');
    expect(run.some(arg => arg.includes('rogue:/home/pi/rogue'))).toBe(false);
    const record = await f.client.request<AgentRecord>('agent.get', { agentId: agent.id });
    const podman = record.settings.extensions?.podman as Record<string, unknown>;
    expect(podman.readOnlyVolumes).toEqual([]);
    expect(podman.readWriteVolumes).toEqual([]);
    expect(Object.hasOwn(podman, 'serverVolumeBaseline')).toBe(false);
  }
  expect(f.runs().every(run => !run.some(arg => arg.includes('ORG_VOLUME_DEFAULTS')))).toBe(true);
  const beforeRemoval = f.runs().length;
  await f.update({ readOnlyVolumes: [], readWriteVolumes: [] });
  expect(f.runs()).toHaveLength(beforeRemoval);
  expect((await f.mutate('agent.restart', { agentId: child!.id })).status).toBe('completed');
  const afterRemoval = f.runs().at(-1)!;
  expect(afterRemoval.some(arg => arg.includes('pi:/home/pi/.pi'))).toBe(false);
  const childAfter = await f.client.request<AgentRecord>('agent.get', { agentId: child!.id });
  const childPodman = childAfter.settings.extensions?.podman as Record<string, unknown>;
  expect(childPodman.readOnlyVolumes).toEqual([]); expect(childPodman.readWriteVolumes).toEqual([]);
}, 60_000);

 test('trusted explicit volume extras survive removal of an identical live default', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  await f.update({ readWriteVolumes: ['extra'] });
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], readWriteVolumes: ['extra'] } } } });
  expect(created.status).toBe('completed'); const agent = created.result as AgentRecord;
  expect(f.runs().at(-1)).toContain('extra:/home/pi/extra:rw,nocopy');
  await f.update({ readWriteVolumes: [] });
  expect(f.runs()).toHaveLength(1);
  expect((await f.mutate('agent.restart', { agentId: agent.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('extra:/home/pi/extra:rw,nocopy');
  const persisted = await f.client.request<AgentRecord>('agent.get', { agentId: agent.id });
  expect((persisted.settings.extensions?.podman as any).readWriteVolumes).toEqual(['extra']);
}, 15_000);

test('live RW defaults do not supply delegation authority to persisted RO callers', async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'extra', destination: '/home/pi/extra' });
  const rootOp = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { readWriteDirs: [f.workspace], readOnlyVolumes: ['extra'] } } } });
  expect(rootOp.status).toBe('completed'); const root = rootOp.result as AgentRecord;
  const relay = (agent: AgentRecord) => {
    const run = f.runs().find(args => args.includes(`ORG_AGENT_ID=${agent.id}`))!;
    return new RpcClient(run.find(arg => arg.startsWith('ORG_SOCKET='))!.slice('ORG_SOCKET='.length));
  };
  const call = async (rpc: RpcClient, name: string, args: unknown) => {
    const response: any = await rpc.request('mcp.call', { name, arguments: args });
    return f.client.wait(JSON.parse(response.content[0].text));
  };
  const rootRpc = relay(root); let child: AgentRecord;
  try {
    const childOp = await call(rootRpc, 'create_subagent', { settings: { harness: 'fixture', cwd: f.workspace },
      readWriteDirs: [f.workspace], readOnlyVolumes: ['extra'] });
    expect(childOp.status).toBe('completed'); child = childOp.result as AgentRecord;
  } finally { rootRpc.close(); }
  const childRpc = relay(child!); let grandchild: AgentRecord;
  try {
    const grandchildOp = await call(childRpc, 'create_subagent', { settings: { harness: 'fixture', cwd: f.workspace },
      readWriteDirs: [f.workspace], readOnlyVolumes: ['extra'] });
    expect(grandchildOp.status).toBe('completed'); grandchild = grandchildOp.result as AgentRecord;
  } finally { childRpc.close(); }
  await f.update({ readWriteVolumes: ['extra'] });
  const mutateRpc = relay(child!);
  try {
    const denied = await call(mutateRpc, 'modify_subagent', { agentId: grandchild!.id, readWriteVolumes: ['extra'] });
    expect(denied.error?.code).toBe('FORBIDDEN');
  } finally { mutateRpc.close(); }
  await f.update({ readWriteVolumes: [] });
  const persisted = await f.client.request<AgentRecord>('agent.get', { agentId: grandchild!.id });
  expect((persisted.settings.extensions?.podman as any).readOnlyVolumes).toEqual(['extra']);
  expect((persisted.settings.extensions?.podman as any).readWriteVolumes).toEqual([]);
}, 20_000);

test("restart-only paths and volume defaults persist over module defaults and stay effective until reopening", async () => {
  const f = await fixture();
  const root = (await f.create()).result as AgentRecord;
  const pending = await f.update({ defaultImage: "test:v2", podmanExecutable: f.alternate, mcpExecutable: "/opt/agentorg/mcp", entrypointExecutable: "/opt/agentorg/gate",
    volumes: { pi: { destination: "/home/pi/.pi", readOnly: true }, extra: { destination: "/home/pi/.extra" } } });
  expect(pending.restartRequired.sort()).toEqual(["podmanExecutable", "mcpExecutable", "entrypointExecutable", "volumes"].sort());
  expect((pending.values.volumes as any).extra.readOnly).toBe(false); // Normalized before persistence.
  expect(pending.effective.volumes).toEqual({}); expect(pending.effective.podmanExecutable).toBe(f.podman);
  expect((await f.client.request<any>("podman.volumes", {})).volumes.find((v: any) => v.name === "pi").destination).toBeUndefined();
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed");
  expect(f.runs().at(-1)).toContain("test:v1"); expect(f.runs().at(-1)![f.runs().at(-1)!.indexOf("--entrypoint") + 1]).toBe("/usr/local/bin/agentorg-podman-exec");
  expect(f.mcpCommands.at(-1)).toBe("/usr/local/bin/agentorg-podman-mcp"); expect(f.commands(f.alternateLog)).toEqual([]);
  await f.restart({ defaultImage: "operator:v3" });
  const reopened = await f.group();
  expect(reopened.revision).toBe(pending.revision); expect(reopened.restartRequired).toEqual([]);
  expect(reopened.effective).toEqual(reopened.values); expect(reopened.values.defaultImage).toBe("test:v2"); expect(reopened.defaults.defaultImage).toBe("operator:v3");
  expect(f.commands(f.alternateLog)[0]![0]).toBe("info");
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed");
  const run = f.runs(f.alternateLog).at(-1)!;
  expect(run).toContain("test:v1"); expect(run[run.indexOf("--entrypoint") + 1]).toBe("/opt/agentorg/gate"); expect(f.mcpCommands.at(-1)).toBe("/opt/agentorg/mcp");
  const granted = await f.mutate("agent.modify", { agentId: root.id, settings: { extensions: { podman: { readWriteDirs: [f.workspace], readOnlyVolumes: ["pi"] } } } });
  expect(granted.status).toBe("completed"); expect(f.runs(f.alternateLog).at(-1)).toContain("pi:/home/pi/.pi:ro,nocopy");
  await f.update({ volumes: { pi: { destination: "/home/pi/.pi", readOnly: true } } }, ["defaultImage", "podmanExecutable", "mcpExecutable", "entrypointExecutable"]);
  await f.restart({ defaultImage: "operator:v3" });
  const choices = (await f.client.request<any>("podman.volumes", {})).volumes;
  expect(choices.find((v: any) => v.name === "pi")).toMatchObject({ destination: "/home/pi/.pi", readOnly: true });
  expect(choices.find((v: any) => v.name === "extra").destination).toBeUndefined();
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed"); expect(f.runs().at(-1)).toContain("test:v1");
  const escalation = await f.mutate("agent.modify", { agentId: root.id, settings: { extensions: { podman: { readWriteDirs: [f.workspace], readWriteVolumes: ["pi"] } } } });
  expect(escalation.error?.message).toContain("only read-only");
  expect([...f.commands(), ...f.commands(f.alternateLog)].some(args => args[0] === "volume" && args[1] === "rm")).toBe(false);
  // Reset removes the override durably, not a copy of the previous module default.
  await f.restart({ defaultImage: "operator:v4" }); expect((await f.group()).values.defaultImage).toBe("operator:v4");
}, 25_000);

test("named configurations validate local images, persist, and snapshot runtime/grants into agents independently of later catalog edits", async () => {
  const f = await fixture();
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  const defaults = (await f.group()).fields.find(field => field.key === 'containers')!.itemDefaults!;
  const profile = { ...defaults, id: 'coding', name: 'Coding', image: 'test:v1', options: `--cap-add=CHOWN --label='safe value'`, network: 'none', containerUid: 2200, containerGid: 2201,
    cwd: f.workspace, env: defaults.env as string[], readWriteDirs: [f.workspace], readOnlyVolumes: ['pi'] };
  const before = (await f.group()).revision;
  await expect(f.update({ containers: [{ ...profile, image: 'missing:latest' }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect((await f.group()).revision).toBe(before);
  await expect(f.update({ containers: [{ ...profile, env: { TOKEN: 'not-allowed' } }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(f.update({ containers: [profile, profile] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(f.update({ containers: [{ ...profile, id: 'default' }] })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  const saved = await f.update({ containers: [profile] });
  const catalog = await f.client.request<any>('podman.profiles', {});
  expect(catalog.revision).toBe(saved.revision);
  expect(catalog.profiles).toEqual([{ id: 'default', name: 'Default', image: 'test:v1', options: '--cap-drop=ALL --security-opt=no-new-privileges', network: 'pasta', containerUid: 1000, containerGid: 1000,
    env: ['ORG_PI_CONFIG', 'ORG_PI_MCP_SERVERS', 'ORG_PI_EXTENSION', 'AGENTORG_SKILL_FILES'], cwd: '', readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [], volumeDestinations: {} }, profile]);
  const createFrom = (parentId: string | null, selected: typeof profile, revision: number) => f.mutate('agent.create', { parentId,
    settings: { harness: 'fixture', cwd: f.workspace, extensions: { podman: {
      image: selected.image, readWriteDirs: [f.workspace], profile: { id: selected.id, name: selected.name, revision },
      runtime: { network: selected.network, containerUid: selected.containerUid, containerGid: selected.containerGid, env: selected.env },
    } } } });
  const creation = await createFrom(null, profile, saved.revision); expect(creation.status).toBe('completed');
  const root = creation.result as AgentRecord;
  expect(root.settings.extensions?.podman).toMatchObject({ image: 'test:v1', imageInherited: false, runtime: { options: profile.options } });
  expect(f.runs()[0]).toContain('test:v1'); expect(f.runs()[0]).toContain('--userns=keep-id:uid=2200,gid=2201');
  expect(f.runs()[0]).toContain('--cap-add=CHOWN'); expect(f.runs()[0]).toContain('--label=safe value');
  expect(f.runs()[0]).not.toContain('--cap-drop=ALL'); expect(f.runs()[0]).not.toContain('--security-opt=no-new-privileges');
  expect(f.runs()[0]![f.runs()[0]!.indexOf('--network') + 1]).toBe('none');
  const changed = { ...profile, image: 'test:v2', options: '', network: 'pasta', containerUid: 3300, containerGid: 3301 };
  const updated = await f.update({ containers: [changed] });
  expect(await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).toEqual(root);
  expect((await createFrom(root.id, profile, saved.revision)).error?.code).toBe('CONFLICT');
  const emptyOptionsSelection = await createFrom(root.id, changed, updated.revision);
  expect(emptyOptionsSelection.status).toBe('completed');
  expect((emptyOptionsSelection.result as AgentRecord).settings.extensions?.podman).toMatchObject({ runtime: { options: '' } });
  expect(f.runs().at(-1)).toContain('test:v2'); expect(f.runs().at(-1)).toContain('--userns=keep-id:uid=3300,gid=3301');
  expect(f.runs().at(-1)).not.toContain('--cap-add=CHOWN');
  expect(f.runs().at(-1)).not.toContain('--cap-drop=ALL');
  expect(f.runs().at(-1)).not.toContain('--security-opt=no-new-privileges');
  const rawOverride = await f.mutate('agent.modify', { agentId: root.id, settings: { extensions: { podman: { runtime: { ...((root.settings.extensions?.podman as any).runtime), options: '--privileged' } } } } });
  expect(rawOverride.error?.code).toBe('FORBIDDEN');
  await f.update({ containers: [] });
  expect((await f.mutate('agent.restart', { agentId: root.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('test:v1'); expect(f.runs().at(-1)).toContain('--userns=keep-id:uid=2200,gid=2201');
  expect(f.runs().at(-1)).toContain('--cap-add=CHOWN'); expect(f.runs().at(-1)).toContain('--label=safe value');
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman).toMatchObject({ runtime: { options: profile.options } });
  // Children inherit the selected container's configured mounts and frozen options even without requesting them.
  const inheritedChild = await f.create(root.id);
  expect(inheritedChild.status).toBe('completed');
  expect((inheritedChild.result as AgentRecord).settings.extensions?.podman).toMatchObject({ runtime: { options: profile.options } });
  expect(f.runs().at(-1)).toContain('--userns=keep-id:uid=2200,gid=2201');
  expect(f.runs().at(-1)).toContain('--cap-add=CHOWN'); expect(f.runs().at(-1)).toContain('--label=safe value');
  expect(f.runs().at(-1)).toContain('pi:/home/pi/.pi:ro,nocopy');
  for (const method of ['podman.profiles', 'podman.choices.images', 'podman.choices.volumes.ro', 'podman.choices.volumes.defaults', 'podman.defaults'])
    await expect(f.server.organization.request(method, {}, { kind: 'agent', id: root.id })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  await f.restart(); expect((await f.group()).values.containers).toEqual([]);
}, 25_000);

test.each([1, 2, 3, 4, 5, 6])('version-%i settings migrate additively without losing operator overrides', async version => {
  const f = await fixture();
  const policy = { extra: { destination: '/home/pi/extra', readOnly: false } };
  const profile = { id: 'migration-profile', name: 'Migration', image: 'test:v1', options: '--label=migrated-profile', network: 'none',
    containerUid: 1200, containerGid: 1201, env: [], cwd: '', readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [], volumeDestinations: {} };
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  await f.update({ network: 'none', defaultOptions: '--label=migrated-default', containers: [profile], volumes: policy });
  const selected = await f.group();
  const created = await f.mutate('agent.create', { settings: { harness: 'fixture', cwd: f.workspace,
    extensions: { podman: { profile: { id: profile.id, name: profile.name, revision: selected.revision }, readWriteDirs: [f.workspace] } } } });
  expect(created.status, JSON.stringify(created.error ?? created)).toBe('completed');
  const root = created.result as AgentRecord;
  expect(root.settings.extensions?.podman).toMatchObject({ runtime: { options: '--label=migrated-profile' } });
  const record = f.server.organization.store.serverSettings('podman')!;
  const oldRecord = structuredClone(record) as any;
  if (version === 6) {
    delete oldRecord.overrides.defaultVolumeDestinations;
    oldRecord.overrides.containers = oldRecord.overrides.containers.map((item: any) => { const { volumeDestinations: _removed, ...legacy } = item; return legacy; });
  }
  f.server.organization.store.saveServerSettings({ ...oldRecord, version });
  const startupDestinations = version === 6 ? { pi: '/home/startup/.pi' } : {};
  await f.restart({ defaultVolumeDestinations: startupDestinations });
  const migrated = await f.group();
  expect(migrated.version).toBe(7); expect(migrated.revision).toBe(record.revision + 1);
  expect(migrated.values.network).toBe('none'); expect(migrated.values.defaultOptions).toBe('--label=migrated-default');
  expect(migrated.values.containers).toEqual([profile]); expect(migrated.values.defaultVolumeDestinations).toEqual(startupDestinations); expect(migrated.values.volumes).toEqual(policy);
  expect(await f.client.request<any>('podman.defaults', {})).toEqual({ readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] });
  expect((await f.client.request<any>('podman.volumes', {})).volumes.find((v: any) => v.name === 'pi').destination).toBe('/home/pi/.pi');
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman).toMatchObject({ runtime: { options: '--label=migrated-profile' } });
  expect((await f.mutate('agent.restart', { agentId: root.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('--label=migrated-profile');
}, 15_000);

test("missing image references fail at launch without pulling or creating an image", async () => {
  const f = await fixture();
  const failed = await f.create(null, 'missing:v1');
  expect(failed.status).toBe('failed');
  expect(f.runs().at(-1)).toContain('--pull=never');
  expect(f.runs().at(-1)).toContain('missing:v1');
  expect(f.commands().some(args => args[0] === 'pull' || args[0] === 'image' && args[1] === 'build')).toBe(false);
}, 15_000);

test("same-tag rebuilds preserve references and launch the current local image", async () => {
  const f = await fixture();
  const created = await f.create(null, 'test:v1'); expect(created.status).toBe('completed');
  const root = created.result as AgentRecord;
  expect(f.runs().at(-1)).toContain('test:v1');
  writeFileSync(f.imageFile, JSON.stringify({ 'test:v1': '9'.repeat(64), 'test:v2': 'b'.repeat(64) }));
  expect((await f.mutate('agent.restart', { agentId: root.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('test:v1');
  expect(f.runs().at(-1)).not.toContain('9'.repeat(64));
  await f.restart();
  expect((await f.mutate('agent.restart', { agentId: root.id })).status).toBe('completed');
  expect(f.runs().at(-1)).toContain('test:v1');
  expect((await f.client.request<AgentRecord>('agent.get', { agentId: root.id })).settings.extensions?.podman).toMatchObject({ image: 'test:v1' });
}, 15_000);

test("option catalogs contain public local image tags and exact eligible volume/network choices", async () => {
  const f = await fixture();
  const images = await f.client.request<any>('podman.choices.images', {});
  expect(images.choices.map((choice: any) => choice.value)).toEqual(['alias:v1', 'custom:v3', 'explicit:v1', 'operator:v3', 'operator:v4', 'test:v1', 'test:v2', 'test:v3', 'test:v4']);
  expect(JSON.stringify(images)).not.toContain('DO-NOT-EXPOSE');
  expect(JSON.stringify(images)).not.toContain('9999999999999999');
  const defaultOptions = await f.client.request<any>('podman.choices.volumes.defaults', {});
  expect(defaultOptions.choices.find((v: any) => v.value === 'pi')).toEqual({ value: 'pi', label: 'pi → (choose container destination)', defaults: { destination: '', readOnly: false, description: '' } });
  expect(JSON.stringify(defaultOptions)).not.toContain(f.dir);
  expect((await f.group()).values.volumes).toEqual({}); // Discovery never writes defaults or registrations.
  await f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/.pi' });
  expect((await f.client.request<any>('podman.choices.volumes.defaults', {})).choices.find((v: any) => v.value === 'pi').defaults.destination).toBe('/home/pi/.pi');
  const volumes = await f.client.request<any>('podman.choices.volumes.ro', {});
  expect(volumes.choices.find((v: any) => v.value === 'pi').label).toBe('pi → /home/pi/.pi · fallback');
  expect(JSON.stringify(volumes)).not.toContain(f.dir);
  const network = (await f.group()).fields.find(field => field.key === 'network')!;
  expect(network.choices).toEqual(['slirp4netns', 'pasta', 'none']);
}, 15_000);

test("image-scope orchestration preserves frozen descendant assignments", async () => {
  const f = await fixture();
  const root = (await f.create()).result as AgentRecord;
  await f.update({ defaultImage: "test:v2" });
  const child = (await f.create(root.id)).result as AgentRecord;
  expect(f.runs().at(-1)).toContain("test:v1");
  const result = await f.client.request<{ errors: unknown[] }>("podman.modify", {
    agentId: root.id, expectedRevision: root.revision, imageScope: "node",
    settings: { extensions: { podman: { ...root.settings.extensions?.podman as object, image: "custom:v3" } } },
  });
  expect(result.errors).toEqual([]);
  expect((await f.client.request<AgentRecord>("agent.get", { agentId: child.id })).settings.extensions?.podman).toMatchObject({ image: "test:v1", imageInherited: false });
  expect(f.runs().at(-1)).toContain("custom:v3");
}, 15_000);

test("operator volume policy takes precedence while client registrations remain durable", async () => {
  const f = await fixture();
  await f.client.request("podman.volume.configure", { name: "pi", destination: "/home/pi/.pi" });
  await f.update({ volumes: { pi: { destination: "/home/pi/.pi" } } }); await f.restart();
  await expect(f.client.request('podman.volume.configure', { name: 'pi', destination: '/home/pi/other' })).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect((await f.client.request<any>('podman.volumes', {})).volumes.find((v: any) => v.name === 'pi').locked).toContain('operator');
  const root = (await f.create()).result as AgentRecord;
  expect((await f.mutate("agent.modify", { agentId: root.id, settings: { extensions: { podman: { readWriteDirs: [f.workspace], readOnlyVolumes: ["pi"] } } } })).status).toBe("completed");
  await f.update({ volumes: { pi: { destination: "/home/pi/redirected" } } });
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed"); // Effective policy still unchanged.
  await f.restart();
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed");
  expect(f.runs().at(-1)).toContain("pi:/home/pi/redirected:ro,nocopy");
  await f.restart();
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed");
  expect(f.runs().at(-1)).toContain("pi:/home/pi/redirected:ro,nocopy");
  await f.update({}, ["volumes"]); await f.restart();
  expect((await f.mutate("agent.restart", { agentId: root.id })).status).toBe("completed");
  expect(f.runs().at(-1)).toContain("pi:/home/pi/.pi:ro,nocopy");
}, 60_000);
