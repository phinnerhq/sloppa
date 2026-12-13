---
name: sloppa
description: Use the Sloppa CLI to publish a site or file, attach artifacts to a PR, share a dev server, or sync agent instructions and skills.
---

# sloppa

Check the active machine with `sloppa whoami`. Keep setup links private. Use `--help` on any subcommand.

## Publish

Inspect the files first. Anyone with the link can read them.

- **Site** — `sloppa publish ./site --name handbook --json`. Reusing a name replaces the whole site. Check `sloppa ls handbook` before updating. Share `url` for future updates or `pinnedUrl` for this revision. Verify the page and direct data links such as `index.json`.
- **One-off** — `sloppa publish report.pdf` prints a pinned link.
- **PR** — `sloppa artifact upload -c "owner/repo #42" before.png after.png` prints ready-to-paste Markdown. Use the actual PR label.

## Preview

Start `sloppa preview run -- bun run dev` in the background, substituting the project’s dev command. The child gets `HOST` and `PORT`. Wait for `preview_ready` on stderr, check the URL and keep the process alive.

## Sync

Run `sloppa agents sync --dry-run` and review what would change before applying with `sloppa agents sync`. Shared instructions and skills affect other machines on their next sync.
