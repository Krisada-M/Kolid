import type { SarifLog } from "@kolid/sarif";
import type { SqlRlsAuditFinding } from "./provider.js";

export function sqlFindingsToSarif(findings: readonly SqlRlsAuditFinding[]): SarifLog {
  return {
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "kolid-sql",
          },
        },
        results: findings.map((f) => ({
          ruleId: f.ruleId,
          level: f.level,
          message: { text: f.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.filePath },
                region: {
                  startLine: f.line,
                  snippet: { text: `${f.ruleId}:${f.tableName}` },
                },
              },
            },
          ],
        })),
      },
    ],
  };
}
