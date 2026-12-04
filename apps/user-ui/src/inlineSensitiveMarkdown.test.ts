import { describe, expect, it } from "vitest";
import { hasInlineSensitiveData, splitInlineSensitiveText } from "./inlineSensitiveMarkdown";

describe("inlineSensitiveMarkdown", () => {
  it("parses ||secret|| and <sensitive> tags inline", () => {
    const parts = splitInlineSensitiveText(
      "Use key ||my-secret-pass|| and <sensitive label=\"API\">abc123</sensitive> here.",
    );
    expect(parts).toEqual([
      { kind: "text", text: "Use key " },
      { kind: "sensitive", value: "my-secret-pass" },
      { kind: "text", text: " and " },
      { kind: "sensitive", value: "abc123", label: "API" },
      { kind: "text", text: " here." },
    ]);
  });

  it("auto-masks high-confidence secret tokens inline", () => {
    const text = "Token is org_sk_1234567890abcdef1234 in prod.";
    expect(hasInlineSensitiveData(text)).toBe(true);
    expect(splitInlineSensitiveText(text)).toEqual([
      { kind: "text", text: "Token is " },
      { kind: "sensitive", value: "org_sk_1234567890abcdef1234", label: "Secret" },
      { kind: "text", text: " in prod." },
    ]);
  });

  it("leaves ordinary text untouched", () => {
    expect(hasInlineSensitiveData("Hello team, meeting at 3pm.")).toBe(false);
    expect(splitInlineSensitiveText("Hello team, meeting at 3pm.")).toEqual([
      { kind: "text", text: "Hello team, meeting at 3pm." },
    ]);
  });
});
