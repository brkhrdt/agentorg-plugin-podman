import { execFile } from "node:child_process";
import { isDeepStrictEqual, promisify } from "node:util";
import { createHash } from "node:crypto";
import { access, mkdir, realpath, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { AgentRecord, Caller, Operation, Settings } from "agent-organization/types";
import type { LaunchContext, LaunchSpec, PluginHost, ServerPlugin } from "agent-organization/plugin";
import { ApiError, bindMount, canonicalFuturePath, contains, directory, hostPath, normalize, parseSettings, permission, protect, requireDelegation, requireVolumeDelegation, roots, volumeNames, volumePermission, withConfiguredGrants } from "./policy.ts";
import { createRelay } from "./relay.ts";
import { mountIdentity } from "./mounts.ts";
import { resolveVolumeMapping, Volumes, validateVolumeDestination, volumeNameSchema } from "./volumes.ts";
import { grantDefaults, podmanServerSettings, startupConfig, validateConfig, type PodmanConfig, type PodmanPluginOptions } from "./config.ts";
import { configuredGrants, effectiveImage, effectiveRuntime } from "./inheritance.ts";
import { legacyRuntimeSnapshot, tokenizeOptions } from "./options.ts";
export { effectiveImage } from "./inheritance.ts";

const exec = promisify(execFile);
export type { PodmanPluginOptions } from "./config.ts";
export type ImageScope = "node" | "inherited" | "all";
export { containerSettingsSchema as podmanSettingsSchema, type ContainerSettings as PodmanSettings } from "./policy.ts";

export function imageDescendants(agentId: string, agents: Readonly<AgentRecord>[], scope: ImageScope): Readonly<AgentRecord>[] {
  if (scope === "node") return [];
  const result: Readonly<AgentRecord>[] = [];
  function visit(id: string) {
    for (const child of agents.filter(a => !a.removedAt && a.parentId === id)) {
      if (scope === "inherited" && !parseSettings(child.settings.extensions?.podman).imageInherited) continue;
      result.push(child); visit(child.id);
    }
  }
  visit(agentId);
  return result;
}

export function createPodmanPlugin(options: PodmanPluginOptions = {}): ServerPlugin {
  const defaults = startupConfig(options);
  return { apiVersion: 1, name: "podman", setup(host: PluginHost) {
    host.registerServerSettings({ ...podmanServerSettings(defaults), async validateChange(next, previous, caller) {
      const nextConfig = validateConfig(next), previousConfig = validateConfig(previous);
      // Resolve paths exactly as launch validation does: startup operator policy,
      // trusted assignment snapshot, then the global legacy registration fallback.
      const volumeMapping = (name: string, assignments: Record<string, string> = {}) =>
        resolveVolumeMapping(name, config.volumes, nextConfig.volumeRegistrations, assignments);
      const changedVolumes = [...new Set([...Object.keys(nextConfig.volumeRegistrations), ...Object.keys(previousConfig.volumeRegistrations)])]
        .filter(name => !isDeepStrictEqual(nextConfig.volumeRegistrations[name], previousConfig.volumeRegistrations[name]));
      if (changedVolumes.length) {
        if (caller?.kind !== 'server' || caller.id !== 'podman')
          throw new ApiError("FORBIDDEN", "Change volume destinations through the client-only Podman volume registration/edit endpoints");
        for (const name of changedVolumes) {
          if (Object.hasOwn(config.volumes, name)) throw new ApiError("FORBIDDEN", `Operator volume policy cannot be overridden: ${name}`);
          const newMapping = nextConfig.volumeRegistrations[name];
          if (newMapping) {
            const defaultVolumes = [...nextConfig.readOnlyVolumes, ...nextConfig.readWriteVolumes];
            const baselineProfiles = [
              { isDefault: true, name: 'Default', assignments: nextConfig.defaultVolumeDestinations, volumes: defaultVolumes },
              ...nextConfig.containers.map(profile => ({ isDefault: false, name: profile.name, assignments: profile.volumeDestinations,
                volumes: [...defaultVolumes, ...profile.readOnlyVolumes, ...profile.readWriteVolumes] })),
            ];
            for (const baseline of baselineProfiles) {
              const baselineNames = new Set(baseline.volumes);
              if (!baseline.isDefault && !baselineNames.has(name)) continue;
              const candidate = volumeMapping(name, baseline.assignments) ?? newMapping;
              for (const baselineName of baselineNames) {
                if (baselineName === name) continue;
                const baselineMapping = volumeMapping(baselineName, baseline.assignments);
                if (baselineMapping && (contains(baselineMapping.destination, candidate.destination) || contains(candidate.destination, baselineMapping.destination)))
                  throw new ApiError("INVALID_PARAMS", `Volume destination conflicts with live default volume ${baselineName} in ${baseline.name} configuration`);
              }
            }
          }
          const registration = nextConfig.volumeRegistrations[name];
          if (!registration) continue;
          validateVolumeDestination(registration.destination, [...protectedPaths, config.mcpExecutable, config.entrypointExecutable]);
          const agents = await snapshot();
          for (const agent of agents.filter(a => !a.removedAt)) {
            const own = parseSettings(agent.settings.extensions?.podman);
            const mapping = volumeMapping(name, own.configVolumeDestinations);
            if (!mapping) continue;
            validateVolumeDestination(mapping.destination, [...protectedPaths, config.mcpExecutable, config.entrypointExecutable]);
            const grants = withConfiguredGrants(own, configuredGrants(agent, agents) ?? parseSettings({}));
            const defaultVolumes = { readOnlyVolumes: nextConfig.readOnlyVolumes, readWriteVolumes: nextConfig.readWriteVolumes };
            const effectiveGrants = { ...grants,
              readOnlyVolumes: [...new Set([...grants.readOnlyVolumes, ...defaultVolumes.readOnlyVolumes])],
              readWriteVolumes: [...new Set([...grants.readWriteVolumes, ...defaultVolumes.readWriteVolumes])],
            };
            if (!volumeNames(effectiveGrants).includes(name)) continue;
            if (roots(effectiveGrants).some(path => contains(path, mapping.destination) || contains(mapping.destination, path)))
              throw new ApiError("INVALID_PARAMS", `Volume destination conflicts with a directory grant for agent ${agent.id}`);
            for (const other of volumeNames(effectiveGrants).filter(other => other !== name)) {
              const otherMapping = volumeMapping(other, own.configVolumeDestinations);
              if (otherMapping && (contains(otherMapping.destination, mapping.destination) || contains(mapping.destination, otherMapping.destination)))
                throw new ApiError("INVALID_PARAMS", `Volume destination conflicts with another granted volume for agent ${agent.id}`);
            }
          }
        }
      }
      if (isDeepStrictEqual(next.containers, previous.containers)) return;
      const profiles = validateConfig(next).containers;
      const images = [...new Set(profiles.map(profile => profile.image))];
      if (!images.length) return;
      try {
        const ids = (await command(["image", "inspect", "--format={{.Id}}", ...images])).split("\n").filter(Boolean);
        if (ids.length !== images.length || ids.some(id => !/^(sha256:)?[a-f0-9]{64}$/i.test(id))) throw new Error("Missing images");
      } catch { throw new ApiError("INVALID_PARAMS", "Container configurations require locally available images; no images are pulled"); }
    } });
    const currentConfig = () => validateConfig(host.serverSettings("podman"));
    // Restart-only control paths and volume policy are fixed for this server lifetime.
    const config = currentConfig();
    const launchConfigs = new WeakMap<LaunchContext, PodmanConfig>();
    const serverCaller = { kind: "server", id: "podman" } as const;
    const owner = createHash("sha256").update(resolve(host.dataDir)).digest("hex").slice(0, 20);
    const label = `org.agentorg.podman.owner=${owner}`;
    let podmanExecutable = config.podmanExecutable;
    let protectedPaths = [resolve(host.dataDir), join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "containers")];
    if (process.env.XDG_RUNTIME_DIR) protectedPaths.push(resolve(process.env.XDG_RUNTIME_DIR));
    for (const name of ["CONTAINERS_CONF", "CONTAINERS_STORAGE_CONF"]) if (process.env[name]) protectedPaths.push(resolve(process.env[name]!));
    const resources = new Map<string, { agentId: string; name: string; relay: Awaited<ReturnType<typeof createRelay>> }>();
    const launches = new WeakMap<LaunchContext, LaunchSpec>();
    const cleanupJobs = new Map<string, Promise<void>>();
    const command = async (args: string[]) => {
      try { return (await exec(podmanExecutable, args, { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: process.env })).stdout.trim(); }
      catch (error) {
        const failure = error as Error & { stderr?: string; code?: string | number };
        const stderr = failure.stderr?.trim();
        throw new Error(`Podman ${args[0]} failed${failure.code ? ` (${failure.code})` : ""}: ${stderr || failure.message}`, { cause: error });
      }
    };
    const volumes = new Volumes(config.volumes, command, () => currentConfig().volumeRegistrations, async (name, mapping, expectedRevision) => {
      for (let attempt = 0; attempt < 4; attempt++) {
        const group = await host.request("organization.settings.get", { namespace: "podman" }, serverCaller) as { revision: number; values: PodmanConfig };
        if (expectedRevision !== undefined && group.revision !== expectedRevision) throw new ApiError("CONFLICT", "Podman settings changed; refresh volume destinations before editing");
        const registrations = { ...group.values.volumeRegistrations, [name]: mapping };
        try {
          await host.request("organization.settings.update", { namespace: "podman", expectedRevision: group.revision, patch: { volumeRegistrations: registrations } }, serverCaller);
          return;
        } catch (error) {
          if ((error as { code?: string }).code !== "CONFLICT" || attempt === 3) throw error;
        }
      }
      throw new ApiError("CONFLICT", "Podman settings changed repeatedly; retry volume registration");
    });
    const volumeProtectedPaths = () => [...protectedPaths, config.mcpExecutable, config.entrypointExecutable];
    async function snapshot() { return (await host.request("organization.snapshot", {}, serverCaller) as { agents: AgentRecord[] }).agents; }
    function cleanup(key: string): Promise<void> {
      const pending = cleanupJobs.get(key);
      if (pending) return pending;
      const resource = resources.get(key);
      if (!resource) return Promise.resolve();
      const work = (async () => {
        await resource.relay.close();
        // An exited podman CLI does not imply that conmon/the container has exited.
        await command(["rm", "--force", "--ignore", resource.name]);
        resources.delete(key);
        protectedPaths = protectedPaths.filter(path => path !== dirname(resource.relay.path));
      })().finally(() => cleanupJobs.delete(key));
      cleanupJobs.set(key, work);
      return work;
    }
    host.registerSettings({ namespace: "podman", validate: parseSettings, migrate(settings, context) {
      const extensions = settings.extensions as Record<string, unknown> | undefined;
      const current = parseSettings(extensions?.podman);
      if (current.executionEnvironment) {
        if (current.executionEnvironment !== "container" || current.runtime?.options !== undefined) return settings;
        return { ...settings, extensions: { ...extensions, podman: { ...current, runtime: legacyRuntimeSnapshot(current.runtime, { network: config.network, containerUid: config.containerUid, containerGid: config.containerGid, env: config.env }) } } };
      }
      // Freeze every legacy agent's effective container selection before any root can switch environments.
      const agent = context?.agent;
      const agents = context?.agents;
      const runtime = agent && agents ? effectiveRuntime(agent, agents) : undefined;
      const configured = agent && agents ? configuredGrants(agent, agents) : undefined;
      const container = {
        ...current,
        executionEnvironment: "container" as const,
        image: agent && agents ? effectiveImage(agent, agents, config.defaultImage) : current.image ?? config.defaultImage,
        imageInherited: !current.image,
        runtime: legacyRuntimeSnapshot(runtime, { network: config.network, containerUid: config.containerUid, containerGid: config.containerGid, env: config.env }),
        configGrants: configured ?? { readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] },
      };
      return { ...settings, extensions: { ...extensions, podman: container } };
    }, ui: { fields: [
      { key: "readOnlyDirs", label: "Read-only grants", editor: "directories" },
      { key: "readWriteDirs", label: "Read/write grants", editor: "directories" },
      { key: "readOnlyVolumes", label: "Read-only volumes", editor: "list" },
      { key: "readWriteVolumes", label: "Read/write volumes", editor: "list" },
    ] } });
    host.registerCapability("podman", {
      settingsNamespace: "podman", serverSettingsNamespace: "podman",
      // Legacy startup hint only; mutable defaults are authoritative in server settings.
      defaultImage: config.defaultImage,
      endpoints: { modify: "podman.modify", volumes: "podman.volumes", configureVolume: "podman.volume.configure", updateVolume: "podman.volume.update", profiles: "podman.profiles", images: "podman.choices.images", defaults: "podman.defaults" }, imageScopes: ["node", "inherited", "all"],
      readOnlyDirs: true, readWriteDirs: true, readOnlyVolumes: true, readWriteVolumes: true, directoryExtras: true, isolatedContainers: true, hostExecution: { rootsOnly: true, defaultForNewRoot: true }, modelDiscovery: false,
    });
    host.onInitialize(async () => {
      if (process.getuid?.() === 0) throw new Error("Podman plugin requires a non-root server user");
      const candidates = config.podmanExecutable.includes("/") ? [resolve(config.podmanExecutable)] : (process.env.PATH ?? "").split(delimiter).map(p => resolve(p, config.podmanExecutable));
      let executable: string | undefined;
      for (const path of candidates) {
        try { await access(path, constants.X_OK); if ((await stat(path)).isFile()) { executable = await realpath(path); break; } } catch {}
      }
      if (!executable) throw new Error(`Podman executable not found: ${config.podmanExecutable}`);
      podmanExecutable = executable; protectedPaths.push(executable);
      const info = JSON.parse(await command(["info", "--format=json"]));
      if (info.host?.security?.rootless !== true) throw new Error("Podman plugin requires rootless Podman");
      for (const path of [info.store?.graphRoot, info.store?.runRoot, info.store?.volumePath, info.store?.configFile])
        if (typeof path === "string") protectedPaths.push(resolve(path));
      // Preserve lexical aliases too: granting their parents could let an agent
      // redirect a host control/config symlink before the next Podman invocation.
      protectedPaths = [...new Set([...protectedPaths, ...await Promise.all(protectedPaths.map(canonicalFuturePath))])];
      // Recover after a host crash before core starts any agent. Never adopt orphan containers.
      const names = (await command(["ps", "--all", "--filter", `label=${label}`, "--format", "{{.Names}}"])).split("\n").filter(Boolean);
      if (names.length) await command(["rm", "--force", "--ignore", ...names]);
    });
    const canonicalDirectoryExtras = async (extras: NonNullable<ReturnType<typeof parseSettings>['directoryExtras']>, base: string) => {
      const canonical = async (paths: string[]) => [...new Set(await Promise.all(paths.map(path => canonicalFuturePath(hostPath(path, base)))))].sort();
      return { readOnlyDirs: await canonical(extras.readOnlyDirs), readWriteDirs: await canonical(extras.readWriteDirs) };
    };
    async function normalized(settings: Settings, agent: Readonly<AgentRecord>, launch = false, liveConfig?: PodmanConfig): Promise<Settings> {
      const rawSelection = parseSettings(settings.extensions?.podman);
      const explicitContainerIntent = !!(rawSelection.profile || rawSelection.runtime || rawSelection.image || rawSelection.configGrants || rawSelection.readOnlyDirs.length || rawSelection.readWriteDirs.length || rawSelection.readOnlyVolumes.length || rawSelection.readWriteVolumes.length);
      const selection = rawSelection.executionEnvironment ? rawSelection : { ...rawSelection, executionEnvironment: agent.parentId === null && !explicitContainerIntent ? "host" as const : "container" as const };
      if (selection.executionEnvironment === "host") {
        if (agent.parentId !== null) throw new ApiError("FORBIDDEN", "Host execution is only available to root agents");
        return { ...settings, extensions: { ...settings.extensions, podman: { executionEnvironment: "host" } } };
      }
      const agents = await snapshot();
      const parent = agents.find(a => a.id === agent.parentId);
      const base = parent?.settings.cwd ?? process.cwd();
      if (!settings.cwd) throw new ApiError("INVALID_PARAMS", "Container agents require an explicit cwd covered by a directory mount");
      const cwd = await directory(hostPath(settings.cwd, base));
      let value = parseSettings(settings.extensions?.podman);
      if (!launch && !value.configGrants && value.profile) {
        const config = currentConfig();
        const selected = value.profile.id === "default" ? config : config.containers.find(item => item.id === value.profile!.id);
        if (selected) {
          const grants = grantDefaults(selected);
          // The synthetic default profile must not freeze live operator volume defaults.
          value = { ...value, configGrants: value.profile.id === "default"
            ? { ...grants, readOnlyVolumes: [], readWriteVolumes: [] } : grants };
        }
      }
      // Use the proposed settings, not the agent's previous configuration snapshot.
      const priorAgent = agents.find(record => record.id === agent.id) ?? agent;
      const priorAssignment = parseSettings(priorAgent.settings.extensions?.podman);
      const hasPriorAssignment = priorAssignment.executionEnvironment === "container" && priorAssignment.image !== undefined && priorAssignment.runtime !== undefined && priorAssignment.configGrants !== undefined;
      const suppliedPodman = settings.extensions?.podman && typeof settings.extensions.podman === 'object' ? settings.extensions.podman as Record<string, unknown> : {};
      value = { ...value,
        ...(!Object.hasOwn(suppliedPodman, 'readOnlyDirs') && { readOnlyDirs: priorAssignment.readOnlyDirs }),
        ...(!Object.hasOwn(suppliedPodman, 'readWriteDirs') && { readWriteDirs: priorAssignment.readWriteDirs }),
      };
      const selectedOptions = (profile: NonNullable<typeof value.profile>) => {
        const catalog = currentConfig();
        if (profile.id === "default") return catalog.defaultOptions;
        const found = catalog.containers.find(item => item.id === profile.id);
        if (!found) throw new ApiError("CONFLICT", "Container configuration was removed; select a current configuration");
        return found.options;
      };
      const configured = value.configGrants ?? (hasPriorAssignment ? priorAssignment.configGrants : configuredGrants({ ...agent, settings }, agents));
      const input = configured ? { ...value, configGrants: configured } : value;
      // Derive runtime options from the normalized proposed namespace, never from
      // supplied runtime.options. A changed selection gets the catalog snapshot;
      // unrelated edits preserve the frozen assignment, including explicit empty.
      // During agent.create the core calls beforeSettings with the new agent's
      // proposed settings already attached, so equal profile values do not imply
      // an existing frozen snapshot. Distinguish it by persisted agent identity.
      const isNewAgent = !agents.some(record => record.id === agent.id);
      const profileChanged = value.profile !== undefined && (isNewAgent || !isDeepStrictEqual(value.profile, priorAssignment.profile));
      const selectedVolumeDestinations = (profile: NonNullable<typeof value.profile>) => {
        const catalog = currentConfig();
        if (profile.id === "default") return catalog.defaultVolumeDestinations;
        const found = catalog.containers.find(item => item.id === profile.id);
        if (!found) throw new ApiError("CONFLICT", "Container configuration was removed; select a current configuration");
        return found.volumeDestinations;
      };
      const parentVolumeDestinations = parent ? parseSettings(parent.settings.extensions?.podman).configVolumeDestinations : undefined;
      const optionsSnapshot = profileChanged ? selectedOptions(value.profile!)
        : priorAssignment.runtime?.options ?? effectiveRuntime({ ...agent, settings }, agents)?.options ?? currentConfig().defaultOptions;
      // Materialize a complete assignment on new/reselected containers. Preserve a prior
      // snapshot when a partial namespace replacement edits unrelated grants/settings.
      const assigned = !launch ? { ...input,
        image: input.image === null ? effectiveImage({ ...agent, settings }, agents, currentConfig().defaultImage) : input.image ?? (hasPriorAssignment ? priorAssignment.image : effectiveImage({ ...agent, settings }, agents, currentConfig().defaultImage)),
        // Explicit provenance from a trusted scope operation (or profile editor) wins;
        // otherwise a changed image/profile is a new local selection.
        imageInherited: input.imageInherited ?? (input.image === null ? true : hasPriorAssignment && ((input.image !== undefined && input.image !== priorAssignment.image) || (input.profile !== undefined && !isDeepStrictEqual(input.profile, priorAssignment.profile))) ? false
          : hasPriorAssignment ? priorAssignment.imageInherited : input.image === undefined),
        runtime: { ...(input.runtime ?? (hasPriorAssignment ? priorAssignment.runtime : effectiveRuntime({ ...agent, settings }, agents)) ?? {
          network: currentConfig().network, containerUid: currentConfig().containerUid, containerGid: currentConfig().containerGid, env: currentConfig().env,
        }), options: optionsSnapshot },
        profile: input.profile ?? (hasPriorAssignment ? priorAssignment.profile : undefined),
        configGrants: input.configGrants ?? (hasPriorAssignment ? priorAssignment.configGrants : { readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] }),
        directoryExtras: input.directoryExtras ?? priorAssignment.directoryExtras,
        configVolumeDestinations: profileChanged ? selectedVolumeDestinations(value.profile!)
          : hasPriorAssignment ? priorAssignment.configVolumeDestinations
            : isNewAgent ? (parent ? parentVolumeDestinations : currentConfig().defaultVolumeDestinations) : undefined,
      } : input;
      const provenance = assigned.directoryExtras;
      const { directoryExtras: _untrustedProvenance, ...assignedGrants } = assigned;
      value = await normalize({ ...assignedGrants, executionEnvironment: "container" }, base);
      if (provenance) {
        const canonicalProvenance = await canonicalDirectoryExtras(provenance, base);
        value.directoryExtras = {
          readOnlyDirs: canonicalProvenance.readOnlyDirs.filter(path => value!.readOnlyDirs.includes(path)),
          readWriteDirs: canonicalProvenance.readWriteDirs.filter(path => value!.readWriteDirs.includes(path)),
        };
      }
      if (launch) {
        // Inherited paths need the same changed-symlink checks as local paths.
        const { directoryExtras: _valueExtras, ...validatedValue } = value;
        const { directoryExtras: _inputExtras, ...validatedInput } = input;
        if (cwd !== settings.cwd || !isDeepStrictEqual(validatedValue, validatedInput)) throw new ApiError("FORBIDDEN", "Persisted mount/cwd paths changed; update settings through a trusted client");
      }
      const mergedGrants = value.configGrants ? withConfiguredGrants(value, value.configGrants) : value;
      const persisted = mergedGrants.directoryExtras ? { ...mergedGrants, directoryExtras: {
        readOnlyDirs: mergedGrants.directoryExtras.readOnlyDirs.filter(path => mergedGrants.readOnlyDirs.includes(path)),
        readWriteDirs: mergedGrants.directoryExtras.readWriteDirs.filter(path => mergedGrants.readWriteDirs.includes(path)),
      } } : mergedGrants;
      const live = liveConfig ?? currentConfig();
      const baseline = { readOnlyVolumes: live.readOnlyVolumes, readWriteVolumes: live.readWriteVolumes };
      const names = new Set([...baseline.readOnlyVolumes, ...baseline.readWriteVolumes]);
      const roVolumes = [...new Set([...persisted.readOnlyVolumes.filter(name => !names.has(name)), ...baseline.readOnlyVolumes])].sort();
      const rwVolumes = [...new Set([...persisted.readWriteVolumes.filter(name => !names.has(name)), ...baseline.readWriteVolumes])].sort();
      if (roVolumes.length > 128 || rwVolumes.length > 128)
        throw new ApiError("INVALID_PARAMS", "Effective live volume grants exceed the 128-volume per-mode limit");
      const effective = { ...persisted, readOnlyVolumes: roVolumes, readWriteVolumes: rwVolumes };
      protect(effective, protectedPaths);
      await volumes.validate(effective, volumeProtectedPaths(), value.configVolumeDestinations ?? {});
      if (!permission(effective, cwd)) throw new ApiError("INVALID_PARAMS", "cwd must be covered by an explicit readOnlyDirs or readWriteDirs mount");
      return { ...settings, cwd, extensions: { ...settings.extensions, podman: launch ? effective : persisted } };
    }
    host.beforeSettings(normalized);
    const canonicalDirectoryLists = async (readOnlyDirs: string[], readWriteDirs: string[], base: string) => {
      const result = await normalize({ readOnlyDirs, readWriteDirs, readOnlyVolumes: [], readWriteVolumes: [] }, base);
      return { readOnlyDirs: result.readOnlyDirs, readWriteDirs: result.readWriteDirs };
    };
    host.beforeMutation(async context => {
      const selected = parseSettings(context.agent.settings.extensions?.podman).profile;
      const previous = parseSettings(context.previous?.settings.extensions?.podman).profile;
      if (context.caller.kind !== "agent" && selected && !isDeepStrictEqual(selected, previous)) {
        const catalog = await host.request("organization.settings.get", { namespace: "podman" }, serverCaller) as { revision: number };
        if (selected.revision !== catalog.revision || (selected.id !== "default" && !currentConfig().containers.some(profile => profile.id === selected.id)))
          throw new ApiError("CONFLICT", "Container configuration changed or was removed; select it again before creating the agent");
      }
      const requestedPodman = (context.settingsPatch?.extensions as Record<string, unknown> | undefined)?.podman;
      if (requestedPodman && typeof requestedPodman === "object" && (Object.hasOwn(requestedPodman, "configVolumeDestinations") || Object.hasOwn(requestedPodman, "volumeDestinations")))
        throw new ApiError("FORBIDDEN", "Volume destination snapshots are server-managed; edit trusted Default or configuration settings instead");
      if (requestedPodman && typeof requestedPodman === 'object' && (requestedPodman as Record<string, unknown>).directoryExtras !== undefined) {
        const requested = parseSettings(requestedPodman);
        if (!requested.directoryExtras) throw new ApiError('INVALID_PARAMS', 'directoryExtras must be a directory-only grant pair');
        const parent = context.agents.find(record => record.id === context.agent.parentId);
        const base = parent?.settings.cwd ?? process.cwd();
        const metadata = requested.directoryExtras!;
        const canonicalMetadata = await canonicalDirectoryLists(metadata.readOnlyDirs, metadata.readWriteDirs, base);
        const canonicalEffective = await canonicalDirectoryLists(requested.readOnlyDirs, requested.readWriteDirs, base);
        for (const field of ['readOnlyDirs', 'readWriteDirs'] as const) {
          if (canonicalMetadata[field].some(path => !canonicalEffective[field].includes(path)))
            throw new ApiError('INVALID_PARAMS', `directoryExtras.${field} must also be present in effective ${field}`);
        }
      }
      const reconcileDirectoryExtras = async () => {
        if (!context.previous || !requestedPodman || typeof requestedPodman !== 'object') return undefined;
        const patch = requestedPodman as Record<string, unknown>;
        const old = parseSettings(context.previous.settings.extensions?.podman);
        const next = parseSettings(context.agent.settings.extensions?.podman);
        if (next.executionEnvironment === 'host') return undefined;
        const parent = context.agents.find(record => record.id === context.agent.parentId);
        const base = parent?.settings.cwd ?? process.cwd();
        const submitted = parseSettings(patch);
        const readOnlyDirs = Object.hasOwn(patch, 'readOnlyDirs') ? submitted.readOnlyDirs : old.readOnlyDirs;
        const readWriteDirs = Object.hasOwn(patch, 'readWriteDirs') ? submitted.readWriteDirs : old.readWriteDirs;
        const canonicalSubmitted = await canonicalDirectoryLists(readOnlyDirs, readWriteDirs, base);
        const extras = Object.hasOwn(patch, 'directoryExtras') ? next.directoryExtras : old.directoryExtras;
        if (!extras) return undefined;
        const canonicalExtras = await canonicalDirectoryExtras(extras, base);
        const canonicalFinal = await canonicalDirectoryLists(next.readOnlyDirs, next.readWriteDirs, base);
        const settings = structuredClone(context.agent.settings);
        const podman = settings.extensions?.podman as Record<string, unknown>;
        podman.directoryExtras = {
          readOnlyDirs: canonicalExtras.readOnlyDirs.filter(path => canonicalSubmitted.readOnlyDirs.includes(path) && canonicalFinal.readOnlyDirs.includes(path)),
          readWriteDirs: canonicalExtras.readWriteDirs.filter(path => canonicalSubmitted.readWriteDirs.includes(path) && canonicalFinal.readWriteDirs.includes(path)),
        };
        return { settings, apply: async () => {}, rollback: async () => {}, committed: async () => {} };
      };
      const requestedOptions = requestedPodman && typeof requestedPodman === "object" ? (requestedPodman as any).runtime?.options : undefined;
      const nextSettings = parseSettings(context.agent.settings.extensions?.podman);
      const oldSettings = parseSettings(context.previous?.settings.extensions?.podman);
      const changedProfile = nextSettings.profile !== undefined && !isDeepStrictEqual(nextSettings.profile, oldSettings.profile);
      if (requestedOptions !== undefined) {
        if (typeof requestedOptions !== "string") throw new ApiError("INVALID_PARAMS", "Invalid Podman run options");
        if (!changedProfile && requestedOptions !== oldSettings.runtime?.options)
          throw new ApiError("FORBIDDEN", "Podman run options can only change by selecting a current container configuration");
        if (changedProfile) {
          const selectedOptions = nextSettings.profile!.id === "default" ? currentConfig().defaultOptions : currentConfig().containers.find(p => p.id === nextSettings.profile!.id)?.options;
          if (selectedOptions === undefined || requestedOptions !== selectedOptions)
            throw new ApiError("FORBIDDEN", "Podman run options must match the selected container configuration");
        }
      }
      if (context.caller.kind !== "agent" || !["agent.create", "agent.modify"].includes(context.method)) return reconcileDirectoryExtras();
      const caller = context.agents.find(a => a.id === context.caller.id)!;
      const parent = context.agents.find(a => a.id === context.agent.parentId);
      if (!parent) throw new ApiError("FORBIDDEN", "Agent filesystem grants require a direct parent");
      const next = parseSettings(context.agent.settings.extensions?.podman);
      const old = parseSettings(context.previous?.settings.extensions?.podman);
      if (next.executionEnvironment !== old.executionEnvironment && !(context.method === "agent.create" && next.executionEnvironment === "container")) throw new ApiError("FORBIDDEN", "Only clients may choose execution environment");
      const requested: ReturnType<typeof parseSettings> = requestedPodman === undefined ? parseSettings({}) : parseSettings(requestedPodman);
      const materializedChild = context.method === "agent.create";
      if (materializedChild) {
        if (requested.profile || requested.runtime || requested.image || requested.imageInherited !== undefined || requested.executionEnvironment !== undefined)
          throw new ApiError("FORBIDDEN", "Agents may not choose a child container configuration or execution environment");
      } else {
        if (!isDeepStrictEqual(next.runtime, old.runtime) || !isDeepStrictEqual(next.profile, old.profile) || next.imageInherited !== old.imageInherited)
          throw new ApiError("FORBIDDEN", "Only clients may choose container configurations or runtime settings");
        if ((next.image ?? null) !== (old.image ?? null)) throw new ApiError("FORBIDDEN", "Only clients may change container images");
      }
      const inheritedConfig = configuredGrants(parent, context.agents) ?? { readOnlyDirs: [], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] };
      if (!isDeepStrictEqual(next.configGrants, old.configGrants) && !isDeepStrictEqual(next.configGrants, inheritedConfig))
        throw new ApiError("FORBIDDEN", "Agents may only inherit container configuration mounts from their parent");
      // Directory delegation retains launch normalization's canonical-path and
      // changed-symlink fail-closed checks. Volume authority is separately derived
      // from persisted local/profile grants, never the live launch baseline.
      const liveConfig = currentConfig();
      const callerGrants = parseSettings((await normalized(caller.settings, caller, true, liveConfig)).extensions?.podman);
      const parentGrants = parseSettings((await normalized(parent.settings, parent, true, liveConfig)).extensions?.podman);
      const callerVolumeGrants = parseSettings((await normalized(caller.settings, caller, false, liveConfig)).extensions?.podman);
      const parentVolumeGrants = parseSettings((await normalized(parent.settings, parent, false, liveConfig)).extensions?.podman);
      const callerHost = parseSettings(caller.settings.extensions?.podman).executionEnvironment === "host";
      const parentHost = parseSettings(parent.settings.extensions?.podman).executionEnvironment === "host";
      requireDelegation(next, old, callerGrants, parentGrants, callerHost, parentHost);
      requireVolumeDelegation(next, old, callerVolumeGrants, parentVolumeGrants, callerHost, parentHost);
      // Agents cannot revoke a grant while leaving a previously delegated child with greater rights.
      for (const child of context.agents.filter(a => !a.removedAt && a.parentId === context.agent.id)) {
        const grants = parseSettings(child.settings.extensions?.podman);
        for (const name of volumeNames(grants))
          if (volumePermission(grants, name) <= volumePermission(old, name) && volumePermission(grants, name) > volumePermission(next, name))
            throw new ApiError("FORBIDDEN", "Modify dependent child volume grants before reducing parent permissions");
        for (const path of new Set([...roots(grants), ...roots(old), ...roots(next)]))
          if (permission(grants, path) <= permission(old, path) && permission(grants, path) > permission(next, path))
            throw new ApiError("FORBIDDEN", "Modify dependent child grants before reducing parent permissions");
      }
      return reconcileDirectoryExtras();
    });

    for (const toolName of ["create_subagent", "modify_subagent"]) host.transformTool(toolName, tool => {
      const properties = { ...tool.inputSchema.properties };
      const settingsSchema = properties.settings as { properties?: Record<string, unknown>; required?: string[] } | undefined;
      if (toolName === "create_subagent" && settingsSchema?.properties?.cwd)
        properties.settings = { ...settingsSchema, required: [...new Set([...(settingsSchema.required ?? []), "cwd"])] };
      const strings = { type: "array", items: { type: "string", minLength: 1 }, description: "Existing mounted directories, absolute or relative to the target's direct parent cwd. Defaults to empty; no implicit cwd mount. Never escalate read-only access." };
      properties.readOnlyDirs = strings;
      properties.readWriteDirs = strings;
      const volumeStrings = { type: "array", items: { type: "string", minLength: 1 }, description: "Extra named volumes with client-configured destinations, not paths. Selected container configuration mounts are inherited automatically; other grants are not. RW can delegate RO or RW; RO only RO. Volume grants do not cover cwd." };
      properties.readOnlyVolumes = volumeStrings;
      properties.readWriteVolumes = volumeStrings;
      return { ...tool, description: tool.description + " Every child runs in its own container with inherited image/runtime and configured mounts. Explicitly grant any extra directories needed to cover cwd; grants must be within your and the direct parent's mounted permissions.", inputSchema: { ...tool.inputSchema, properties }, async execute(args, caller, api) {
        const parsed = z.object({ readOnlyDirs: z.array(z.string().min(1)).optional(), readWriteDirs: z.array(z.string().min(1)).optional(), readOnlyVolumes: z.array(z.string().min(1)).optional(), readWriteVolumes: z.array(z.string().min(1)).optional(), settings: z.record(z.string(), z.unknown()).optional() }).passthrough().parse(args);
        const { readOnlyDirs, readWriteDirs, readOnlyVolumes, readWriteVolumes, ...rest } = parsed;
        const dirsSupplied = readOnlyDirs !== undefined || readWriteDirs !== undefined;
        const volumesSupplied = readOnlyVolumes !== undefined || readWriteVolumes !== undefined;
        if (!dirsSupplied && !volumesSupplied) return tool.execute(rest, caller, api);
        const settings = parsed.settings ?? {};
        const extensions = settings.extensions as Record<string, unknown> | undefined;
        if (extensions && Object.hasOwn(extensions, "podman")) throw new ApiError("INVALID_PARAMS", "Use top-level grants or settings.extensions.podman, not both");
        const current = toolName === "modify_subagent" ? parseSettings((await api.request("agent.get", { agentId: rest.agentId }, caller) as AgentRecord).settings.extensions?.podman) : {};
        // Each pair replaces extra grants; normalization restores configured mounts.
        return tool.execute({ ...rest, settings: { ...settings, extensions: { ...extensions, podman: { ...current,
          ...(dirsSupplied && { readOnlyDirs: readOnlyDirs ?? [], readWriteDirs: readWriteDirs ?? [] }),
          ...(volumesSupplied && { readOnlyVolumes: readOnlyVolumes ?? [], readWriteVolumes: readWriteVolumes ?? [] }),
        } } } }, caller, api);
      } };
    });

    host.prepareLaunch(async context => {
      // One detached configuration snapshot spans all asynchronous launch hooks.
      const config = currentConfig();
      launchConfigs.set(context, config);
      if (parseSettings(context.agent.settings.extensions?.podman).executionEnvironment === "host") return;
      for (const path of [context.socketPath, await canonicalFuturePath(context.socketPath)])
        if (!protectedPaths.includes(path)) protectedPaths.push(path);
      await normalized(context.agent.settings, context.agent, true, config);
      const agent = context.agent;
      const key = agent.generation!;
      const slug = agent.name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, "") || "agent";
      const name = `agentorg-${slug}-${owner}-${key}`;
      const relay = await createRelay(context.socketPath, context.token);
      protectedPaths.push(dirname(relay.path));
      resources.set(key, { agentId: agent.id, name, relay });
      context.executionEnvironment = "container";
      context.socketPath = relay.path;
      context.mcpServers = [{ name: "agentorg", command: config.mcpExecutable, args: [], env: [{ name: "ORG_SOCKET", value: relay.path }] }];
      // Only an agent's own session directory is mounted, never the database or siblings' sessions.
      await mkdir(join(host.dataDir, "sessions", agent.id, String(agent.sessionNumber)), { recursive: true, mode: 0o700 });
    });
    host.beforeLaunch(async (spec, context) => {
      if (parseSettings(context.agent.settings.extensions?.podman).executionEnvironment === "host") return spec;
      const config = launchConfigs.get(context);
      const resource = resources.get(context.agent.generation!);
      if (!config || !resource || context.executionEnvironment !== "container") throw new Error("Missing container launch preparation");
      const settings = await normalized(context.agent.settings, context.agent, true, config);
      if (spec.cwd !== undefined && await directory(spec.cwd) !== settings.cwd) throw new ApiError("FORBIDDEN", "Harness cwd differs from the permitted container cwd");
      const grants = parseSettings(settings.extensions?.podman);
      protect(grants, [...protectedPaths, dirname(resource.relay.path)]);
      const agents = await snapshot();
      const image = effectiveImage(context.agent, agents, config.defaultImage);
      const container = { ...config, ...effectiveRuntime(context.agent, agents) };
      const env: Record<string, string | undefined> = { ...settings.env };
      for (const name of container.env) if (spec.env?.[name] !== undefined) env[name] = spec.env[name];
      Object.assign(env, context.env, { ORG_SOCKET: resource.relay.path, ORG_AGENT_ID: context.agent.id });
      // The generation token remains exclusively on the host, even if supplied in settings.env.
      delete env.ORG_TOKEN;
      const args = ["run", "--rm", "--interactive", "--pull=never", "--name", resource.name, "--label", label,
        `--userns=keep-id:uid=${container.containerUid},gid=${container.containerGid}`, "--user", `${container.containerUid}:${container.containerGid}`,
        "--pid=private", "--ipc=private", "--pids-limit=256", "--network", container.network === "slirp4netns" ? "slirp4netns:allow_host_loopback=false" : container.network,
        "--workdir", settings.cwd!];
      // Parent mounts first so more specific read-only/read-write islands take precedence.
      const paths = roots(grants).sort((a, b) => a.length - b.length);
      const sessionDir = join(host.dataDir, "sessions", context.agent.id, String(context.agent.sessionNumber));
      const identities = await Promise.all([...paths, sessionDir].map(path => mountIdentity(path)));
      identities.push(await mountIdentity(resource.relay.path, true));
      const volumeMounts = await volumes.validate(grants, [...volumeProtectedPaths(), sessionDir, resource.relay.path], grants.configVolumeDestinations ?? {});
      for (const volume of volumeMounts) args.push("--volume", volume.argument);
      for (const path of paths) args.push("--mount", bindMount(path, grants.readOnlyDirs.includes(path)));
      args.push("--mount", bindMount(sessionDir, false));
      args.push("--mount", bindMount(resource.relay.path, true));
      const childEnv: Record<string, string> = {};
      for (const [name, value] of Object.entries(env)) if (value !== undefined) {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || value.includes("\0")) throw new ApiError("INVALID_PARAMS", "Invalid container environment variable");
        childEnv[name] = value;
      }
      // Agent-controlled LD_PRELOAD/BUN_OPTIONS/etc must not run before the mount
      // gate. Apply those only to the harness AFTER verification. These two engine
      // env values are host-owned and also support trusted `podman exec` diagnostics.
      args.push("--env", `ORG_SOCKET=${resource.relay.path}`, "--env", `ORG_AGENT_ID=${context.agent.id}`);
      args.push(...tokenizeOptions(container.options ?? config.defaultOptions));
      if (!spec.command || spec.command.startsWith("-")) throw new Error("Invalid container harness command");
      args.push("--entrypoint", config.entrypointExecutable, image, JSON.stringify({ mounts: identities, ...(volumeMounts.length && { volumes: volumeMounts.map(v => v.identity) }), env: childEnv }), spec.command, ...spec.args);
      const wrapped: LaunchSpec = { command: podmanExecutable, args, cwd: settings.cwd, env: { ...process.env }, inheritEnv: false,
        consumesEnv: spec.consumesEnv,
        gracefulStop: async () => { await command(["stop", "--ignore", "--time=1", resource.name]); await cleanup(context.agent.generation!); } };
      launches.set(context, { ...wrapped, args: [...wrapped.args] });
      return wrapped;
    });
    host.validateLaunch(async (spec, context) => {
      if (parseSettings(context.agent.settings.extensions?.podman).executionEnvironment === "host") {
        if (context.executionEnvironment === "container") throw new ApiError("FORBIDDEN", "Host assignment cannot launch as a container");
        return;
      }
      const expected = launches.get(context);
      if (!expected || spec.command !== expected.command || JSON.stringify(spec.args) !== JSON.stringify(expected.args) || spec.cwd !== expected.cwd || spec.inheritEnv !== false || typeof spec.gracefulStop !== "function")
        throw new ApiError("FORBIDDEN", "Every agent must launch through the final Podman wrapper; load podman after other launch-transforming plugins");
      // No later plugin may insert Podman remote/control environment variables.
      for (const name of ["CONTAINER_HOST", "CONTAINER_CONNECTION", "CONTAINERS_CONF", "CONTAINERS_STORAGE_CONF", "DOCKER_HOST", "LD_PRELOAD", "LD_LIBRARY_PATH", "PATH", "HOME"])
        if (spec.env?.[name] !== process.env[name]) throw new ApiError("FORBIDDEN", `Final Podman environment changed ${name}`);
      const hostEnv = { ...process.env, ...context.env };
      const reserved = new Set(["ORG_SOCKET", "ORG_TOKEN", "ORG_AGENT_ID"]);
      for (const name of new Set([...Object.keys(hostEnv), ...Object.keys(spec.env ?? {})]))
        if (!reserved.has(name) && spec.env?.[name] !== hostEnv[name]) throw new ApiError("FORBIDDEN", `Final Podman environment changed ${name}`);
      await normalized(context.agent.settings, context.agent, true, launchConfigs.get(context));
    });
    host.onEvent(async event => {
      if (!["agent.state", "agent.removed"].includes(event.type)) return;
      const data = event.data as { state?: string };
      if (event.type !== "agent.removed" && !["stopped", "failed"].includes(data.state ?? "")) return;
      // Observers are invoked synchronously; capture before awaiting a new generation.
      const keys = [...resources].filter(([, r]) => r.agentId === event.agentId).map(([key]) => key);
      await Promise.all(keys.map(cleanup));
    });
    host.onShutdown(async () => { await Promise.all([...resources.keys()].map(cleanup).concat([...cleanupJobs.values()])); });

    const clientOnly = (caller: Caller) => { if (caller.kind === "agent") throw new ApiError("FORBIDDEN", "Container configuration/discovery is client-only"); };
    host.registerEndpoint("podman.defaults", (input, caller) => {
      clientOnly(caller); z.object({}).strict().parse(input ?? {});
      return grantDefaults(currentConfig());
    });
    host.registerEndpoint("podman.profiles", async (input, caller) => {
      clientOnly(caller); z.object({}).strict().parse(input ?? {});
      const settings = await host.request("organization.settings.get", { namespace: "podman" }, serverCaller) as { revision: number };
      const config = currentConfig();
      const defaultProfile = { id: "default", name: "Default", image: config.defaultImage, network: config.network,
        containerUid: config.containerUid, containerGid: config.containerGid, env: config.env, options: config.defaultOptions, cwd: "",
        ...grantDefaults(config), volumeDestinations: config.defaultVolumeDestinations, readOnlyVolumes: [], readWriteVolumes: [] };
      return { revision: settings.revision, profiles: [defaultProfile, ...config.containers] };
    });
    host.registerEndpoint("podman.choices.images", async (input, caller) => {
      clientOnly(caller); z.object({}).strict().parse(input ?? {});
      try {
        const records = JSON.parse(await command(["images", "--format=json"]));
        if (!Array.isArray(records)) throw new Error("Invalid image catalog");
        const choices = new Map<string, string>();
        for (const image of records) {
          const names = [...(Array.isArray(image.Names) ? image.Names : []), ...(Array.isArray(image.RepoTags) ? image.RepoTags : [])];
          for (const name of names) if (typeof name === "string" && name && !name.includes("<none>") && !/\s|\0/.test(name)) choices.set(name, name);
        }
        return { choices: [...choices].sort(([a], [b]) => a.localeCompare(b)).map(([value, label]) => ({ value, label })) };
      } catch { throw new ApiError("UNAVAILABLE", "Could not discover local Podman images"); }
    });
    host.registerEndpoint("podman.choices.volumes.defaults", async (input, caller) => {
      clientOnly(caller); z.object({}).strict().parse(input ?? {});
      const catalog = await volumes.list(volumeProtectedPaths());
      return { choices: catalog.volumes.map(v => ({ value: v.name,
        label: `${v.name} → ${v.destination ?? '(choose container destination)'}${v.readOnly ? ' · read-only' : ''}`,
        defaults: { destination: v.destination ?? '', readOnly: v.readOnly, description: v.description ?? '' },
        ...(!Object.hasOwn(config.volumes, v.name) && v.destination && { edit: { endpoint: 'podman.volume.update', params: { name: v.name }, inputKey: 'destination', label: `Edit server-wide destination for ${v.name}` } }),
        ...(Object.hasOwn(config.volumes, v.name) && { locked: 'Destination controlled by operator policy' }),
      })) };
    });
    for (const mode of ["ro", "rw"] as const) {
      const choices = async (input: unknown, caller: Caller, globalEdit: boolean) => {
        clientOnly(caller); z.object({}).strict().parse(input ?? {});
        const catalog = await volumes.list(volumeProtectedPaths());
        return { choices: catalog.volumes.filter(v => mode !== "rw" || !v.readOnly).map(v => ({ value: v.name,
          label: `${v.name} → ${v.destination ?? '(choose container destination)'}${globalEdit ? ' · global fallback' : ' · fallback'}${v.description ? ` · ${v.description}` : ''}`,
          ...(!v.destination && { setup: { endpoint: 'podman.volume.configure', params: { name: v.name }, inputKey: 'destination', label: `Container destination for ${v.name} (absolute path inside container)` } }),
          ...(globalEdit && !Object.hasOwn(config.volumes, v.name) && v.destination && { edit: { endpoint: 'podman.volume.update', params: { name: v.name }, inputKey: 'destination', label: `Edit server-wide destination for ${v.name}` } }),
          ...(Object.hasOwn(config.volumes, v.name) && { locked: 'Startup operator destination/read-only policy is locked' }),
        })) };
      };
      host.registerEndpoint(`podman.choices.volumes.${mode}`, (input, caller) => choices(input, caller, false));
      host.registerEndpoint(`podman.choices.volumes.defaults.${mode}`, (input, caller) => choices(input, caller, true));
    }

    host.registerEndpoint("podman.volumes", async (input, caller: Caller) => {
      if (caller.kind !== "client") throw new ApiError("FORBIDDEN", "Only clients may discover eligible volumes");
      z.object({}).strict().parse(input ?? {});
      const catalog = await volumes.list(volumeProtectedPaths());
      return { volumes: catalog.volumes.map(v => ({ ...v, ...(Object.hasOwn(config.volumes, v.name) && { locked: 'Destination controlled by operator policy' }) })) };
    });

    host.registerEndpoint("podman.volume.configure", async (input, caller: Caller) => {
      if (caller.kind !== "client") throw new ApiError("FORBIDDEN", "Only clients may configure volume destinations");
      const p = z.object({ name: volumeNameSchema, destination: z.string().min(1) }).strict().parse(input);
      const registered = await volumes.configure(p.name, p.destination, volumeProtectedPaths());
      const settings = await host.request("organization.settings.get", { namespace: "podman" }, serverCaller) as { revision: number };
      return { ...registered, settingsRevision: settings.revision };
    });
    host.registerEndpoint("podman.volume.update", async (input, caller: Caller) => {
      if (caller.kind !== "client") throw new ApiError("FORBIDDEN", "Only clients may edit volume destinations");
      const p = z.object({ name: volumeNameSchema, destination: z.string().min(1), expectedRevision: z.number().int().nonnegative() }).strict().parse(input);
      const group = await host.request("organization.settings.get", { namespace: "podman" }, serverCaller) as { revision: number; values: PodmanConfig };
      if (group.revision !== p.expectedRevision) throw new ApiError("CONFLICT", "Podman settings changed; refresh volume destinations before editing");
      if (!group.values.volumeRegistrations[p.name]) throw new ApiError("INVALID_PARAMS", `Volume destination is not client-managed: ${p.name}`);
      return volumes.configure(p.name, p.destination, volumeProtectedPaths(), true, p.expectedRevision);
    });

    // Client-only orchestration. Each step is revision-fenced; errors return completed steps
    // rather than silently retrying or pretending a multi-process restart is atomic.
    host.registerEndpoint("podman.modify", async (input, caller: Caller) => {
      if (caller.kind !== "client") throw new ApiError("FORBIDDEN", "Only clients may choose image propagation");
      const p = z.object({ agentId: z.string(), expectedRevision: z.number().int(), imageScope: z.enum(["node", "inherited", "all"]),
        name: z.string().optional(), metadata: z.record(z.string(), z.unknown()).optional(), settings: z.record(z.string(), z.unknown()) }).strict().parse(input);
      const fallbackImage = currentConfig().defaultImage;
      const agents = await snapshot();
      const agent = agents.find(a => a.id === p.agentId && !a.removedAt);
      if (!agent) throw new ApiError("NOT_FOUND", "Agent not found");
      if (agent.revision !== p.expectedRevision) throw new ApiError("CONFLICT", "Stale agent revision");
      const extensions = p.settings.extensions as Record<string, unknown> | undefined;
      if (!extensions || !Object.hasOwn(extensions, "podman")) throw new ApiError("INVALID_PARAMS", "Supply the complete settings.extensions.podman value");
      const suppliedPodman = extensions.podman as Record<string, unknown>;
      const parsed = parseSettings(suppliedPodman);
      const currentAssignment = parseSettings(agent.settings.extensions?.podman);
      const next = { ...parsed,
        ...(!Object.hasOwn(suppliedPodman, 'readOnlyDirs') && { readOnlyDirs: currentAssignment.readOnlyDirs }),
        ...(!Object.hasOwn(suppliedPodman, 'readWriteDirs') && { readWriteDirs: currentAssignment.readWriteDirs }),
      };
      const operations: Operation[] = [];
      const errors: Array<{ agentId: string; message: string }> = [];
      async function mutate(target: Readonly<AgentRecord>, patch: Record<string, unknown>) {
        const safePatch = structuredClone(patch);
        const settings = safePatch.settings as Record<string, any> | undefined;
        const podman = settings?.extensions && (settings.extensions as Record<string, unknown>).podman as Record<string, unknown> | undefined;
        if (podman) delete podman.configVolumeDestinations;
        let op = await host.request("agent.modify", { agentId: target.id, expectedRevision: target.revision, ...safePatch }, caller) as Operation;
        while (["queued", "running"].includes(op.status)) op = await host.request("operation.wait", { operationId: op.id, waitMs: 1000 }, caller) as Operation;
        operations.push(op);
        if (op.status !== "completed") throw new Error(op.error?.message ?? `Mutation ${op.status}`);
      }
      if (next.image !== currentAssignment.image || !isDeepStrictEqual(next.profile, currentAssignment.profile)) next.imageInherited = false;
      const proposed = { ...agent, settings: { ...agent.settings, extensions: { ...agent.settings.extensions, podman: next } } };
      const newImage = effectiveImage(proposed, agents, fallbackImage);
      const environmentChanged = next.executionEnvironment !== parseSettings(agent.settings.extensions?.podman).executionEnvironment;
      const oldImage = environmentChanged ? newImage : effectiveImage(agent, agents, fallbackImage);
      if (oldImage !== newImage && p.imageScope === "node") {
        // Pin direct inheriting children so their entire branches retain the old image.
        for (const child of agents.filter(a => !a.removedAt && a.parentId === agent.id && parseSettings(a.settings.extensions?.podman).imageInherited)) {
          try {
            const childSettings = parseSettings(child.settings.extensions?.podman);
            const childImage = effectiveImage(child, agents, fallbackImage);
            await mutate(child, { settings: { extensions: { podman: { ...childSettings, image: childImage, imageInherited: false } } } });
          }
          catch (error: any) { errors.push({ agentId: child.id, message: error.message }); }
        }
        if (errors.length) return { operations, errors };
      }
      try { await mutate(agent, { settings: { ...p.settings, extensions: { ...(p.settings.extensions as Record<string, unknown>), podman: next } }, ...(p.name !== undefined && { name: p.name }), ...(p.metadata !== undefined && { metadata: p.metadata }) }); }
      catch (error: any) { errors.push({ agentId: agent.id, message: error.message }); return { operations, errors }; }
      if (!environmentChanged && (oldImage !== newImage || p.imageScope === "all")) {
        for (const child of imageDescendants(agent.id, agents, p.imageScope)) {
          const grants = parseSettings(child.settings.extensions?.podman);
          try {
            if (grants.image && !grants.imageInherited && p.imageScope === "inherited") continue;
            if (grants.imageInherited || p.imageScope === "all") {
              // Snapshot the propagated image so later ancestor changes do not silently relocate this agent.
              await mutate(child, { settings: { extensions: { podman: { ...grants, image: newImage, imageInherited: true } } } });
            } else if (["idle", "busy", "starting"].includes(child.state)) {
              const current = await host.request("agent.get", { agentId: child.id }, serverCaller) as AgentRecord;
              if (current.revision !== child.revision) throw new Error("Stale descendant revision");
              let op = await host.request("agent.restart", { agentId: child.id }, caller) as Operation;
              while (["queued", "running"].includes(op.status)) op = await host.request("operation.wait", { operationId: op.id, waitMs: 1000 }, caller) as Operation;
              operations.push(op);
              if (op.status !== "completed") throw new Error(op.error?.message ?? `Restart ${op.status}`);
            }
          } catch (error: any) { errors.push({ agentId: child.id, message: error.message }); }
        }
      }
      return { operations, errors };
    });
  } };
}
export const podmanPlugin = createPodmanPlugin();
export default podmanPlugin;
