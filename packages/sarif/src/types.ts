export type SarifLevel = "error" | "warning" | "note" | "none";

export type SarifBaselineState = "new" | "unchanged" | "updated" | "absent";

export interface SarifMessage {
  text?: string | undefined;
  markdown?: string | undefined;
}

export interface SarifArtifactLocation {
  uri?: string | undefined;
  uriBaseId?: string | undefined;
}

export interface SarifRegion {
  startLine?: number | undefined;
  startColumn?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  snippet?: {
    text?: string | undefined;
  } | undefined;
}

export interface SarifPhysicalLocation {
  artifactLocation?: SarifArtifactLocation | undefined;
  region?: SarifRegion | undefined;
}

export interface SarifLogicalLocation {
  name?: string | undefined;
  fullyQualifiedName?: string | undefined;
  kind?: string | undefined;
}

export interface SarifLocation {
  physicalLocation?: SarifPhysicalLocation | undefined;
  logicalLocations?: SarifLogicalLocation[] | undefined;
}

export interface SarifResult {
  ruleId?: string | undefined;
  level?: SarifLevel | undefined;
  message: SarifMessage;
  locations?: SarifLocation[] | undefined;
  partialFingerprints?: Record<string, string> | undefined;
  baselineState?: SarifBaselineState | undefined;
  properties?: Record<string, unknown> | undefined;
}

export interface SarifToolDriver {
  name: string;
  version?: string | undefined;
  informationUri?: string | undefined;
  rules?: Array<Record<string, unknown>> | undefined;
}

export interface SarifRun {
  tool: {
    driver: SarifToolDriver;
  };
  results?: SarifResult[] | undefined;
  invocations?: Array<Record<string, unknown>> | undefined;
}

export interface SarifLog {
  $schema?: string | undefined;
  version: "2.1.0";
  runs: SarifRun[];
}

export interface IndexedFinding {
  compositeKey: string;
  toolName: string;
  ruleId: string;
  level: SarifLevel;
  uri: string;
  fingerprint: string;
  result: SarifResult;
}

export interface RatchetSummary {
  newFindings: IndexedFinding[];
  blockingFindings: IndexedFinding[];
  unchangedFindings: IndexedFinding[];
  absentFindings: IndexedFinding[];
  nextBaseline: SarifLog;
  baselineChanged: boolean;
  shouldBlock: boolean;
}
