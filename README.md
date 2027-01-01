<p align="center"><img src="assets/mascot-v3.png" alt="RPRR mascot: a blonde, masked reviewer inspecting a pull request through a magnifying glass" width="220"></p>

# rprr

Ryan's PR Reviewer is a local-first CLI for reviewing GitHub pull requests through a configurable [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) coding agent. It uses your existing `gh` login.

## What it does

RPRR checks out a pull request at its observed head and asks an ACP agent to review it in a disposable checkout. `review` creates a pending GitHub review by default. `review --publish` submits an existing draft or posts a new non-approving `COMMENT` review; `review --dry-run` previews without posting. `poll` creates drafts for direct review requests, and `drafts` lists locally tracked pending reviews.

## How reviews work

The built-in reviewer traces changed behavior through callers, tests and safeguards. Each diff chunk gets a list of changed paths and Git statuses to help the agent investigate related changes across files. The list excludes paths matched by `review.excludePaths`, marks files omitted for size and prioritizes the current chunk within 16 KiB. If the agent rejects the prompt size, RPRR retries without the list before splitting the discovery diff.

RPRR validates inline locations and removes identical candidates. For each chunk with remaining candidates, it starts a fresh session with the same agent to challenge them together. Custom prompts and skills apply to discovery only. Verification is automatic and uses built-in instructions. Chunks with no candidates need no second session.

Only confirmed findings are eligible for publication. RPRR sorts them by severity and applies `review.maxFindings` to the combined result. Discovery and verification share the `review.timeoutSeconds` deadline, which defaults to 45 minutes on new installations. Existing configurations keep their timeout. Run `rprr config set review.timeoutSeconds 2700` to update one. If verification fails, times out or leaves a candidate without a valid verdict, RPRR stops before posting. Submitting an existing current draft with `--publish` does not regenerate it.

### Review progress

During `review` and `poll`, RPRR writes progress to stderr when the stage or chunk changes and every 30 seconds. For a scheduled review, `rprr status OWNER/REPO#123` shows the latest update or final summary. Follow the full service log with `journalctl --user -fu rprr.service`.

Newly generated reviews include a `metrics` object in the `review` command's JSON output on stdout. It reports elapsed time, checkout, discovery, verification and publication times in milliseconds, file and tool counts, and verification totals. Tool calls count distinct IDs per ACP session. Files read count unique locations the agent reports for completed reads. Agents that omit locations or tool events can undercount both. Progress and metrics stay local.

To inspect a review locally, run `rprr review PR --dry-run`. The JSON includes the proposed review and a separate `verification` object with candidate counts, original findings, verdicts and reasons. Counts cover all unique candidates before the final limit. Only the review goes to GitHub when you create a draft or publish. To compare quality across versions, use the same agent, PR head and base, then check known defects, false positives and elapsed time. Inspect refuted and insufficient-evidence verdicts for real defects the verifier may have dismissed.

## Requirements

- Linux
- [Git](https://git-scm.com/)
- [GitHub CLI](https://cli.github.com/), authenticated with `gh auth login`
- An ACP-compatible coding agent, installed and authenticated separately
- [Bun](https://bun.sh/), only when running from a source checkout

## Install

```bash
curl -fsSL https://github.com/moyerdestroyer/rprr/releases/latest/download/install.sh | bash
```

The script installs the latest Linux x64 or arm64 release into `~/.local/bin` and adds that directory to your bash or zsh startup file when it is not already on `PATH`. It checks dependencies, and on a first run starts `rprr setup`. In a terminal, setup asks which agent to use and whether to check for review requests every 15 minutes. Run the same command again to update. An update keeps the existing configuration and refreshes a generated systemd unit when the binary changes.

## Install from source

```bash
git clone https://github.com/moyerdestroyer/rprr.git
cd rprr
bun install
bun run check
bun link
rprr --help
```

`bun link` makes this checkout available as `rprr`. The install script above is the supported way to give the command to someone else.

## Get started

```bash
rprr setup                     # choose any installed ACP agent and its arguments
rprr doctor --deep
rprr config show
rprr config validate
rprr config set review.maxFindings 20
rprr review https://github.com/OWNER/REPO/pull/123 --dry-run
rprr review https://github.com/OWNER/REPO/pull/123            # create a draft
rprr review https://github.com/OWNER/REPO/pull/123 --publish  # submit the draft
rprr poll                  # draft direct review requests once
rprr drafts                # links that open tracked drafts in the Files changed tab
rprr status                # mascot, health summary, and review counts
rprr status --failures     # failed or blocked PRs and inspection commands
rprr status OWNER/REPO#123 # inspect a PR's latest local review and retry command
rprr service install       # install local timer, disabled
rprr service enable        # explicitly start automatic polling
```

`setup` can be rerun safely. In a terminal, it detects installed agents with known ACP launch commands, verifies each with an ACP handshake, and offers them alongside a custom command or path. The custom option accepts any ACP-compatible executable and its arguments. If no arguments are given and the agent does not speak ACP directly, setup tries the common `acp` subcommand. Discovery only checks known local executables and does not install agents or run model prompts. `--dry-run` previews without probing; `--skip-agent-probe` saves without discovery or verification. Repeat `--agent-arg` for each argument in a non-interactive setup. Setup resolves the executable to an absolute path so scheduled runs use the same installation. Pass `--agent-command` for a non-interactive setup; without a terminal it reuses an existing command. `init` remains an alias.

Use `rprr config show|validate|set|edit` for later changes. Updates are written atomically with the previous file saved as `config.json.bak`; `config show` redacts `agent.env` values. Set `VISUAL` or `EDITOR` to an executable path for `config edit` and `prompt edit`. The agent inherits the launch environment, including `HOME` and `PATH`, so existing login and state remain available. `agent.env` overrides that environment. `--skip-agent-probe` is available when you need to save the config before troubleshooting the agent.

`rprr prompt show` prints the review instructions. `rprr prompt edit` saves a copy at `~/.config/rprr/prompt.md` and opens it. `rprr prompt reset` returns to the built-in instructions. `rprr config set review.promptFile /absolute/path.md` uses another file, and an empty value clears it. RPRR still appends the instruction to return JSON and to treat the pull request as untrusted data.

ACP agents can advertise slash commands, which is how agents such as Claude Code and Copilot expose skills. `rprr skills` prints the commands the configured agent advertises. `rprr config set review.skill security-review` invokes `/security-review` and passes the review prompt as its input. If the agent advertises commands and that name is not among them, the review stops. If it advertises none, RPRR still sends the slash command. Set the value to empty to clear it.

Example configuration:

```json
{
  "schemaVersion": 1,
  "agent": {
    "command": "/home/you/.local/bin/your-acp-agent",
    "args": ["acp"]
  },
  "github": {
    "trigger": "review-request",
    "ignoreAuthors": ["lonerockpoint-bot"],
    "ignoreRepositories": ["OWNER/REPO"],
    "ignorePullRequests": ["OWNER/REPO#123"]
  },
  "review": {
    "timeoutSeconds": 2700,
    "maxFindings": 20,
    "excludePaths": ["**/*.map", "**/dist/**"]
  }
}
```

Mutable data follows XDG paths. `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, and `XDG_CACHE_HOME` are respected when set:

| Purpose         | Default location                     |
| --------------- | ------------------------------------ |
| Config          | `~/.config/rprr/config.json`         |
| Prompt override | `~/.config/rprr/prompt.md`           |
| Review state    | `~/.local/state/rprr/reviews.sqlite` |
| Reserved cache  | `~/.cache/rprr/`                     |

Polling finds open PRs that currently request a review from the signed-in `gh` user, including requests made before RPRR was installed. `github.ignoreAuthors`, `github.ignoreRepositories`, and `github.ignorePullRequests` skip matching requests during `poll`. Author and repository matches ignore case. Pull request entries accept `OWNER/REPO#NUMBER` or a GitHub pull request URL. Set a list with `rprr config set github.ignoreAuthors '["lonerockpoint-bot"]'`, and clear it with an empty value. `rprr review` still reviews a named PR, including one that poll skips. It creates a pending GitHub review, with draft inline comments, for each new PR head. A pending review is not submitted publicly until you run `rprr review PR --publish` or submit it on GitHub. `--publish` also posts a new review directly when no draft exists; it never approves or requests changes. Before posting, RPRR rechecks the PR head and base and validates inline locations. Polling records one claim per repository, PR, and head in SQLite, retries failures, and reconciles reviews after interrupted runs. It handles direct requests, not team review requests.

Reviews use the PR's three-dot diff, so updates to the base branch do not appear as changes introduced by the PR. RPRR records the reviewed base commit in new drafts. If the base changes, it generates and validates a fresh review before replacing its pending draft. Older RPRR drafts without base metadata are refreshed once. Replacement removes edits made to that pending draft on GitHub; submitted reviews are not deleted. A failed replacement can be retried with `rprr review` or the next poll.

Diffs are reviewed in chunks of at most `review.maxDiffBytes` (default 500000), with at most `review.maxChunks` chunks (default 20). A file that still cannot fit is left out of the review and named in the summary; the other files are still reviewed. `review.excludePaths` takes glob patterns for paths to drop before the diff is read. Those excluded paths are named separately from files omitted for size. Clone and diff commands use `review.timeoutSeconds`. Other failures stay retryable, and `rprr review` tries a failed PR again immediately.

`rprr drafts` shows a numbered list of links to locally tracked drafts, with instructions for submitting on GitHub or from the CLI. Each link opens the pull request's Files changed tab, where GitHub shows a pending review and its inline comments. GitHub's own link for an unsubmitted review, `#pullrequestreview-<id>`, is absent from the Conversation timeline, so the new Overview page answers it with "Comment unavailable". Before listing, RPRR rechecks each tracked draft against GitHub and clears entries that were submitted, deleted, or left on a closed pull request, so links keep working after a PR is handled outside RPRR. GitHub leaves an unsubmitted review pending after the pull request merges. Drafts that cannot be checked stay listed. Use `rprr drafts --json` for the original machine-readable output, whose `reviewUrl` is the same Files changed link.

`rprr status` shows the text mascot and a short health summary, draft and active-review counts, the last poll, and timer status. The mascot uses Unicode block characters and needs 73 terminal columns; the summary sits beside it in wide terminals and below it otherwise. Counts use the latest locally tracked review for each PR, so a newer successful review clears an older failure from the summary. `rprr status --failures` lists failed and blocked PRs; `rprr status OWNER/REPO#123` or `rprr status https://github.com/OWNER/REPO/pull/123` shows the full recorded error and a retry command. For a draft, it first checks that GitHub still holds the review as pending, then prints the Files changed link, or clears the stale entry when the draft was submitted, deleted, or left on a closed pull request. Failed polls can also be investigated with `--failures`, even when no PR was discovered. `rprr doctor` checks configuration and authentication; `rprr status --json` retains recent job history and the detailed health/service snapshot.

GitHub sends the reviewer its usual review-request notification. After RPRR creates a draft, it attempts a local desktop notification with the RPRR mascot icon via `notify-send` when available; the body carries the draft's Files changed link. The mascot stays in the XDG cache so desktop notification history can still load it after RPRR exits. Draft notifications request no expiry, residency in notification history, and critical urgency so desktops that ignore expiry still give the banner more time. The desktop controls the final presentation: Cinnamon may move a banner to its notification applet after about ten seconds, while other desktops keep it visible until dismissed. A background timer or cron job may run without a desktop notification session, so the toast is best effort. `rprr drafts` and `rprr status` show locally tracked drafts even if no toast appears. `rprr poll` runs one pass immediately; the timer checks every 15 minutes.

For recurring local runs, see the [systemd user timer and cron setup](docs/scheduling.md). Scheduling is opt-in and runs under your own account.

## Safety

RPRR never approves, merges, or modifies a PR. Before publication it rechecks the PR head and base and validates inline comment locations against the original checkout. Agent changes to the temporary checkout are discarded before findings are validated. ACP permission requests allow reads and searches and reject edits. Agents run with your account's normal filesystem and network access, so use a trusted agent and take care with its credentials. RPRR does not run PR code itself.

## Release

Push a git tag `vX.Y.Z` that matches the `version` in `package.json`. GitHub Actions builds glibc binaries for Linux x64 and arm64, writes `SHA256SUMS`, and attaches those files plus `scripts/install.sh` to the GitHub Release.

## Quality checks

```bash
bun run check          # types, Biome, Knip, and tests with coverage
bun run format         # apply Biome formatting
bun run audit          # audit locked dependencies (network required)
bun run package:check  # pack and test an isolated global installation
```

GitHub Actions runs the local quality gate, dependency audit, and packed global installation as separate checks on pushes to `main`, pull requests, and manual dispatch. It uses the pinned Bun version in `.bun-version` and `bun ci` for lockfile reproducibility. The workflow has read-only repository permission and never runs `rprr poll` or publishes reviews. Validate workflow edits locally with `actionlint .github/workflows/*.yml`.

Coverage percentages include modules loaded by in-process tests. CLI lifecycle tests run in subprocesses, so their execution is not counted in that report.

<p align="center"><img src="assets/mascot-banner-v2.png" alt="RPRR's masked blonde reviewer reclining on a burgundy chaise, with one boot on each leg" width="100%"></p>
