import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { findArchitectureViolations } from "../test-support/architecture-rules";

const sourceRoot = resolve(import.meta.dirname, "..");
const fixtureRoot = resolve(import.meta.dirname, "../../architecture-fixtures/src");

const describeViolations = (root: string) =>
  findArchitectureViolations({ root }).map(({ file, rule, detail }) => `${file}: ${rule} (${detail})`);

describe("architecture", () => {
  it("reports every broken layer rule in the fixture", () => {
    expect(describeViolations(fixtureRoot)).toEqual([
      "billing/application/uses-adapter.ts: application-imports-adapter (../adapters/http-invoices)",
      "billing/application/uses-react.ts: application-imports-react (react)",
      "billing/domain/uses-adapter.ts: domain-imports-outer-layer (../adapters/http-invoices)",
      "billing/domain/uses-api.ts: domain-imports-outer-layer (../../api)",
      "billing/domain/uses-browser.ts: domain-uses-browser-global (document)",
      "billing/domain/uses-browser.ts: domain-uses-browser-global (fetch)",
      "billing/domain/uses-browser.ts: domain-uses-browser-global (window)",
      "billing/domain/uses-react.ts: domain-imports-react (react)",
      "billing/domain/uses-ui.ts: domain-imports-outer-layer (../ui/invoice-view)",
      "shipping/domain/uses-billing-internals.ts: context-imports-other-context-internals (../../billing/domain/invoice)",
    ]);
  });

  it("finds no broken layer rule in the user UI source", () => {
    expect(describeViolations(sourceRoot)).toEqual([]);
  });
});
