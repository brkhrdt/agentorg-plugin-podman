# Named Podman volumes: implementation plan

This document describes persistent Podman named-volume grants alongside the existing host-directory grants. A Containerfile `VOLUME` declaration is not enough: it creates an anonymous volume per container, does not share one volume among agents, and the plugin launches containers with `--rm`. The plugin must explicitly attach persistent named volumes at runtime.

## Goals and terminology

- A **named volume** is a rootless Podman volume managed by the same Podman user as the AgentOrg server. It is not a host-directory grant and agents never receive a Podman socket or control API.
- Agent settings expose two arrays in `settings.extensions.podman`:
  - `readOnlyVolumes: string[]`
  - `readWriteVolumes: string[]`
- Entries are stable volume names, not filesystem paths or arbitrary `source:target` strings. Empty arrays mean no access. Supplying either array replaces the volume grants just as directory grant updates do.
- Directory and volume grants remain separate capabilities. Volume access does not cover `cwd`, and directory access does not imply volume access.
- Named volumes survive container stop/removal. Pi session history continues to use AgentOrg's existing per-agent session mount; it should not be moved into a shared volume by default.

## Volume names, targets, and trusted configuration

A Podman volume name alone does not specify where it appears in a container. The implementation must provide a trusted mapping from each selectable volume to a container destination. Do not accept arbitrary mount destinations, mount options, or Podman flags from agent settings.

Implemented contract (revised to avoid a per-volume server/plugin allowlist):

1. The operator creates/initializes volumes with Podman outside agent settings, using the same rootless Podman user as the server.
2. `podman.volumes` discovers all existing plain local volumes without driver options. No labels, custom plugin modules, per-volume plugin entries or server restarts are required. The client-only catalog includes other applications' volumes; discovery never grants access.
3. A trusted client can register a legacy global fallback through `podman.volume.configure({name, destination})`; registrations are persisted in Podman server settings and restored before recovery. Registration is not an agent grant.
4. Scoped destinations are stored as sparse `defaultVolumeDestinations` and per-profile `containers[i].volumeDestinations` maps. A revision-fenced settings update may edit all maps atomically; map edits never modify `volumeRegistrations`. Default maps apply only to Default assignments, never named profiles. A removed key falls back to the legacy global registration.
5. Destination resolution is startup operator mapping/RO policy first, then the selected assignment's server-derived map snapshot, then the legacy global registration. A missing final destination fails closed. Agents cannot call registration/edit endpoints or provide destination maps/snapshots.
6. Each granted volume is mounted at its resolved destination with `ro` or `rw` access. Reject duplicate names, overlapping granted destinations, conflicting directory/volume destinations, invalid names, and protected/runtime destinations.

Optional operator plugin configuration supplies destination defaults and read-only policies, but is not an eligibility allowlist. Do not infer destinations from volume names. Volume identity is its exact Podman name: replacing a volume while retaining its name is accepted on the next launch. The legacy global registration can be changed with its explicit revision-fenced endpoint. Scoped maps are changed only through trusted, revision-fenced server-settings updates. Selected profile maps are snapshotted by the server during trusted assignment; restarts and ordinary modifications keep the snapshot, while reselecting at the current revision adopts edits/resets. Children inherit the parent's snapshot. Agents cannot supply or change snapshots. Operator mappings remain authoritative and locked. Schema migration initializes absent maps while preserving old global registrations and old agents' legacy fallback behavior. Existing `podman-volume-pins.json` files are unused and left untouched; no migration or cleanup occurs.

## Live operator volume defaults

The server's `readOnlyVolumes` and `readWriteVolumes` settings are live launch
baselines, not merely draft suggestions. Their exact volume names are mounted on
every future container launch, including agent-created descendants. Operator mode
wins any name collision with profile or agent grant snapshots, and the baseline is
never written into agent settings. Updating defaults does not restart running
containers; the next explicit launch/restart validates against current defaults.
Removing a default removes that baseline mount on the next launch, while an
independently persisted and authorized extra grant remains governed by ordinary
delegation checks. RW defaults are a global shared-storage authorization: all
containers mounting that named volume can mutate the same contents. Prefer RO
unless organization-wide shared writes are intended.

## Authorization and delegation

Use the same grant rules as directory delegation, independently for volumes:

- A child receives no volume grants implicitly; volume arrays are not copied from its parent. When it inherits a container assignment, it retains the parent's server-derived destination snapshot.
- Adding or escalating a volume grant requires both the calling agent and the target's direct parent to hold sufficient access to that same volume.
- Read/write may delegate read/write or read-only. Read-only may delegate only read-only. Neither grant permits access to an ungranted volume.
- Agents cannot change the image or the trusted volume-to-destination mapping.
- Grant replacement/revocation must use the same checks that prevent leaving existing descendants with more volume access than their ancestor chain permits.
- Client-side create/modify remains trusted to select any eligible volume; agent-initiated child creation/modification is subject to the delegation checks.

Authorization uses exact volume names, not path prefixes or substring matches. Revalidate grants at launch, including that the volume still exists and is eligible. Durable client mappings or current operator policy preserve destination and RO policy across server restarts. A fresh device/inode manifest is captured for every launch and checked by the startup gate against the actual mount destination and mode; replacement after manifest capture is rejected.

## Runtime and lifecycle

- Attach each configured named volume with an explicit `ro` or `rw` mode in the final `podman run` command. Keep the existing private namespaces, UID mapping, dropped capabilities, and no-new-privileges behavior.
- Resolve and inspect volumes through the configured Podman executable. Never mount the Podman graph root directly as a directory grant. Missing or ineligible volumes fail; same-name replacement before a new launch is accepted with a fresh device/inode manifest. No volume is implicitly created.
- Extend the launch validator so later plugins cannot alter, omit, or add volume mounts. Keep volume mount arguments host-owned, like the existing directory bind arguments.
- The startup entrypoint gate verifies directory/socket bind identities and the per-launch named-volume device/inode, destination and mode manifest before starting the harness. Do not weaken these checks.
- `--rm` removes the container, not a named volume. Stopping an agent must not delete a volume. Volume deletion should be a separate trusted operator action and must not happen as part of agent stop/removal or image propagation.
- Multiple agents using the same read/write volume see and can modify the same files concurrently. Document this prominently; use read-only access when agents only need shared configuration. Pi token refresh/config writes may require read/write access.

## Seeding a volume from host `~/.pi`

For Pi configuration, an operator can create an eligible volume mapped to `/home/pi/.pi`, then perform an explicit one-time copy of the host `~/.pi` contents into it using a temporary trusted helper container. Set ownership/permissions for the image's configured UID/GID (default 1000). The seed step must:

- copy directory contents, including dotfiles, without printing credential contents;
- be explicit and idempotent (never overwrite an already initialized volume without confirmation or a deliberate reset option);
- avoid storing the host path or credential contents in the image, build context, logs, or agent settings;
- document that this is a snapshot, not ongoing synchronization with host `~/.pi`;
- document that all containers granted this volume can read its credentials, including their in-container tools; read-only controls writes, not reads.

Image builds should remain credential-free. Rotating host credentials requires reseeding the volume or otherwise updating its contents. If the volume is shared read/write, one agent's changes are visible to all other agents using it.

## API, capabilities, and validation

- Extend the strict Podman settings schema and normalization/launch code with the two volume arrays. Validate names against Podman output and inspected plain-local identities; require a client-registered destination or optional operator default before granting access; never pass unchecked strings to a shell (use argv arrays).
- Advertise volume grant support, volume-list and client-only destination-registration endpoints through Podman's capability descriptor. The endpoint is client-only and returns selectable names plus safe display metadata/destination/access hints, never volume contents, mountpoint host paths, or credentials.
- Add tests for eligible/ineligible volumes, missing/replaced volumes, duplicate/conflicting targets, read-only/read-write mount arguments, persistence after container removal, image inheritance, and RO/RW delegation (including ancestor revocation rules).
- Update API examples and docs to make clear that these are shared persistent stores, not per-agent session storage.

## TUI behavior

Add `readOnlyVolumes` and `readWriteVolumes` fields next to the directory grant fields. Keep their values as string arrays in the API; do not ask users to edit JSON.

Use a reusable volume-list editor similar to the directory list editor:

- Show current grants with add and remove actions. Profile destination overrides are edited in the profile's sparse `volumeDestinations` map; do not expose the global destination edit from a named profile's volume list.

- On add/edit, request eligible volume choices from the server-side Podman endpoint, then fuzzy-filter the names as the user types.
- Arrow keys move the highlighted choice; Enter stages it; Escape cancels. Tab may stage/complete the highlighted volume, matching the directory completion interaction.
- Filter and selection operate on server-reported volume names, not the TUI machine's local Podman installation.
- Display registered destination and trusted description where useful without exposing host mountpoint paths. If an existing volume has no destination, prompt the trusted user for an absolute container path and register it through the client-only endpoint before staging the grant.
- Preserve draft values on discovery errors and allow no arbitrary volume names or destinations to bypass server validation.
- Keep the legacy global destination edit explicitly server-wide, with old/new values, affected-agent disclosure, and a settings revision fence. Scoped map changes use revision-fenced server-settings forms and never auto-restart agents. Reset removes a map key, restoring fallback. A stale settings draft must conflict or refresh.

The TUI must not duplicate plugin-advertised fields: either use specialized Podman fields (as it currently does for directory grants) or fully reusable plugin field descriptors, but not both.

## Acceptance criteria

1. A trusted client can grant an existing eligible named volume read-only or read/write to an agent.
2. The volume is mounted at its trusted destination with the requested mode and survives container restart/removal.
3. An agent can delegate only the same volume permissions it holds and its direct parent permits; RW can be reduced to RO, never the reverse.
4. TUI users can discover, fuzzy-filter, arrow-select, stage, and remove volume grants without entering JSON or arbitrary host paths.
5. Unsupported volume drivers/options, missing volumes, invalid destinations and unauthorized delegation fail closed. Same-name volume replacement is accepted before a subsequent launch; substitution after manifest capture fails the gate. Ordinary host-created volumes require neither labels nor plugin configuration.
6. Pi `~/.pi` can be seeded from the host into a named volume without adding credentials to the image or build context, with explicit documentation of shared access and snapshot/rotation behavior.
