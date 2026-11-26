import { z } from "zod";
import type { ServerSettingsField } from "agent-organization/plugin";
import { containerRuntimeSchema, envSchema, networkSchema, parseSettings } from "./policy.ts";
import { DEFAULT_OPTIONS, optionsSchema } from "./options.ts";
import { volumeDestinationsSchema } from "./volumes.ts";

export const containerProfileSchema = z.object({
  id: z.string().regex(/^(?!default$)[A-Za-z0-9][A-Za-z0-9_-]*$/).max(128), name: z.string().trim().min(1).max(128),
  image: z.string().min(1).max(4096).refine(value => !value.startsWith("-") && !/[\s\0]/.test(value), "Invalid image reference"),
  options: optionsSchema.default(DEFAULT_OPTIONS),
  network: networkSchema, containerUid: containerRuntimeSchema.shape.containerUid, containerGid: containerRuntimeSchema.shape.containerGid,
  env: envSchema,
  cwd: z.string().max(4096),
  readOnlyDirs: z.array(z.string().min(1)).max(128), readWriteDirs: z.array(z.string().min(1)).max(128),
  readOnlyVolumes: z.array(z.string().min(1)).max(128), readWriteVolumes: z.array(z.string().min(1)).max(128),
  volumeDestinations: volumeDestinationsSchema,
}).strict().superRefine((profile, ctx) => {
  try { parseSettings({ image: profile.image, readOnlyDirs: profile.readOnlyDirs, readWriteDirs: profile.readWriteDirs,
    readOnlyVolumes: profile.readOnlyVolumes, readWriteVolumes: profile.readWriteVolumes }); }
  catch { ctx.addIssue({ code: "custom", message: "Invalid or conflicting container grants" }); }
});
export type ContainerProfile = z.output<typeof containerProfileSchema>;
export const profilesSchema = z.array(containerProfileSchema).max(128).refine(profiles => new Set(profiles.map(p => p.id)).size === profiles.length, "Duplicate container configuration IDs");
const field = (key: string, label: string, editor: ServerSettingsField['editor'], extra: Partial<ServerSettingsField> = {}): ServerSettingsField => ({ key, label, editor, effect: "future-launch", ...extra });
export const profileFields: ServerSettingsField[] = [
  field("name", "Name", "text"), field("image", "Image", "text", { choicesEndpoint: "podman.choices.images" }),
  field("options", "Podman run options", "text", { description: "Replaces global defaults entirely; empty means no extra options. No shell expansion. Trusted operator configuration can weaken isolation, bypass grants, expose host resources, or break cleanup. Do not put secrets here." }),
  field("network", "Network", "select", { choices: ["pasta", "slirp4netns", "none"] }),
  field("containerUid", "Container UID", "number", { min: 1, max: 65535 }), field("containerGid", "Container GID", "number", { min: 1, max: 65535 }),
  field("cwd", "Default working directory", "text"),
  field("readOnlyDirs", "Read-only directory defaults", "list"), field("readWriteDirs", "Read/write directory defaults", "list"),
  field("readOnlyVolumes", "Read-only volumes", "list", { choicesEndpoint: "podman.choices.volumes.ro" }),
  field("readWriteVolumes", "Read/write volumes", "list", { choicesEndpoint: "podman.choices.volumes.rw" }),
  field("volumeDestinations", "Volume destinations — Override / Fallback / Locked", "object-map", { description: "Per-volume container paths for this named configuration. Override applies only to this profile; absent keys fall back to the legacy global registration. Startup operator destinations and read-only policy are locked and always win. Removing a key resets it to fallback." }),
  field("env", "Environment variables", "list"),
  field("id", "Stable ID", "text"),
];
