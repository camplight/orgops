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

  it("hides ALL secrets when multiple mixed-format credentials appear in one message", () => {
    const text = [
      "AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "EMAILOCTOPUS_API_KEY=a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "STRIPE_KEY=sk_live_1234567890abcdef123456",
    ].join("\n");
    const sensitiveParts = splitInlineSensitiveText(text).filter((part) => part.kind === "sensitive");
    expect(sensitiveParts.map((part) => part.value)).toEqual([
      "AKIAIOSFODNN7EXAMPLE",
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
      "sk_live_1234567890abcdef123456",
    ]);
  });

  it("hides multiple Bearer tokens, Stripe/GitHub/EmailOctopus keys, and explicit markers together", () => {
    const text =
      "First ||alpha-123|| then Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789 and github_pat_1234567890abcdefghij1234 and ||beta-456||";
    const sensitiveParts = splitInlineSensitiveText(text).filter((part) => part.kind === "sensitive");
    expect(sensitiveParts).toHaveLength(4);
    expect(sensitiveParts.map((part) => part.value)).toEqual([
      "alpha-123",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789",
      "github_pat_1234567890abcdefghij1234",
      "beta-456",
    ]);
  });

  it("does not mask placeholder values in KEY=value examples", () => {
    const text = "Set API_KEY=<your-key> and CLIENT_SECRET=${SECRET_VAL} or PASSWORD=changeme";
    expect(hasInlineSensitiveData(text)).toBe(false);
  });

  it("leaves ordinary text untouched", () => {
    expect(hasInlineSensitiveData("Hello team, meeting at 3pm.")).toBe(false);
    expect(splitInlineSensitiveText("Hello team, meeting at 3pm.")).toEqual([
      { kind: "text", text: "Hello team, meeting at 3pm." },
    ]);
  });
});
