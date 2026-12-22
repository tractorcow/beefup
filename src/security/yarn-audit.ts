import {
  normalizeSeverity,
  SecuritySources,
  type SecurityFinding,
} from "./classify.js";
import { parseNpmAuditJson } from "./npm-audit.js";
import { dedupeRefs, primaryFindingId, refsFromText } from "./refs.js";

/** Yarn Berry `--json` audit row (`yarn npm audit --json`). */
interface YarnBerryAuditRow {
  value?: string;
  children?: {
    ID?: number | string;
    Issue?: string;
    URL?: string;
    Severity?: string;
    "Tree Versions"?: string[];
  };
}

/** Yarn Classic `yarn audit --json` NDJSON advisory wrapper. */
interface YarnClassicAuditLine {
  type?: string;
  data?: {
    advisory?: {
      id?: number | string;
      title?: string;
      module_name?: string;
      severity?: string;
      github_advisory_id?: string;
      url?: string;
      cves?: string[];
      findings?: Array<{ version?: string }>;
    };
  };
}

/** Classic audit line type that carries one advisory. */
const YARN_CLASSIC_ADVISORY_TYPE = "auditAdvisory";

/**
 * True when `raw` parses as a single JSON value.
 */
function isJsonPayload(raw: string): boolean {
  try {
    JSON.parse(raw);
    return true;
  } catch {
    return false;
  }
}

/**
 * Parses one Yarn Berry NDJSON audit row into a SecurityFinding.
 */
function findingFromBerryRow(row: YarnBerryAuditRow): SecurityFinding | undefined {
  const packageName = row.value;
  const children = row.children;
  if (!packageName || !children) {
    return undefined;
  }
  const refs = dedupeRefs([
    ...refsFromText(children.URL),
    ...refsFromText(children.Issue),
  ]);
  const fallback =
    children.ID !== undefined ? `yarn:${children.ID}` : packageName;
  const version = children["Tree Versions"]?.find(
    (item) => typeof item === "string"
  );
  return {
    id: primaryFindingId(refs, String(fallback)),
    refs,
    packageName,
    version,
    severity: normalizeSeverity(children.Severity),
    sources: [SecuritySources.YarnAudit],
    title: children.Issue,
  };
}

/**
 * Parses one Yarn Classic NDJSON advisory line into a SecurityFinding.
 */
function findingFromClassicLine(
  line: YarnClassicAuditLine
): SecurityFinding | undefined {
  if (line.type !== YARN_CLASSIC_ADVISORY_TYPE) {
    return undefined;
  }
  const advisory = line.data?.advisory;
  const packageName = advisory?.module_name;
  if (!advisory || !packageName) {
    return undefined;
  }
  const refs = dedupeRefs([
    ...refsFromText(advisory.github_advisory_id),
    ...refsFromText(advisory.url),
    ...(advisory.cves ?? []).flatMap((item) => refsFromText(item)),
    ...refsFromText(advisory.title),
  ]);
  const version = advisory.findings?.find(
    (item) => typeof item.version === "string"
  )?.version;
  const fallback =
    advisory.github_advisory_id ??
    (advisory.id !== undefined ? `yarn:${advisory.id}` : packageName);
  return {
    id: primaryFindingId(refs, String(fallback)),
    refs,
    packageName,
    version,
    severity: normalizeSeverity(advisory.severity),
    sources: [SecuritySources.YarnAudit],
    title: advisory.title,
  };
}

/**
 * Parses one Yarn audit JSON value (Berry row, Classic advisory, or array of those).
 */
function findingsFromYarnAuditValue(parsed: unknown): SecurityFinding[] {
  if (Array.isArray(parsed)) {
    return parsed.flatMap((item) => findingsFromYarnAuditValue(item));
  }
  if (!parsed || typeof parsed !== "object") {
    return [];
  }
  const berry = findingFromBerryRow(parsed as YarnBerryAuditRow);
  if (berry) {
    return [berry];
  }
  const classic = findingFromClassicLine(parsed as YarnClassicAuditLine);
  return classic ? [classic] : [];
}

/**
 * Parses Yarn audit output into normalized findings.
 * Accepts Berry NDJSON (`value`/`children`), Classic NDJSON (`auditAdvisory`),
 * a JSON array of those rows, and npm-style JSON from older Berry releases.
 * Empty output means no findings.
 */
export function parseYarnAuditJson(raw: string): SecurityFinding[] {
  const trimmed = raw.trim();
  if (!trimmed) {
    return [];
  }
  if (isJsonPayload(trimmed)) {
    const npmFindings = parseNpmAuditJson(trimmed);
    if (npmFindings.length > 0) {
      return npmFindings.map((finding) => ({
        ...finding,
        sources: [SecuritySources.YarnAudit],
      }));
    }
    try {
      return findingsFromYarnAuditValue(JSON.parse(trimmed) as unknown);
    } catch {
      return [];
    }
  }

  const findings: SecurityFinding[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const text = line.trim();
    if (!text) {
      continue;
    }
    try {
      findings.push(...findingsFromYarnAuditValue(JSON.parse(text) as unknown));
    } catch {
      continue;
    }
  }
  return findings;
}

/**
 * True when Yarn audit output is JSON, NDJSON, or empty (no advisories).
 */
export function isYarnAuditPayload(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) {
    return true;
  }
  if (isJsonPayload(trimmed)) {
    return true;
  }
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return lines.length > 0 && lines.every((line) => isJsonPayload(line));
}
