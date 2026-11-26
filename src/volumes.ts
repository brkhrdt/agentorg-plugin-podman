import { posix } from "node:path";
import { z } from "zod";
import { ApiError, contains, protect, roots, volumeNames, volumePermission, type ContainerSettings } from "./policy.ts";
import { mountIdentity, type MountIdentity } from "./mounts.ts";

export const volumeNameSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/).max(128);
export const volumeDestinationsSchema = z.record(volumeNameSchema, z.string().min(1)).default({});
export type VolumeDestinations = z.output<typeof volumeDestinationsSchema>;
/** Optional operator defaults, not an eligibility allowlist. */
export const volumeConfigSchema = z.record(volumeNameSchema, z.object({
  destination: z.string().min(1),
  description: z.string().max(256).optional(),
  readOnly: z.boolean().default(false),
}).strict()).default({});
export type VolumeConfig = z.output<typeof volumeConfigSchema>;
type Mapping = VolumeConfig[string];

export function resolveVolumeMapping(name: string, operator: VolumeConfig, registrations: VolumeConfig, assignments: Record<string, string> = {}): Mapping | undefined {
  if (Object.hasOwn(operator, name)) return operator[name];
  const registration = Object.hasOwn(registrations, name) ? registrations[name] : undefined;
  if (Object.hasOwn(assignments, name)) return { ...(registration ?? { readOnly: false }), destination: assignments[name]! };
  return registration;
}
export interface VolumeChoice { name: string; destination?: string; description?: string; readOnly: boolean; locked?: string }
interface Identity { dev: string; ino: string }
export interface VolumeMount { argument: string; identity: MountIdentity & { readOnly: boolean } }

/** Pure destination policy, shared by startup/settings validation and runtime grants. */
export function validateVolumeDestination(path: string, protectedPaths: string[] = []): void {
  if (!posix.isAbsolute(path) || posix.normalize(path) !== path || path.endsWith('/') || /[,\s:\\\0]/.test(path))
    throw new ApiError("INVALID_PARAMS", "Volume destinations must be normalized absolute container paths without mount syntax");
  protect({ readOnlyDirs: [path], readWriteDirs: [], readOnlyVolumes: [], readWriteVolumes: [] }, protectedPaths);
}

/** Discover existing plain local volumes. Destinations and permissions from the
 * operator config or trusted durable client registrations are policy, not identity.
 * Each launch verifies current mount identity independently before handing the volume to Podman.
 */
export class Volumes {
  private registrations = new Map<string, Mapping>();
  private queue: Promise<unknown> = Promise.resolve();
  constructor(private config: VolumeConfig, private command: (args: string[]) => Promise<string>,
    private persisted: () => VolumeConfig = () => ({}),
    private persist?: (name: string, mapping: Mapping, expectedRevision?: number) => Promise<void>) {
    for (const entry of Object.values(config)) validateVolumeDestination(entry.destination);
  }
  private registrationConfig(): VolumeConfig { return { ...this.persisted(), ...Object.fromEntries(this.registrations) }; }
  private mapping(name: string): Mapping | undefined {
    return resolveVolumeMapping(name, this.config, this.registrationConfig());
  }
  private async inspect(name: string): Promise<Identity> {
    if (!volumeNameSchema.safeParse(name).success) throw new ApiError("INVALID_PARAMS", "Invalid volume name");
    try {
      const records = JSON.parse(await this.command(["volume", "inspect", name]));
      const v = records[0];
      if (records.length !== 1 || v.Name !== name || v.Driver !== "local" || Object.keys(v.Options ?? {}).length || typeof v.Mountpoint !== "string") throw new Error("Unsupported volume");
      const identity = await mountIdentity(v.Mountpoint);
      return { dev: identity.dev, ino: identity.ino };
    } catch {
      throw new ApiError("FORBIDDEN", `Volume is missing or not a plain local volume: ${name}`);
    }
  }
  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const work = this.queue.then(fn);
    this.queue = work.catch(() => {});
    return work;
  }
  /** Registration does not grant access to agents. Explicit edits persist before
   * the effective in-memory mapping is replaced.
   */
  async configure(name: string, destination: string, protectedPaths: string[], edit = false, expectedRevision?: number): Promise<VolumeChoice> {
    validateVolumeDestination(destination, protectedPaths);
    return this.serialized(async () => {
      if (Object.hasOwn(this.config, name)) throw new ApiError("FORBIDDEN", `Volume destination is controlled by operator policy: ${name}`);
      const existing = this.mapping(name);
      if (existing && existing.destination !== destination && !edit)
        throw new ApiError("FORBIDDEN", `Volume destination already configured: ${name}`);
      const mapping = { ...(existing ?? { readOnly: false }), destination };
      await this.inspect(name);
      if (!existing || existing.destination !== destination) await this.persist?.(name, mapping, expectedRevision);
      this.registrations.set(name, { ...mapping });
      return { name, ...mapping };
    });
  }
  async list(protectedPaths: string[] = []): Promise<{ volumes: VolumeChoice[] }> {
    let names: string[];
    try { names = (await this.command(["volume", "ls", "--format", "{{.Name}}"])).split("\n"); }
    catch { throw new ApiError("UNAVAILABLE", "Could not discover host Podman volumes"); }
    const volumes: VolumeChoice[] = [];
    for (const name of [...new Set(names.filter(n => volumeNameSchema.safeParse(n).success))].sort()) {
      const mapping = this.mapping(name);
      try {
        if (mapping) validateVolumeDestination(mapping.destination, protectedPaths);
        await this.inspect(name);
      } catch { continue; } // Never expose host paths, contents or inspect output.
      volumes.push({ name, ...(mapping ?? { readOnly: false }) });
    }
    return { volumes };
  }
  async validate(settings: ContainerSettings, protectedPaths: string[], overrides: VolumeDestinations = {}): Promise<VolumeMount[]> {
    const result: VolumeMount[] = [];
    const destinations: string[] = [];
    const registrations = this.registrationConfig();
    for (const name of volumeNames(settings)) {
      const entry = resolveVolumeMapping(name, this.config, registrations, overrides);
      if (!entry) throw new ApiError("INVALID_PARAMS", `Choose a container destination for volume ${name} through the client-only podman.volume.configure endpoint first`);
      if (entry.readOnly && volumePermission(settings, name) === 2) throw new ApiError("FORBIDDEN", `Volume permits only read-only access: ${name}`);
      const destination = entry.destination;
      if (destinations.some(p => contains(p, destination) || contains(destination, p)))
        throw new ApiError("INVALID_PARAMS", "Granted volume destinations must not overlap");
      destinations.push(destination);
      validateVolumeDestination(destination, protectedPaths);
      if (roots(settings).some(p => contains(p, destination) || contains(destination, p)))
        throw new ApiError("INVALID_PARAMS", `Volume destination conflicts with a directory grant: ${name}`);
      const identity = await this.inspect(name);
      const readOnly = volumePermission(settings, name) === 1;
      result.push({ argument: `${name}:${destination}:${readOnly ? 'ro' : 'rw'},nocopy`, identity: { path: destination, dev: identity.dev, ino: identity.ino, readOnly } });
    }
    return result;
  }
}
