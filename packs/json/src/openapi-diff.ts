import { execFileSync } from "node:child_process";

export interface OpenApiBreakingChange {
  ruleId: string;
  endpoint: string;
  message: string;
  level: "error" | "warning";
}

interface MinimalOpenApiDoc {
  openapi?: string | undefined;
  paths?: Record<string, Record<string, { parameters?: Array<{ name?: string; required?: boolean }> }>> | undefined;
}

/**
 * Pure deterministic OpenAPI breaking-change detector (works zero-dependency
 * even when external `oasdiff` binary is not installed).
 * Detects removed paths, removed HTTP methods, and newly added required parameters.
 */
export function diffOpenApiSpecs(
  baseJsonText: string,
  headJsonText: string,
): OpenApiBreakingChange[] {
  const baseDoc = JSON.parse(baseJsonText) as MinimalOpenApiDoc;
  const headDoc = JSON.parse(headJsonText) as MinimalOpenApiDoc;

  const basePaths = baseDoc.paths ?? {};
  const headPaths = headDoc.paths ?? {};
  const changes: OpenApiBreakingChange[] = [];

  for (const [route, methods] of Object.entries(basePaths)) {
    const headMethods = headPaths[route];
    if (headMethods === undefined) {
      changes.push({
        ruleId: "kolid/openapi-path-removed",
        endpoint: route,
        level: "error",
        message: `OpenAPI breaking change: path "${route}" was removed.`,
      });
      continue;
    }

    for (const [method, baseOp] of Object.entries(methods)) {
      const headOp = headMethods[method];
      if (headOp === undefined) {
        changes.push({
          ruleId: "kolid/openapi-method-removed",
          endpoint: `${method.toUpperCase()} ${route}`,
          level: "error",
          message: `OpenAPI breaking change: method "${method.toUpperCase()} ${route}" was removed.`,
        });
        continue;
      }

      const baseRequired = new Set(
        (baseOp.parameters ?? [])
          .filter((p) => p.required === true && typeof p.name === "string")
          .map((p) => p.name!),
      );
      for (const p of headOp.parameters ?? []) {
        if (p.required === true && typeof p.name === "string" && !baseRequired.has(p.name)) {
          changes.push({
            ruleId: "kolid/openapi-required-param-added",
            endpoint: `${method.toUpperCase()} ${route}`,
            level: "error",
            message: `OpenAPI breaking change: new required parameter "${p.name}" added to ${method.toUpperCase()} ${route}.`,
          });
        }
      }
    }
  }

  return changes;
}

/**
 * Optional external `oasdiff` subprocess runner with `--allow-external-refs=false`
 * (fail-closed security for untrusted PRs).
 */
export function runOasdiffIfAvailable(
  baseSpecPath: string,
  headSpecPath: string,
  cwd: string,
): { available: boolean; exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(
      "oasdiff",
      ["breaking", "--allow-external-refs=false", "--fail-on", "ERR", baseSpecPath, headSpecPath],
      { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { available: true, exitCode: 0, stdout, stderr: "" };
  } catch (err) {
    const e = err as { code?: string; status?: number; stdout?: string; stderr?: string };
    if (e.code === "ENOENT") {
      return { available: false, exitCode: 0, stdout: "", stderr: "oasdiff not installed" };
    }
    return {
      available: true,
      exitCode: e.status ?? 1,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}
