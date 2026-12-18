# cloud-artifacts

A Claude Code cloud session can't download a private repository's releases: the GitHub proxy only serves the repositories attached to the session. This plugin installs private skills and CLIs at session start from an artifact store you host, and the cloud environment's network secret carries the store's token, so the token never enters the session. It can also apply each person's own layer on top of a shared environment.

## What it does

The SessionStart hook reads the latest release of each package in `CLOUD_ARTIFACTS_PACKAGES`, downloads the archive for the session's platform, checks its SHA-256 against the manifest and unpacks it under `~/.local/share/cloud-artifacts/{package}/{version}`. A version already there skips the download. Then it links:

- **Skill**: the package directory into `skills/{package}` under `CLAUDE_CONFIG_DIR` (default `~/.claude`), when it has a `SKILL.md`
- **Executables**: each file of its `bin/` into `~/.local/bin`

An upgrade removes the links the previous version created, so an executable a release drops stops resolving. When `~/.local/bin` isn't on `PATH`, the hook adds it for the session's commands.

The hook reports one line per package as session context, asks Claude Code to scan for skills again so a skill it linked works from the first prompt, and exits 0 even when the store is down. The shared installs use a 100-second budget and the layer download 45 seconds. Both also stop at one deadline 10 seconds before the SessionStart hook's 180-second timeout, which would discard the whole report. The hook reports skipped packages when the install runs out of time. The installer skips link paths that someone else has filled with a regular file or directory.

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

## Setup script revision

When `/etc/cloud-artifacts/setup-revision` holds a 64-character hex revision, the hook sends `PUT {url}/v1/setup-revisions/{revision}` in the background at session start. It prints nothing and ignores the answer. A setup script writes the file, so the store can show which revision of the environment's setup script sessions start from. `CLOUD_ARTIFACTS_SETUP_REVISION_FILE` names another file.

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

A shared cloud environment gives every member the same setup. A layer adds one person's own: their skills, commands, executables, instructions and boot script, in their sessions only.

Set `CLOUD_LAYERS=1` and `CLOUD_LAYERS_DOMAIN=acme-books.example` on the environment. After installing shared packages, the SessionStart hook reads the Claude account's email from the profile's `.claude.json` (in `CLAUDE_CONFIG_DIR` when it's set and not empty, `~/.claude.json` otherwise) and uses its local part to look up `env-layer-{id}`. For `ada@acme-books.example`, that's `env-layer-ada`.

The hook lowercases the email and `CLOUD_LAYERS_DOMAIN` before it compares them. It requires an exact domain match and a local part made of lowercase letters, digits and hyphens that doesn't start with a hyphen. When the domain is missing or the account belongs to a different domain, the hook clears any previous layer entries and records why it skipped the layer.

The package holds a `manifest.json` at its top. All paths must resolve inside the package.

```json
{
  "package": "env-layer-ada",
  "version": "1.3.0",
  "skills": ["repos/catalog-tools/.claude/skills"],
  "plugins": [{ "name": "notes", "path": "plugins/notes" }],
  "marketplace": "cloud-layer",
  "bin": [{ "name": "catalog", "run": "repos/catalog-tools/catalog", "with": "php" }],
  "claude_md": "CLAUDE.md"
}
```

The hook unpacks it under `~/.local/share/cloud-layers/env-layer-{id}/{version}`. It checks every manifest section before applying a release and reports paths that lead outside the package. If the manifest is invalid, the hook reports the error and keeps any entries it already installed for the current account.

The layer puts skills and commands under `CLAUDE_CONFIG_DIR`. The default is `~/.claude`.

- **Skills**: links each skill into `skills/`. A folder with a `SKILL.md` is one skill, and any other folder holds one skill per subfolder.
- **Plugins**: in a cloud session (`CLAUDE_CODE_REMOTE=true`), installs each plugin at user scope, so its hooks, agents and MCP servers load along with its skills and commands, all named after the plugin (`/notes:jot`). Elsewhere, and when an install can't happen, links the plugin's skills into `skills/` and each Markdown file under its `commands/` into the same relative path under the profile's `commands/`. Linked entries load in the current session without the plugin's name, and the plugin's hooks, agents and MCP servers don't load.
- **Executables**: writes a wrapper into `~/.local/bin` that runs the file. If a shared executable has the same name, the hook keeps the shared executable and reports the conflict. `"with": "php"` runs the file with `$CLOUD_LAYERS_PHP`, or `php` when that's unset.
- **Instructions**: hands `CLAUDE.md` to Claude as session context.
- **Boot script**: a second SessionStart entry runs the manifest's `boot` script in the background, so the first prompt never waits for it. It waits for the layer hook to record this session start, then runs the script with bash from the package's `repos/` folder (the package root when there's none). `LAYER_DIR` holds the package root and `LAYER_VERSION` the version. The script gets the session's environment and network, the layer's executables on `PATH`, and 5 minutes.

A release with plugins carries `.claude-plugin/marketplace.json` at its top: a marketplace named `cloud-layer` with one entry per plugin, which the manifest names in `marketplace`. Claude Code installs a plugin from its own folder, so every file and link of a plugin stays inside that folder. The hook runs `claude plugin marketplace add` on the release folder and `claude plugin install <name>@cloud-layer` for each plugin, with the `claude` CLI from `PATH` outside `~/.local/bin`, or the native installer's `~/.local/bin/claude` link. It needs Claude Code 2.1.339 or later, which loads a plugin installed during a session into that session. The CLI's output goes to `~/.local/state/cloud-layers/claude-plugin.log`, which the report names and never quotes.

The hook links a plugin's skills and commands, and reports why, when the CLI is missing or older, the release has no `cloud-layer` marketplace, the hook can't write its state folder, an earlier install stays in another profile, or the install fails or runs past the hook's deadline. The next start tries an unfinished install again. When a plugin with the same name is enabled from another marketplace, the hook leaves that one in place and skips the layer's plugin. A plugin that managed settings enable counts too, before Claude Code has installed it: the hook reads `enabledPlugins` from `remote-settings.json` in the profile and from `/etc/claude-code/managed-settings.json` (`CLOUD_LAYERS_MANAGED_SETTINGS` names another file).

A later start on the same machine and version reuses the install and runs no CLI. A new version points the marketplace at its own release, which every installed plugin loads from, and uninstalls the plugins it no longer installs. When a version has no plugins, the layer is off, the account has no release or another account signs in, the hook runs `claude plugin marketplace remove cloud-layer` in the profile that installed it, which uninstalls its plugins. A removal or uninstall that fails stays in `applied.json`, and the next start tries again. A session that already loaded a plugin keeps it, at the version it loaded, until Claude Code starts again.

A boot script runs once per machine and version, whatever its outcome, so a resumed session on the same machine skips it. Its output goes to `~/.local/state/cloud-layers/boots/{package}/{version}/boot.log`, and `boot.json` next to it records the outcome. When the script fails or runs past its limit, the hook wakes Claude with a notice that names the log. The notice never quotes the script's output, which can hold anything the script fetched. A service the script starts in the background keeps running.

Claude Code reads `${CLAUDE_SKILL_DIR}` in a linked skill as the link's path, and leaves `${CLAUDE_PLUGIN_ROOT}` as it is outside a plugin. The hook makes a copy of each `SKILL.md` or command that uses these variables and fills in the package paths for that entry. Plugins that share a source file each get a copy with their own paths.

When the account changes, the hook removes all previous layer entries before it contacts the store. A new version for the same account removes entries it drops. The hook leaves files from other sources in place and reports conflicts.

When the hook can't write the link or the expanded copy of an entry the new version declares, it reports that, and cleanup leaves the earlier version's entry.

If you turn layers off or remove the store URL after the hook records a layer run, the hook removes its entries and records why.

A 404 from the package's `latest` lookup means the account has no published layer. The hook reports this in the session, removes the layer's entries, and blocks fallback until a successful lookup finds a release. For other store failures, including a missing release archive, it uses the newest eligible cached release with a valid manifest and reports the failure and the fallback on one line.

The hook records layer runs and cleanup in `~/.local/state/cloud-layers/applied.json`. This file stays on the machine and lists the account, version, links, the marketplace and each plugin's result, and reasons for any skipped entries.

| Variable | Effect |
| --- | --- |
| `CLOUD_LAYERS` | `1` turns the layer hook on |
| `CLOUD_LAYERS_DOMAIN` | Required when layers are on. Sets the one email domain eligible for layers |
| `CLOUD_LAYERS_PHP` | The PHP a `"with": "php"` command runs |
| `CLOUD_LAYERS_BUDGET_SECONDS` | The layer download's time budget, 45 seconds by default |
| `CLOUD_LAYERS_BOOT_SECONDS` | The boot script's time limit, 300 seconds by default. The hook lowers it to fit its own timeout |

Layers assume one account per home directory.

## Requirements

`curl`, `jq`, `tar` and `sha256sum` (or `shasum`) on `PATH`. Personal layers also use `realpath`, and install plugins with the `claude` CLI. A boot script runs only with `bash` and a `timeout` that takes `--kill-after` on `PATH`, outside `~/.local/bin`, where the layer's commands live.
