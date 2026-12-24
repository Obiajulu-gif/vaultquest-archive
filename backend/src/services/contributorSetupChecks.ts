/**
 * Contributor setup checks for the backend (#1247).
 *
 * Pure evaluation of a snapshot of the contributor's machine (Node version,
 * env variables, installed tools) into a report with a fix for every problem.
 * Collecting the snapshot is the caller's job, so the checks never shell out,
 * read secrets from disk or touch the network.
 *
 * Paths:
 *  - normal: all checks pass -> `ok: true`.
 *  - failure: each failing check carries a `fix` hint; required failures set
 *    `ok: false`, optional ones only warn.
 *  - retry: checks are pure, so re-running after applying a fix just
 *    re-evaluates; the report order is stable for diffing between runs.
 *  - authorization: values of secret-looking variables (`*_KEY`, `*_SECRET`,
 *    `*_TOKEN`, `*_PASSWORD`, `DATABASE_URL`) are never included, only
 *    whether they are set.
 *
 * Edge cases and recovery: an unparsable Node version fails the Node check
 * instead of throwing; an empty string counts as unset. Nothing is modified,
 * so there is nothing to roll back.
 */
export const REQUIRED_NODE_MAJORS = [20, 22, 24] as const;

export interface SetupSnapshot {
  nodeVersion: string;
  env: Record<string, string | undefined>;
  tools: Record<string, string | null | undefined>;
}

export interface SetupCheck {
  id: string;
  required: boolean;
  ok: boolean;
  detail: string;
  fix?: string;
}

export interface SetupReport {
  ok: boolean;
  checks: SetupCheck[];
  warnings: number;
}

const SECRET_NAME = /(KEY|SECRET|TOKEN|PASSWORD)$|^DATABASE_URL$/i;

export function isSecretName(name: string): boolean {
  return SECRET_NAME.test(name);
}

function describeEnv(name: string, value: string | undefined): string {
  if (!value) return `${name} is not set`;
  return isSecretName(name) ? `${name} is set (value hidden)` : `${name}=${value}`;
}

export function checkNode(version: string): SetupCheck {
  const major = Number(/^v?(\d+)\./.exec(version.trim())?.[1]);
  const ok = (REQUIRED_NODE_MAJORS as readonly number[]).includes(major);
  return {
    id: "node",
    required: true,
    ok,
    detail: Number.isFinite(major) ? `Node ${version.trim()}` : `Unrecognised Node version "${version}"`,
    fix: ok ? undefined : `Install Node ${REQUIRED_NODE_MAJORS.join(", ")} (see "engines" in backend/package.json).`,
  };
}

export function checkEnv(name: string, env: SetupSnapshot["env"], required: boolean): SetupCheck {
  const ok = Boolean(env[name]);
  return {
    id: `env:${name}`,
    required,
    ok,
    detail: describeEnv(name, env[name]),
    fix: ok ? undefined : `Copy it from .env.example into backend/.env and set ${name}.`,
  };
}

export function checkTool(name: string, tools: SetupSnapshot["tools"], required: boolean): SetupCheck {
  const version = tools[name];
  const ok = Boolean(version);
  return {
    id: `tool:${name}`,
    required,
    ok,
    detail: ok ? `${name} ${version}` : `${name} not found`,
    fix: ok ? undefined : `Install ${name} and make sure it is on your PATH.`,
  };
}

export function runSetupChecks(snapshot: SetupSnapshot): SetupReport {
  const checks = [
    checkNode(snapshot.nodeVersion),
    checkTool("git", snapshot.tools, true),
    checkTool("npm", snapshot.tools, true),
    checkEnv("DATABASE_URL", snapshot.env, true),
    checkEnv("NODE_ENV", snapshot.env, false),
  ];
  return {
    ok: checks.every((c) => c.ok || !c.required),
    checks,
    warnings: checks.filter((c) => !c.ok && !c.required).length,
  };
}
