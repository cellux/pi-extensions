# Cellux Pi Agent Sandbox

Routes Pi's built-in workspace tools through a session-scoped Docker container.

## Development

From a project that Pi should work on:

```bash
pi -e /home/rb/projects/agent-sandbox/extensions/cellux-pi-agent-sandbox/index.ts
```

The extension starts `cellux/agent-sandbox:latest`, bind-mounts the project at
`/workspace`, and removes the container during Pi's `session_shutdown` event.

Set `CELLUX_PI_SANDBOX_IMAGE` to use a different locally available image.

## Scope

The extension replaces Pi's `read`, `write`, `edit`, `bash`, `grep`, `find`, and
`ls` tools, and routes interactive `!` commands through the same container.
Its own TypeScript code runs on the host so it can invoke the Docker CLI.

The container uses the host network with network access enabled, starts with no
user-requested host-path mounts, only `CAP_PERFMON` and `CAP_SYS_PTRACE` enabled
for profiling, `no-new-privileges`, an unconfined seccomp profile so
`perf_event_open` is available, a 512-process limit, and no Docker socket. If
the host has
`/dev/snd` is not passed through; audio clients should use PipeWire. If the
host's PipeWire daemon is listening on its standard `pipewire-0` socket, that
socket is mounted at `/tmp/pipewire-0` in the container and `PIPEWIRE_REMOTE`
is set to that path. When available, the host X11 socket directory and display
variables are passed through, and the host Xauthority file is staged at
`/tmp/agent-sandbox/Xauthority` with `XAUTHORITY` set accordingly. When a
Wayland socket is available, it is mounted at `/tmp/wayland-0` and
`WAYLAND_DISPLAY` is set to that path. If `/dev/dri` is available, it is
also passed through with the numeric device GIDs so hardware-accelerated GUI
clients can use the host DRM devices. If `/dev/kvm` is available, it is passed
through with its numeric device GID so the ordinary `sandbox` user can use KVM
acceleration for QEMU. Other extensions can request
non-interactive commands inside the active container through the
`cellux:sandbox:exec` event bridge. Extensions can also register generic
pre-write file validators through the `cellux:sandbox:edit-validator:register`
event; a registration contains an `id`, an `extensions` array, and a
`validate(path, content)` function returning `{ok: true}` or
`{ok: false, message}`. Validators receive the container path and proposed
content, and a failed result prevents the edit write. The current project is a writable bind mount, so edits below
`/workspace` intentionally affect the host checkout. Each session also gets a
host-backed temporary directory mounted read-only at `/tmp/agent-sandbox`;
tool output files are stored below `/tmp/agent-sandbox/tool-outputs` and removed when the
session ends. Host skills from `~/.pi/agent/skills` are materialized there with
symlinks resolved, and are available in the container at
`/tmp/agent-sandbox/skills`. Pi continues to discover the original host skill
paths, while sandbox path translation maps reads to the staged copies. To make
a repository skill available in the sandbox, link it from the host user's
`~/.pi/agent/skills` directory, for example:

```bash
mkdir -p ~/.pi/agent/skills
ln -s /path/to/repository/skills/playwright ~/.pi/agent/skills/playwright
```

If the Pi host user's
`~/.m2` directory exists, it is also mounted read-write at
`/home/sandbox/.m2`, so Maven-compatible clients use the host cache through
the container user's normal home-directory location. Likewise, an existing
host `~/.cargo` directory is mounted read-write at `/home/sandbox/.cargo` for
Cargo-compatible clients.

## Agent approval tools

The agent can use `request_host_mount` when it needs an additional privilege.
It can request a host directory, regular file, or Unix socket. The invocation
displays the resolved host path and read/write mode, and no change is made
unless the user approves the prompt. Approval restarts the session container
with the requested mount; a denied request leaves it unchanged. Mounts default
to read-only access; socket mounts must explicitly request read-write access.

These tools are intended for the agent. The slash commands below remain direct
user controls and therefore do not display an additional approval prompt.

## Commands

- `/mount <host-path> [ro|rw] [--target <sandbox-path>]` bind-mounts a
  host directory, file, or Unix socket into the sandbox and restarts it. `ro`
  is the default; socket mounts require `rw`. Without `--target`, it is mounted
  under `/host`; an absolute `--target` path overrides that destination. Host
  path completion is available for the path argument. This is a direct user
  control; agent requests should use
  `request_host_mount` instead.
- `/umount <host-path>` removes one of the paths mounted with `/mount` and
  restarts the sandbox. Its completion list contains current mount paths.

Mount choices are session state, including across extension reloads.
