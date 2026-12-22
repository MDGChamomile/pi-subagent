import { lstat, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_SCOPE_PATH_LENGTH, MAX_SCOPE_ROOTS, type Capability, type ChildPolicy, type ScopeRoot } from "./shared.ts";

const PATH_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;
const UNICODE_SPACES = /[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g;

export function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export async function makeCanonicalTempDirectory(prefix: string): Promise<string> {
  const created = await mkdtemp(prefix);
  try {
    return await realpath(created);
  } catch (error) {
    await rm(created, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}

export function normalizeInputPath(input: string, cwd: string): string {
  if (!input || input === "@" || PATH_CONTROL_RE.test(input)) throw new Error("Scope path is empty or contains a control character");
  let normalized = input.replace(UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  if (normalized.startsWith("file://")) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      throw new Error(`Invalid file URL: ${input}`);
    }
  }
  return isAbsolute(normalized) ? resolve(normalized) : resolve(cwd, normalized);
}

function assertStableToolPath(path: string, cwd: string): void {
  // URL decoding and realpath can introduce characters absent from the input.
  // Pi normalizes paths again inside its tools; never forward a different target.
  if (normalizeInputPath(path, cwd) !== path) {
    throw new Error("Resolved path would change under Pi's tool path normalization");
  }
}

async function resolveScopeRoot(raw: string, cwd: string): Promise<ScopeRoot> {
  if (raw.length > MAX_SCOPE_PATH_LENGTH) throw new Error(`Each scope path must be at most ${MAX_SCOPE_PATH_LENGTH} characters`);
  const logical = normalizeInputPath(raw, cwd);
  const canonical = await realpath(logical).catch(() => {
    throw new Error(`Scope path does not exist or cannot be resolved: ${raw}`);
  });
  assertStableToolPath(canonical, cwd);
  if (!isWithin(cwd, canonical)) {
    throw new Error(`Scope path must stay inside the current working directory: ${raw}`);
  }
  const info = await lstat(canonical);
  if (!info.isFile() && !info.isDirectory()) throw new Error(`Scope path must be a regular file or directory: ${raw}`);
  return { path: canonical, kind: info.isDirectory() ? "directory" : "file" };
}

const covers = (outer: ScopeRoot, inner: ScopeRoot) =>
  outer.path === inner.path || (outer.kind === "directory" && isWithin(outer.path, inner.path));

/** Add a root unless one already covers it, and drop the roots that it covers. */
function addScopeRoot(roots: ScopeRoot[], root: ScopeRoot): ScopeRoot[] {
  if (roots.some((existing) => covers(existing, root))) return roots;
  return [...roots.filter((existing) => !covers(root, existing)), root];
}

export async function buildChildPolicy(
  cwdInput: string,
  scopeInputs: readonly string[],
  capability: Capability = "local",
): Promise<ChildPolicy> {
  if (scopeInputs.length > MAX_SCOPE_ROOTS) {
    throw new Error(`scope must contain 0-${MAX_SCOPE_ROOTS} paths`);
  }
  if (capability === "web" && scopeInputs.length !== 0) {
    throw new Error("web capability requires an empty local scope");
  }
  if (capability === "local" && scopeInputs.length === 0) {
    throw new Error("local capability requires at least one local scope path");
  }
  const cwd = await realpath(resolve(cwdInput));
  if (capability === "local") assertStableToolPath(cwd, cwd);
  const cwdInfo = await stat(cwd);
  if (!cwdInfo.isDirectory()) throw new Error("Current working directory is not a directory");

  let roots: ScopeRoot[] = [];
  for (const raw of scopeInputs) roots = addScopeRoot(roots, await resolveScopeRoot(raw, cwd));
  return { version: 1, cwd, capability, roots };
}

export async function authorizeReadPath(policy: ChildPolicy, rawPath: string): Promise<string> {
  const logical = normalizeInputPath(rawPath, policy.cwd);
  const canonical = await realpath(logical).catch(() => {
    throw new Error(`Path does not exist or cannot be resolved: ${rawPath}`);
  });
  const allowed = policy.roots.some((root) =>
    root.kind === "file" ? canonical === root.path : isWithin(root.path, canonical),
  );
  if (!allowed) throw new Error(`Subagent cannot access a path outside its explicit scope: ${rawPath}`);
  assertStableToolPath(canonical, policy.cwd);
  return canonical;
}
