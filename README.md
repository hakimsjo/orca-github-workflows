<p align="center">
  <img src="assets/icon.png" alt="Plugin icon" width="96" height="96" />
</p>

# GitHub Workflows — Orca plugin

An [Orca](https://orca.dev) sidebar panel and status bar item for **GitHub Actions workflows**: what is running, what is queued and what is failing across your repositories.

This is a community plugin. It is not made or endorsed by GitHub or Orca.

![The Failed tab, showing a failed run with its jobs and runners](assets/screenshot-failed.png)

> **It can change things on GitHub.** The panel has buttons that **re-run failed jobs** and **cancel running workflows**. They act at once, without a confirmation step, with the permissions of your `gh` account.

## What it shows

- **Active:** running and queued runs.
- **Failed:** failures where the latest run of that workflow and branch has not succeeded since.
- **All:** recent runs, filtered by repository, status or branches open in Orca.
- **Repos:** one card per repository with its latest run.
- **Jobs:** expand a run to see its jobs, the runner each job is on, and running or failed steps.
- A **Workflows** item in the status bar. Hover it for counts and the names of active and failing repositories.

The repository list is either the GitHub repositories open in Orca (default), or the most recently pushed repositories (up to 10) of your personal account or of one of your organizations.

## Requirements

- Orca 1.4.259 or later, desktop app, with plugins turned on (Settings → Plugins).
- `git`, and [GitHub CLI (`gh`)](https://cli.github.com/) installed and signed in:

```bash
gh auth login
```

- Projects stored on this computer, with a `github.com` remote. Projects on remote hosts are skipped.
- Re-running and cancelling need write access to the repository.

The plugin looks for `gh` and `git` in the usual install folders on macOS, Linux and Windows, then on `PATH`. `GH_PATH` and `GIT_PATH` override this. It has been used on macOS only; Linux and Windows have not been tested on a real machine.

## Installation

```bash
orca plugin install hakimsjo/orca-github-workflows
```

The plugin runs code, so Orca first lists the access it asks for and prints an approval fingerprint. If you accept, run:

```bash
orca plugin install hakimsjo/orca-github-workflows --approve <fingerprint>
orca plugin open hakimsjo.github-workflows --panel workflows
```

On Linux the command is `orca-ide`.

## Settings

Under **Settings → Plugins → GitHub Workflows**:

| Setting | Default | Range | Description |
| --- | --- | --- | --- |
| `pollIntervalSeconds` | `120` | 30–600 | Seconds between fetches when nothing is running. While a run is active or queued it is 30. |
| `runsPerRepo` | `10` | 3–25 | Recent runs fetched per repository. |
| `includeHiddenProjects` | `false` | | Include projects hidden in Orca's sidebar. |

Every fetch is one API call per repository, plus a few for your account and organizations, and counts against your GitHub rate limit. When GitHub rate limits you, the plugin pauses and shows when it will try again.

## Access and data

**Access Orca asks you to approve:**

- `trusted-worker`: a Node.js process running with your user account's access to your machine.
- `workspace:read`: your projects and workspaces, and notifications when they change.
- `storage:own` and `settings:own`: the plugin's own storage and settings.

**What it reads:**

- Project and workspace names, paths and branches from Orca.
- Git remotes of your projects (`git remote -v`).
- Through `gh`: your account name, your organizations, their recently pushed repositories, workflow runs, jobs, steps and runner names.

**What it changes:** only when you press the button, it runs `gh run rerun` (failed jobs) or `gh run cancel`.

**What it stores:** the latest results and your selected organization, in the plugin's own storage on your machine. These results include repository names, branches and run titles.

It has no analytics. It does not read or store your GitHub token; `gh` handles sign-in.

## Development

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
orca plugin dev load .

# Type check (orca plugin dev load writes the Orca types to .orca/)
npm install --no-save typescript@5 @types/node@22
npx tsc -p .
```

- `orca-plugin.json` — manifest
- `src/worker.ts` — finds repositories, runs `gh`, updates the status bar, handles actions
- `src/github.ts` — parsing and snapshot helpers
- `src/panel.tsx` — panel UI
- `src/protocol.ts` — contract between panel and worker

## License

[MIT](LICENSE) © 2026 Hakim Sjöström
