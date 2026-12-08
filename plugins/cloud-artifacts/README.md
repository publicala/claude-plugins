# cloud-artifacts

A Claude Code cloud session can't download a private repository's releases: the GitHub proxy only serves the repositories attached to the session. This plugin installs private skills and CLIs at session start from an artifact store you host, and the cloud environment's network secret carries the store's token, so the token never enters the session. It can also apply each person's own layer on top of a shared environment.

## What it does

The SessionStart hook reads the latest release of each package in `CLOUD_ARTIFACTS_PACKAGES`, downloads the archive for the session's platform, checks its SHA-256 against the manifest and unpacks it under `~/.local/share/cloud-artifacts/{package}/{version}`. A version already there skips the download. Then it links:

- **Skill**: the package directory into `~/.claude/skills/{package}`, when it has a `SKILL.md`
- **Executables**: each file of its `bin/` into `~/.local/bin`

An upgrade removes the links the previous version created, so an executable a release drops stops resolving. When `~/.local/bin` isn't on `PATH`, the hook adds it for the session's commands.

The hook reports one line per package as session context, asks Claude Code to scan for skills again so a skill it linked works from the first prompt, and exits 0 even when the store is down. The installs share a 100-second budget, inside the hook's 120-second timeout, and a package that doesn't fit is reported as skipped. A real directory or file already at a link's path stays untouched.

## Set up a cloud environment

1. **Setup script**: install the plugin.

   ```bash
   claude plugin marketplace add publicala/claude-plugins
   claude plugin install cloud-artifacts@publicala
   ```

2. **Environment variables**:

   ```text
   CLOUD_ARTIFACTS_URL=https://artifacts.acme-books.example
   CLOUD_ARTIFACTS_PACKAGES=report-cli,catalog-skill
   ```

3. **Network secrets**: one secret for the store's host, with the `Authorization` header, the `Bearer` prefix and the store's read token as the value.

The setup script can't do the install itself, because the agent proxy adds network secrets only to requests made after Claude Code starts. Set `CLOUD_ARTIFACTS_TOKEN` to send a token directly, outside a cloud session.

## The store

The store answers three reads, each with `Authorization: Bearer <token>`:

| Request                                   | Answer                        |
| ----------------------------------------- | ----------------------------- |
| `GET {url}/v1/{package}/latest`           | The latest release's manifest |
| `GET {url}/v1/{package}/{version}/{file}` | A file the manifest lists     |

A manifest lists one archive per platform (`linux-x86_64`, `linux-arm64`, `macos-arm64`):

```json
{
  "package": "report-cli",
  "version": "1.4.0",
  "files": [
    {
      "name": "report-cli-v1.4.0-linux-x86_64.tar.gz",
      "platform": "linux-x86_64",
      "sha256": "<64 hex characters>",
      "size": 4194304
    }
  ]
}
```

Each archive holds one top-level directory named after the package. Package names use lowercase letters, digits and hyphens.

## Personal layers

A shared cloud environment gives every member the same setup. A layer adds one person's own: their skills, commands, executables and instructions, in their sessions only.

Set `CLOUD_LAYERS=1` on the environment, and the second SessionStart hook reads the email of the session's Claude account, takes its local part as the layer's id, and applies the store's package `env-layer-{id}`. For `ada@acme-books.example`, that's `env-layer-ada`. A local part with anything other than lowercase letters, digits and hyphens gets no layer.

The package holds a `manifest.json` at its top, with paths inside the package:

```json
{
  "package": "env-layer-ada",
  "version": "1.3.0",
  "skills": ["repos/catalog-tools/.claude/skills"],
  "plugins": [{ "name": "notes", "path": "plugins/notes" }],
  "bin": [{ "name": "catalog", "run": "repos/catalog-tools/catalog", "with": "php" }],
  "claude_md": "CLAUDE.md"
}
```

The hook unpacks it under `~/.local/share/cloud-layers/env-layer-{id}/{version}`, then:

- **Skills**: links each skill into `~/.claude/skills`. A folder with a `SKILL.md` is one skill, and any other folder holds one skill per subfolder.
- **Plugins**: links each plugin's skills into `~/.claude/skills` and its commands into `~/.claude/commands`. A plugin installed during a session loads only in the next one, and a cloud session starts on a fresh machine, so a layer's plugin brings its skills and commands. Its hooks, agents and MCP servers need the plugin in the environment's settings.
- **Executables**: writes a command into `~/.local/bin` that runs the file. `"with": "php"` runs it with `$CLOUD_LAYERS_PHP`, or `php` when that's unset.
- **Instructions**: hands `CLAUDE.md` to Claude as session context.

Claude Code reads `${CLAUDE_SKILL_DIR}` in a linked skill as the link's path, and leaves `${CLAUDE_PLUGIN_ROOT}` as it is outside a plugin. The hook writes the real paths into each linked `SKILL.md` and command first, so a skill that reads `${CLAUDE_SKILL_DIR}/../references` still finds its files.

A later version removes what the earlier one linked and dropped. A skill, command or executable someone else put there stays untouched, and the hook names it. When the store can't answer, the hook applies the highest version already unpacked. An account with no published layer gets nothing, silently.

Every run writes `~/.local/state/cloud-layers/applied.json`: the account, the version, what was linked, what was skipped and why. It never leaves the machine.

| Variable | Effect |
| --- | --- |
| `CLOUD_LAYERS` | `1` turns the layer hook on |
| `CLOUD_LAYERS_DOMAIN` | Applies layers only to accounts of this email domain |
| `CLOUD_LAYERS_PHP` | The PHP a `"with": "php"` command runs |
| `CLOUD_LAYERS_BUDGET_SECONDS` | The download's time budget, 45 by default, inside the hook's 60 |

## Requirements

`curl`, `jq`, `tar` and `sha256sum` (or `shasum`) on `PATH`. A cloud session has all four.
