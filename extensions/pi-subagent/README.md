# Pi Subagent

A foreground, model-invocable Pi extension that runs focused local-file or web investigations outside the parent context.

The companion [skill](../../skills/pi-subagent/README.md) guides the parent in deciding when and how to delegate. This extension enforces the runtime boundary, launches the child, reports progress, and returns a bounded result envelope containing the final answer.

New here? Start with the README's [illustrated walkthrough](../../README.md#see-it-in-action) and [first investigation](../../README.md#first-investigation), which covers preset setup, troubleshooting, and an explicit `/skill:pi-subagent` example.

[Install](#requirements-and-installation) · [Runtime contract](#runtime-contract) · [Security](#security-boundary) · [Failure diagnostics](#failure-diagnostics) · [Verification](#verification)

## Requirements and installation

The README maintains the [requirements and npm installation steps](../../README.md#install), including the [optional web dependency](../../README.md#optional-web-capability). Installing this extension does not grant access to the configured child model.

Without the web dependency, `local` runs remain available. The web guard checks the dependency before using it:

- It verifies the package name, the minimum version ([stated in the README](../../README.md#optional-web-capability), stable releases only), the declared entry point, and tool provenance. Another extension exposing the same tool names does not satisfy the check.
- Prereleases and malformed versions are rejected. Newer stable versions have no upper bound; this is not a guarantee of compatibility or package safety, and upstream changes may require maintenance.

Children start with `PI_OFFLINE=1`, which prevents automatic downloads of missing search binaries. It does not block model-provider requests or the web capability's search and fetch requests.

### Source and project installation

To install from source instead, review a checkout and install both components through Pi's package manager. Replace the path with your checkout's absolute path:

```bash
pi install /absolute/path/to/pi-subagent
pi list
```

- **Updates:** Pi registers the local path without copying the checkout, so updating the checkout updates the installed source. Review changes before restarting Pi or running `/reload`.
- **Removal:** `pi remove /absolute/path/to/pi-subagent` unregisters it without deleting the checkout.
- **One project only:** run `pi install -l /absolute/path/to/pi-subagent` from that project, and use `-l` again to remove it. Project packages load only after Pi's project trust is granted; review the source first. Non-interactive commands may require `--approve`, for a project you have reviewed and trust.
- **User-level configuration:** installation respects `PI_CODING_AGENT_DIR`. The installation scope does not change the user-level preset settings described below.

Use one installation method, not npm plus a source package or manual links. If an older installation used symlinks, inspect their destinations and remove only the confirmed Pi Subagent links; package removal does not manage them. Restart Pi or run `/reload` after installation or removal.

## How it works

1. The parent calls `pi_subagent` with one focused task, a capability, an explicit scope, and a preset.
2. The parent extension canonicalizes the authorized scope and starts one ephemeral `pi --mode json --print --no-session` child process.
3. The child guard validates web tool ownership, publishes a private readiness marker, and validates each local or web tool call before execution.
4. The parent-side collector discards intermediate child turns and tool results. After the child exits, the parent verifies readiness before accepting the last valid non-tool assistant answer, sanitizing control characters, and limiting its size.
5. The TUI reports per-call progress and, when settled, the elapsed time and estimated context injected into the parent.

[![Pi Subagent: the parent chooses a task, scope, capability, and preset; an ephemeral read-only subagent investigates either authorized local files or the web and returns at most 12 KiB of runtime-owned status fields and an untrusted answer, while intermediate tool output and child turns stay out of the parent context](assets/pi-subagent-architecture.png)](assets/pi-subagent-architecture.png)

Collection, control-character sanitization, and result assembly run in the parent extension. Complete/partial calls return bounded answer text and separate host-only metadata; failures return bounded error text. Sanitization does not redact source quotations from the final answer. `--no-session` disables persisted Pi sessions, not in-memory context or private runtime files.

The README maintains the [per-run call limits](../../README.md#capabilities), including parallel calls and calls that fail preflight validation.

## Runtime contract

### Capabilities and scope

- `local` loads only Pi-owned `read`, `grep`, `find`, and `ls`. It requires 1–8 existing files or directories inside the parent working directory.
- `web` loads only `web_search`, `source_check`, `fetch_content`, and `get_search_content` from the installed `pi-web-access` package. Its scope must be empty.
- Local and web access never coexist in one child. Mixed-source work uses separate calls and parent-side synthesis.
- A bare `@` is rejected rather than expanding to the parent working directory.
- `task` is limited to 12,000 characters and must not contain NUL bytes; each scope path is limited to 4,096 characters. Unknown tool arguments are rejected.
- The child has no tool for browsing session history and does not save its own session. A local child can read an existing session file if the file is within its authorized scope.
- The child cannot write files, run Bash or tests, recurse, run in the background, or load discovered extensions, Skills, prompt templates, context files, themes, or trust-gated project configuration and resources.

### Presets

Each preset selects a child model and thinking level; the defaults are listed in the [README](../../README.md#presets). Lookup and analysis default to OpenAI Codex, and review defaults to Anthropic. Presets never change the parent model or its thinking level.

Selecting a provider changes where delegated inputs are sent and may incur its charges. Review those settings and your provider permissions before delegating: there is no automatic provider fallback or per-call approval.

#### Provider access

- Authenticate the provider of each preset you use through Pi's usual login or environment configuration, or choose another available model. This package does not install models or store credentials.
- Every model, including a default, needs a Pi registry entry and account access. A provider's web or app subscription does not necessarily grant access through Pi's authentication methods or API.
- Built-in providers such as Anthropic and OpenRouter and user `models.json` configurations are supported. Providers that need a parent-only extension are not, because child extension discovery stays disabled.
- The child verifies its effective provider, model, and thinking before each provider request. A mismatch fails closed before transmission.

#### Settings command

Run **`/pi-subagent-settings`** in TUI mode to set persistent user defaults: choose a preset, provider, model, and supported thinking level, review the before and after values, and confirm.

- Type to filter by ID or display name, and use the arrow keys to scroll. The current setting is marked.
- Escape goes back one step or exits the first, and Ctrl+C cancels. Cancelling leaves the file unchanged.
- The lists use Pi's local authentication metadata, which does not guarantee account access or child availability. Other registered models can be set in the file.
- It is a user command, not a model-callable tool, and makes no provider request. RPC and other non-TUI clients must edit the file directly.

#### Settings file

The command reads and writes the optional `pi-subagent.json` in Pi's user agent directory (`~/.pi/agent` by default, or `PI_CODING_AGENT_DIR`). You can also edit it directly. Settings are read before each call, so changes apply to future calls without a reload, not to running children. Project settings and tool arguments cannot select providers or models.

```json
{
  "presets": {
    "lookup-standard": { "thinking": "low" },
    "analysis-standard": {
      "provider": "anthropic", "model": "MODEL_ID", "thinking": "high"
    },
    "review-standard": {
      "provider": "openrouter", "model": "VENDOR/MODEL_ID", "thinking": "high"
    }
  }
}
```

Replace the placeholders with exact model IDs from your Pi registry.

| Field | Rules |
| --- | --- |
| Omitted preset or field | Keeps its default |
| `provider` and `model` | Must be given together |
| `provider` | Starts with an ASCII letter or digit; at most 128 ASCII letters, digits, `.`, `_`, or `-` |
| `model` | 1–256 characters, no control characters or surrounding whitespace; may include `@`, slashes (as on OpenRouter), and colons (as on Ollama). Spelling is preserved |
| `thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`, if the model supports it according to Pi's metadata; may be given alone. Pi maps these names to each provider's own controls, so they are not identical token budgets |

Unknown fields, malformed settings, unavailable models, and unsupported levels fail during preflight with configuration guidance, not a fallback or silent clamp.

When the command saves:

- Only the selected preset is updated. Other overrides stay intact, and omitted defaults are not written.
- Invalid JSON or settings are not overwritten, and symlink or non-file targets are rejected.
- The file is replaced atomically through a private temporary file. If it changed after the dialog opened, reopen the dialog.
- An exclusive `.lock` file serializes command writers. External editors do not share it, so avoid editing at the same time. A crash can leave the file behind: check that no writer is active before removing it.

### Result and lifecycle

The runtime applies these per-child limits:

| Limit | `local` | `web` |
| --- | --- | --- |
| Investigation deadline | 18 minutes, then a 2-minute text-finalization window within the 20-minute hard limit | Same |
| Tool-call budget | Stop before attempt 49 | Stop before attempt 41 |
| Final answer | 12 KiB | 12 KiB |
| Captured JSON record | 6 MiB | 6 MiB |

The JSON record cap accommodates Pi's default 4.5 MiB base64 image payload plus text and metadata, not arbitrary multi-image responses. Larger `message_end` or `compaction_end` records fail closed. Intermediate image content is discarded, not returned to the parent.

#### Final answer

- The parent accepts a final answer only after the child guard validates the policy and web tool ownership and publishes its readiness marker.
- Intermediate assistant turns and investigation tool results are discarded. The collector retains only the last assistant message containing non-empty text without a tool call, and only if Pi reports that it stopped normally (`stop`) or at the output limit (`length`), then sanitizes and bounds it. Any other, missing, or unknown stop reason is not an answer.
- A tool-only, token-limited, or otherwise unfinished ending gets at most one tool-disabled finalization follow-up. Model errors and aborted turns do not trigger this fallback; Pi owns automatic retry decisions, and existing deadline and tool-budget limits remain enforced. A zero-exit child that still has no final answer is rejected.
- Final diff, audit, test, and retrieval validation stays with the parent when it holds the edited files or may need to make follow-up fixes.

#### Partial results

- Answers received by the parent during the text-finalization window are labelled `partial` with `partialReason: "time_limit"`. The receipt time of the last eligible answer determines this label, not the child's timestamp or subsequent shutdown duration; termination still starts at the hard deadline.
- If the investigation deadline passes while the guard is checking a local path, the tool call is blocked before it runs.
- Allowed and denied tool attempts both count. Reaching the limit disables tools, reuses text finalization, and returns a `partial` result with `partialReason: "tool_budget"` unless the higher-priority `model_length` reason applies; finalization can still fail instead of returning an answer. Web queries and fetch targets have per-call input bounds but no separate lifetime budget.
- If the last answer still has `stopReason: "length"`, its available text is returned as `partial` with `partialReason: "model_length"`, never as complete. This reason takes precedence over a simultaneous budget or time limit. `outputTruncated` continues to report only truncation by the runtime's byte cap.

#### Termination and cleanup

- **Stopping a child:** cancellation, timeout, a child JSON protocol error, or a failed progress callback sends SIGTERM to the process group, then SIGKILL after a 5-second grace period. The wait ends early only if a POSIX probe, repeated at intervals of up to 100 ms, confirms that the entire group has disappeared; permission errors and other uncertain results do not count. Already-issued provider requests may still incur usage.
- **Progress failures:** a failed first update stops the child before the investigation prompt is delivered; a later one stops the ongoing investigation. The parent returns a `progress` failure after cleanup, without the callback's error text.
- **Remaining descendants:** on POSIX, natural success and error exits trigger the same bounded cleanup if descendants remain, including ones holding stdout or stderr open. Shutdown can therefore extend beyond the investigation deadline. The investigation timer ends when the direct child exits, so the original result or failure is kept rather than relabelled as a timeout. Without descendants there is no added wait.
- **Abrupt parent exit:** a dedicated parent-liveness pipe makes the child remove private runtime files and terminate its POSIX process group. The monitor stays armed after session shutdown until the child process exits.

Native Windows is not supported.

#### Display

- **Call title:** the collapsed title shows `pi_subagent` and a task preview capped at 100 terminal columns, truncated further to fit one row. Expanding the row reveals the full task, scope, capability, and preset as JSON-escaped values. This affects display only.
- **While running:** `mm:ss · model (thinking) running · N reported tokens`, updated once per second.
- **When settled:** `✓ Complete · 14.2s · Context injected: ~1,820 tokens`, or `⚠ Partial`. Expanding it reveals the result envelope and answer. If the byte cap shortened the answer, both views also show an `Output truncated` warning, which does not change the complete or partial status.

#### Result envelope

Only the bounded result text (`content`) enters the parent model context. Every successful call returns this JSON envelope:

| Field | Meaning |
| --- | --- |
| `status` | Runtime-owned `complete` or `partial` execution status |
| `partialReason` | `null`, `tool_budget`, `time_limit`, or `model_length` |
| `outputTruncated` | Whether the runtime byte cap shortened the answer |
| `answer` | Untrusted child answer text |

- JSON escaping keeps literal markers, quotes, and forged envelope text inside `answer`, not in the runtime fields. This separates status provenance but does not make the answer trustworthy or prevent all model-level prompt injection.
- The whole serialized envelope, including escaping overhead, fits within the 12 KiB cap. Byte truncation shortens `answer` at a UTF-8 boundary while preserving valid JSON and the runtime fields, and adds no marker to the text.
- The injected-context estimate is the envelope's UTF-8 byte length divided by four, rounded up. It is a size heuristic, not measured tokens or a guaranteed error bound.

Parent tool-result `details` hold execution and budget metadata for the UI and host, such as the selected capability, preset, model, scope-root count, status, duration, usage, limit flags, and counters. They are not sent to the parent model and never include tasks, queries, URLs, paths, or tool content.

## Security boundary

### Local runs

The child loads no extension besides the guard, so its local tools are Pi's built-ins. The web extension is neither resolved nor loaded.

- The guard canonicalizes every requested path, replaces the tool input with that authorized path, and blocks lexical, absolute, and symlink escapes from the explicit scope.
- Working directories, scope roots, and per-call canonical paths must remain unchanged by Pi's tool path normalization. Paths containing Unicode spaces, for example from file-URL decoding or symlink resolution, are rejected rather than silently targeting a different file. Ordinary spaces and Unicode letters are supported.
- Children do not inherit `RIPGREP_CONFIG_PATH`, so options such as `--follow` cannot widen recursive searches. The parent's environment is unchanged.

### Web runs

The web extension loads before the guard, making the guard the final `tool_call` policy handler. Every web tool uses a pinned, default-deny argument allowlist:

- searches are non-interactive, use the configured provider, disable curation and background content expansion, and allow at most four queries with ten results each;
- fetches allow at most five readable HTTP(S) URLs under the web extension's SSRF policy; omitted modes are explicitly set to `readable`, regardless of the web extension's default mode (its allowed-mode restrictions still apply);
- caller-selected providers or proxies, local files, browser-cookie authentication, answer/model/media modes, embedded URL credentials, and forced GitHub clones are rejected.

Browser-cookie protection is limited to tool inputs and environment variables. The allowlist rejects requests for cookie authentication, and children do not inherit `PI_ALLOW_BROWSER_COOKIES` or `FEYNMAN_ALLOW_BROWSER_COOKIES`. Children read the same Pi agent directory as the parent, however, so if `allowBrowserCookies` is enabled in pi-web-access's `web-search.json`, its Gemini Web paths for searches and some fetches can still use your browser cookies in a child. Leave that setting off if delegated web research must not use your browser sessions.

An input rejected by argument validation blocks only that call, allowing the child to correct it. Every corrected call is validated independently. Lifetime budget exhaustion instead starts finalization, as described in [Result and lifecycle](#result-and-lifecycle).

### Trust model and data flow

Before every provider request, the child requires successful guard initialization, web tool ownership validation, published readiness, and the selected model and thinking. A failure stops the child before transmission. The parent also requires the readiness marker before accepting any answer.

Pi sends compaction summaries without its provider-request hook, so the child applies the same checks when a compaction starts. A compaction that starts after the final answer is cancelled instead: the child would not use the summary. The parent's hard deadline still applies until the child exits.

The README describes [what leaves the host](../../README.md#security-and-data-flow): delegated inputs reach the child model provider and the applicable web services, and the final answer returns to the parent. The trusted web extension may also maintain its documented bounded cache or temporary files.

This is an application-level capability boundary, not an OS or network sandbox. The child and trusted web extension still run as the current user. The `web` capability restricts the available tool names and arguments; it does not guarantee anonymous, public-only target access or isolate host GitHub, Git, SSH, or browser credentials that the trusted web extension may use. Do not use it for untrusted workloads requiring host isolation or for secrets that must not be sent to configured providers.

## Failure diagnostics

Errors returned to the parent are control-character-sanitized and capped at 4 KiB. The error message itself can name a rejected scope path or repeat the provider's error text. The failure diagnostics appended to it omit tasks, paths, assistant text, and tool-result contents. Child stderr is discarded, and no persistent log is created. The last failed tool is named only when it exactly matches a supported local or web tool, and is `unknown` otherwise. Reported child usage, including compaction summaries, is attached to the parent tool result on success and failure.

### Process exits

- `guardReady` tells whether a valid readiness marker was observed, next to the exit code or termination signal (`exitSignal`). An absent marker does not by itself identify the cause.
- Guard-owned exit codes have fixed parent messages: `initialization` (70), `toolOwnership` (71), `readiness` (72), `modelSelection` (73), and `runtime` (74). A final-answer message failure after readiness is a `runtime` failure, and later provider requests stay blocked.
- A budget telemetry write failure disables tools, blocks later provider requests, and fails the call, because the parent derives the `tool_budget` status only from that telemetry.
- A generic nonzero exit with valid readiness but no observed activity adds a hint to check the preset's provider authentication, model access, and `/pi-subagent-settings`. This is troubleshooting guidance, not a diagnosis. It is omitted for signals, guard-owned failures, incomplete observations, or any observed assistant message, tool error, or tracked activity.

### Observations

Failures after the parent starts reading the child's output also include `observations` in the error text, so the model can see them. Preflight failures have none, spawn or setup failures may have an empty set, and complete and partial results discard them. They fit within the 4 KiB total failure-error cap.

| Field | Meaning |
| --- | --- |
| `counts` | Validated `turn_start`, assistant `message_update`, tool execution start/end, and automatic retry start/end events |
| `receipts` | Recognized type prefixes of the same events, even for oversized or malformed records; not proof of a valid event |
| `lastEvent`, its age, and `lastEventValidated` | The latest event on the parent's monotonic receipt clock, and whether it was validated |
| `toolBalance` | Validated tool starts minus ends, never negative, or `null` when observations are incomplete; not proof of active tools |
| `incomplete` | Set by oversized or malformed records, invalid event structure, excess tool ends, saturation, or a JSON protocol failure, after which no further events are accepted |

Counters saturate at 1,000,000. For Pi's type-first records, only 4 KiB is captured for inspection; larger payloads are discarded while their receipt is still counted. Other records use the 6 MiB-bounded JSON fallback, but cannot contribute validated observations above 4 KiB. This does not change the 6 MiB JSON record cap.

Read them as untrusted stream observations, not a verified execution trace:

- Records over 4 KiB are routine, because block-end updates carry the completed text, thinking, or tool call, and tool ends contain full results. Missing events can still hide progress.
- A tool start without an observed end differs from an end followed by assistant streaming, but neither identifies the cause of a stall or confirms when a provider request was sent.
- IDs are not retained or paired. Child timestamps, text, thinking, arguments, results, names, IDs, URLs, paths, and raw provider errors are never copied.

## Verification

Offline transport tests use synthetic credentials and responses for the Codex SSE path. The opt-in live smoke checks outgoing requests for the default Codex and Anthropic presets.

Source-checkout checks are described in [CONTRIBUTING.md](../../CONTRIBUTING.md#source-and-checks), and `python3 -B extensions/pi-subagent/scripts/live_smoke.py --help` shows live smoke setup when run from the repository root. Live checks require separate authorization for provider usage and input disclosure. Installing the npm package does not require running evaluation scripts or installing development test dependencies.

Historical pilots are limited calibration results, not evidence of universal quality or speed improvements. Earlier evaluation scripts and pilot reports are linked from the [last development guide that listed them](https://github.com/MDGChamomile/pi-subagent/blob/f3644f0feaf8f10396099981d296a4416a25bfc2/extensions/pi-subagent/DEVELOPMENT.md#evaluation).
