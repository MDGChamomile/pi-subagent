# Agent guidance

Pi Subagent is a Pi extension that delegates bounded, read-only investigations to ephemeral child Pi processes; `skills/pi-subagent/` is the delegation skill shipped with it. Run `npm --prefix extensions/pi-subagent run check` from the repository root before reporting a change as verified, and add regression tests for runtime changes.

## Core boundaries

Tests pin these boundaries, but changing one needs a stated justification and the owner's explicit approval, not just updated tests:

- explicit local scope with canonical path checks, web tool provenance, and local and web access never combined in one child;
- children have no tools to write files, run shell commands or tests, or delegate; they do not persist Pi sessions;
- resource budgets, cancellation and process cleanup, readiness checks, bounded output, and runtime-owned status kept separate from untrusted child text;
- content-free telemetry and diagnostics: no tasks, paths, queries, URLs, source content, or credentials.

This is an application-level capability boundary, not an OS, network, or credential sandbox; never describe it as stronger.
