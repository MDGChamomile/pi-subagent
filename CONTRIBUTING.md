# Contributing

Keep changes focused and consistent with the [canonical harness principles](https://github.com/MDGChamomile/MDGChamomile/blob/main/PRINCIPLE.md). For offline work, use the local boundaries in [AGENTS.md](AGENTS.md): keep procedures lean without weakening scope, privacy, authorization, or lifecycle safeguards. Explain the problem, observable benefit, and affected runtime or packaging contract.

## Pull requests

Task pull requests target `updates`; the `pr-base` check permits `main` only for
PRs from this repository's `updates` branch. If a task PR targets `main`, change its base to `updates` and review the resulting
diff and checks again. Use **Summary / Verification / Risk** in the description:
explain the change, checks actually run and their limitations, and affected
contracts or rollback considerations. Follow [Source and checks](#source-and-checks)
for the changed area.

Preserve `main` and `updates`: do not push directly to them, delete them, or
rewrite their history. Address and resolve review conversations before merging;
a successful check or bot run is not review approval. Required checks, merge
methods, and approval rules are defined by the
[GitHub rules](https://github.com/MDGChamomile/pi-subagent/rules) and repository
merge settings.

When configured automatic review applies, PR content and repository context are
sent to an external review service. See the [review-only policy](.github/PULLFROG.md).
Do not include credentials or private session content; do not manually trigger
paid reviews without explicit authorization.

### External contributors

Fork the repository, then clone your fork (`origin` is your fork) and add the
original repository as `upstream`. Replace `YOUR-USER` and the task branch name:

```bash
git clone https://github.com/YOUR-USER/pi-subagent.git
cd pi-subagent
git remote add upstream https://github.com/MDGChamomile/pi-subagent.git
git fetch upstream updates
git switch --no-track -c task/short-description upstream/updates
# Make focused changes, verify them, and commit the intended files.
git push -u origin task/short-description
```

Open a PR from your fork's task branch to **MDGChamomile/pi-subagent:updates**.
External contributors are not responsible for merging `main` or synchronizing
release history; maintainers handle that separately.

### Maintainer development

Start each task from the latest remote `updates`, work on a local task branch,
and push only that branch when authorized:

```bash
git fetch origin updates
git switch --no-track -c task/short-description origin/updates
# Make focused changes, verify them, and commit the intended files.
git push -u origin task/short-description
```

Open and review an `updates` PR, address findings, verify the latest head and
applicable checks, then merge when authorized. After merging:

```bash
git fetch origin updates
git switch updates
git merge --ff-only origin/updates
```

Local `updates` tracks merged remote work; it is not a place to accumulate
unmerged task commits. Preserve unrelated changes or existing unmerged work on
a separate branch before switching or synchronizing; do not reset or force-push
to resolve divergence. These procedures do not themselves authorize commits,
pushes, merges, or branch deletion. Delete task branches only with explicit
authorization, after verifying they are merged and not in use by a worktree.

A release PR from `updates` to `main` requires a separate explicit release request
and uses a merge commit. Afterwards, a code-free release merge record existing
only on `main` is normal; making the two branch SHAs equal is not the goal.
Before carrying such history back, fetch both branches and inspect it:

```bash
git fetch origin main updates
git log --oneline origin/updates..origin/main
git diff --exit-code "$(git merge-base origin/main origin/updates)" origin/main
```

Verify that the main-only commits really are completed `updates` → `main`
release merge records and that `main` has the same file tree as the common
ancestor; the empty diff alone does not establish their provenance. With explicit
authorization, merge the verified release history normally into the next
maintainer task branch and include it in that task's existing `updates` PR.
Unexpected code changes or conflicts need separate confirmation. Consider a
standalone history PR only when needed, such as an explicit request for immediate
synchronization; do not create an empty or duplicate PR if `main` is already an
ancestor of `updates`.

## Source and checks

The validation workflow runs on pull requests and on pushes to `main`, `updates`, or any tag. Open a PR to validate a task branch on GitHub.

Edit `extensions/pi-subagent/`, `skills/pi-subagent/`, or the maintained files in `packaging/pi-subagent/`; `packaging/pi-subagent/dist/` is generated.

From the repository root, with Node.js 22.22+, Python 3.10+, and `rg`:

```bash
npm --prefix extensions/pi-subagent ci --include=dev --ignore-scripts
npm --prefix extensions/pi-subagent run check
```

`check` runs typechecking, the runtime and package tests, and the repository validators. It makes no model requests; dependency installation accesses npm. Add regression tests for runtime changes.

macOS support changes require a successful `subagent-macos` result before merge and on the merged commit. That job covers only macOS 15/arm64 with the Node.js Pi installation.

The weekly canary tests current upstream Pi packages. Its separate web-schema job checks `pi-web-access@latest` against the guard's allowlist in a disposable environment without invoking the web tools or starting a model session. This job detects representative schema incompatibilities, not live provider compatibility, SSRF behavior, or custom web configurations. Scheduled canaries run from the default branch, so changes merged only to `updates` take effect after a release; an authorized `workflow_dispatch` can test a task branch earlier. To reproduce the web schema canary in a disposable checkout:

```bash
npm --prefix extensions/pi-subagent ci --ignore-scripts
npm --prefix extensions/pi-subagent install --no-save --package-lock=false --ignore-scripts pi-web-access@latest
npm --prefix extensions/pi-subagent run test:web-schema
```

Live smoke and evaluation commands consume provider usage, can disclose inputs, and require separate authorization; see `python3 -B extensions/pi-subagent/scripts/live_smoke.py --help`. Keep superseded evaluation material in repository history and link it by commit; the repository lint checks same-repository GitHub file and tree links in Markdown for pinned references. Historical results describe earlier code; do not rewrite them to imply they validate current code.

Repository changes do not authorize copying, linking, or installing into an active Pi environment. Never commit credentials, private session content, generated dependencies, or local machine configuration; the repository lint also rejects home-directory paths, private keys, and common token formats.

See [package maintenance](packaging/pi-subagent/DEVELOPMENT.md) for release procedures. Passing local checks does not publish or authorize a release. Contributions are licensed under [MIT](LICENSE).
