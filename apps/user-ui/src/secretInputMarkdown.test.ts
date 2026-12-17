import { describe, expect, it } from "vitest";
import { splitSecretInputMarkdown } from "./secretInputMarkdown";

describe("secretInputMarkdown", () => {
  it("parses target-agent as private scope for another agent", () => {
    const parts = splitSecretInputMarkdown(
      `<orgops-secret-input key="EMAILOCTOPUS_API_KEY" target-agent="assista-dev" label="EmailOctopus key" />`,
    );
    expect(parts).toHaveLength(1);
    expect(parts[0]).toEqual({
      kind: "secret-input",
      spec: {
        packageId: "",
        key: "EMAILOCTOPUS_API_KEY",
        label: "EmailOctopus key",
        submitLabel: "",
        description: "",
        scopeType: "private",
        scopeId: "assista-dev",
      },
    });
  });

  it("infers private scope when scope-id is set without scope-type", () => {
    const parts = splitSecretInputMarkdown(
      `<orgops-secret-input key="API_KEY" scope-id="worker-1" />`,
    );
    expect(parts).toHaveLength(1);
    expect(parts[0]).toMatchObject({
      kind: "secret-input",
      spec: {
        key: "API_KEY",
        scopeType: "private",
        scopeId: "worker-1",
      },
    });
  });
});
