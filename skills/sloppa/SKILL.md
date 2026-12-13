---
name: sloppa
description: Use Sloppa to run and manage live previews in the background, publish persistent static previews and files, attach artifacts to a PR, or sync agent instructions and skills.
---

# sloppa

Check the active machine with `sloppa whoami`. Keep setup links private. Use `--help` on any subcommand.

## Publish

Inspect the files first. Anyone with the link can read them.

- **Site** — `sloppa publish ./site --name handbook --json`. Reusing a name replaces the whole site. Check `sloppa ls handbook` before updating. Share `url` for future updates or `pinnedUrl` for this revision. Verify the page and direct data links such as `index.json`.
- **One-off** — `sloppa publish report.pdf` prints a pinned link.
- **PR** — `sloppa artifact upload -c "owner/repo #42" before.png after.png` prints ready-to-paste Markdown. Use the actual PR label.

## Previews

**Live preview.** Check `sloppa preview list --json` for an existing preview of the project. To start one in the background, choose a project-specific name and substitute the project’s dev command.

```sh
sloppa preview run --background --name demo -- bun run dev
```

The dev server receives `HOST` and `PORT`. Sloppa waits up to 60 seconds for readiness, prints the URL on stdout and reports the preview ID, expiry and local worker PID on stderr. Verify the URL before sharing it. For startup logs, run without `--background` and wait for `preview_ready` on stderr.

Keep the machine online. Live previews reconnect automatically and expire after 8 hours by default. Use `--ttl 7d` for a week or `--ttl never` to keep the preview available while the command runs. Reusing the name replaces the preview at the same URL. If you need the same fixed port, stop the old preview first. Stop it with `sloppa preview stop demo` or pass its ID.

**Persistent static preview.** To keep a link working after the dev server stops, build the site and publish its output directory with `sloppa publish ./dist --name demo --json`. Republish to update the same URL.

## Sync

Run `sloppa agents sync --dry-run` and review what would change before applying with `sloppa agents sync`. Shared instructions and skills affect other machines on their next sync.
