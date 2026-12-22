import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SecuritySources } from "./classify.js";
import { parseYarnAuditJson } from "./yarn-audit.js";

describe("parseYarnAuditJson", () => {
  it("parses Yarn Berry NDJSON advisories", () => {
    const findings = parseYarnAuditJson(
      '{"value":"nth-check","children":{"ID":1093882,"Issue":"Inefficient Regular Expression Complexity in nth-check","URL":"https://github.com/advisories/GHSA-rp65-9cf3-cjxr","Severity":"high","Vulnerable Versions":"<2.0.1","Tree Versions":["1.0.2"]}}\n'
    );
    assert.equal(findings.length, 1);
    assert.equal(findings[0]?.id, "GHSA-rp65-9cf3-cjxr");
    assert.equal(findings[0]?.packageName, "nth-check");
    assert.equal(findings[0]?.version, "1.0.2");
    assert.equal(findings[0]?.sources[0], SecuritySources.YarnAudit);
  });

  it("parses Yarn Classic auditAdvisory NDJSON", () => {
    const findings = parseYarnAuditJson(
      JSON.stringify({
        type: "auditAdvisory",
        data: {
          advisory: {
            id: 1556,
            title: "Prototype Pollution",
            module_name: "minimist",
            severity: "low",
            url: "https://github.com/advisories/GHSA-vh95-rmgr-6w4m",
            cves: ["CVE-2020-7598"],
            findings: [{ version: "1.2.5" }],
          },
        },
      })
    );
    assert.equal(findings[0]?.packageName, "minimist");
    assert.equal(findings[0]?.id, "GHSA-vh95-rmgr-6w4m");
  });

  it("returns no findings for empty audit output", () => {
    assert.deepEqual(parseYarnAuditJson(""), []);
  });
});
