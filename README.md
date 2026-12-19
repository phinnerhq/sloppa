<p align="center"><img src="public/floppa/stare.webp" alt="Floppa" width="160"></p>

# sloppa

Simple tools for your agentic slop.

Sloppa is a self-hosted dashboard and CLI for you and your coding agents.

- **Publish a site and keep the same link.** Run `sloppa publish ./site --name hello` whenever you update it. You can also share a specific revision or roll back.
- **Put screenshots in a pull request.** Run `sloppa artifact upload -c "owner/repo #42" before.png after.png` and paste the Markdown into your PR.
- **Show someone work in progress.** Run `sloppa preview run -b -- bun run dev` to share a live preview for 8 hours. Add `--ttl 7d` for a week or `--ttl never` to keep it live while the dev server runs.
- **Give your agents the same instructions and skills across machines.** Review changes with `sloppa agents sync --dry-run`, then apply them with `sloppa agents sync`. It keeps one copy in `~/.agents` and links Claude Code, Codex, OpenCode and Antigravity to it, creating their config folders if needed.

## Install

One binary includes the server and CLI. On Linux x64 or Windows x64 with Git Bash, use `curl` and `jq` to install or update it.

```sh
curl -fsSL https://github.com/phinnerhq/sloppa/releases/latest/download/install.sh | bash
```

Add `~/.local/bin` to your PATH or set `SLOPPA_INSTALL_DIR` to choose another directory. You can also download the binary from [Releases](https://github.com/phinnerhq/sloppa/releases).

## Try it locally

In an empty directory, start the server with a demo login.

```sh
BOOTSTRAP_USERNAME=demo BOOTSTRAP_PASSWORD=demo \
  SITE_ORIGIN=http://pages.localhost:4100 PREVIEW_ORIGIN=http://preview.localhost:4101 \
  sloppa serve
```

Sign in at [127.0.0.1:4100](http://127.0.0.1:4100) with `demo` / `demo`. Omit both bootstrap variables on later starts.

Open [Machines](http://127.0.0.1:4100/machines), click **make a setup command** and run the command in a second terminal.

Publish your first page.

```sh
mkdir site
echo '<h1>Hello, world!</h1>' > site/index.html
sloppa publish ./site --name hello
```

Open the URL Sloppa prints. Edit `site/index.html`, run the same publish command again and refresh the page. The link stays the same. Each publish replaces the entire site.

These local links work only on your machine. On a shared server, anyone who can reach the URL can read published files.

See [server settings](.env.example), the [agent skill](skills/sloppa/SKILL.md) or `sloppa --help`.
