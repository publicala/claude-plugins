# publicala/claude-plugins

The Claude Code plugins we use every day at [Publica.la](https://publica.la), shared in public. Add the marketplace once, then install any plugin by name:

```text
/plugin marketplace add publicala/claude-plugins
/plugin install bonsai@publicala
/plugin install blueprint@publicala
/plugin install cloud-artifacts@publicala
```

## Plugins

### bonsai

Every CLAUDE.md starts small and grows a line per mistake, until most of it is noise every session pays for. bonsai keeps it small on purpose: it grows rules from real review findings, turns the ones a tool can enforce into checks, and prunes the rest with evidence.

| Skill | Role |
| --- | --- |
| `/bonsai:intake` | Records verified evidence from PR review threads outside the repo, shared only with `--export` |
| `/bonsai:feed` | Adds rules from observed patterns (commits, in-session corrections, intake entries) |
| `/bonsai:bake` | Converts crystallized rules into automated checks and removes the prose |
| `/bonsai:guard` | Turns one review round's findings into checks, each its own PR from the default branch |
| `/bonsai:audit` | Prunes and verifies what remains, every cut backed by evidence |
| `/bonsai:split` | Moves what remains to the load scope of the sessions it governs |

See [plugins/bonsai](plugins/bonsai) for when to run each one.

### blueprint

Blueprint is publica.la's house style for engineering visuals. The plugin holds the style once, with the renderer, for every skill that draws in it.

| Skill | Role |
| --- | --- |
| `/blueprint:diagram` | Renders standalone figures, spec sheets, social cards and 16:9 slides to PNG and PDF from small HTML sources |
| `/blueprint:walkthrough` | Makes a short, silent video (about 30 s, 1920x1080) that explains a change, scene by scene, with a contact sheet and a player page |

See [plugins/blueprint](plugins/blueprint) for details.

### cloud-artifacts

A cloud session can't download a private repository's releases. cloud-artifacts installs private skills and CLIs at session start from an artifact store you host, with the store's token in the environment's network secret, so the token never enters the session. See [plugins/cloud-artifacts](plugins/cloud-artifacts) for the setup.

## Contributing

Everything listed here is distributed publicly. Additions and changes need approval from `@publicala/public-repo-owners` (enforced by a repository ruleset). Plugins live in this repo under `plugins/`, and shared content inside a plugin lives once, in its `references/` directory, for every skill to link.

## Development

Scripts are TypeScript run with [Bun](https://bun.sh), at the version `packageManager` in `package.json` pins. One gate also runs the `claude` on your PATH, so install [Claude Code](https://code.claude.com/docs/en/setup) too. CI runs the release that `.github/scripts/install-claude-code.sh` pins. Install the toolchain once, then run every gate CI runs:

```bash
bun install
bun run check
```

`bun install` also installs the packages of plugins that carry their own (`postinstall` in `package.json`), and the git hooks (`lefthook.yml`): a commit fixes what Oxlint can in its staged TypeScript, formats its staged files with oxfmt and its staged shell scripts with shfmt, and lints its staged Markdown with markdownlint. `bun run check` runs oxfmt and shfmt, Oxlint with type-aware rules, ShellCheck with the settings in `.shellcheckrc`, `tsc` (twice: the Bun scripts, then the page scripts against the DOM in `tsconfig.browser.json`), the JSON validation (every `*.json` and `*.jsonc` parses), the plugin validation (relative links in every Markdown file, each SKILL.md's frontmatter and bundled paths, every `plugin.json` against the marketplace and the root `postinstall`, no plugin path above its root, no file at a name Claude Code reserves at a plugin's root (`.mcpb-cache`, where it unpacks MCP bundles, and the install records install leaves out), and every plugin symlink still working once install copies the plugin from a marketplace clone), `claude plugin validate` on a copy of the marketplace and its plugins as install lays them out from a clone and Claude Code reads them (each error and warning fails it, except the missing `version` that CLAUDE.md asks for and the plugin directory's listing checks: README, license and icon), markdownlint (the Markdown structure), the prose check (the mechanical writing rules in [CLAUDE.md](CLAUDE.md)), the restricted-names check (no file or path names a private project, matched by SHA-256 so the names stay out of this repo), and the tests with a coverage floor (`bunfig.test.toml`).

## License

MIT
