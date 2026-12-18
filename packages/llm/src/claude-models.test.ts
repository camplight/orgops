import { describe, expect, it } from "vitest";
import { claudeModelRejectsTemperature } from "./claude-models";

describe("claudeModelRejectsTemperature", () => {
  it.each([
    "claude-opus-4-7",
    "claude-opus-4-8",
    "claude-opus-5",
    "claude-opus-5-5",
    "claude-sonnet-5",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "claude-fable-5-2",
    "claude-mythos-5-2",
    "anthropic/claude-opus-4.7",
    "anthropic.claude-opus-5-5",
    "us.anthropic.claude-sonnet-5-5-v1:0",
    "global.anthropic.claude-fable-5-2-v1:0",
  ])("rejects temperature for %s", (model) => {
    expect(claudeModelRejectsTemperature(model)).toBe(true);
  });

  it.each([
    "claude-opus-4-6",
    "claude-sonnet-4-6",
    "claude-haiku-4-5",
    "claude-opus-4-1-20250805",
    "claude-sonnet-4-20250514",
    "claude-3-5-sonnet-20241022",
    "us.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "anthropic/claude-sonnet-4.5",
    "gpt-5.5",
    "mistral-large-latest",
    "gemini-3-pro",
  ])("keeps temperature for %s", (model) => {
    expect(claudeModelRejectsTemperature(model)).toBe(false);
  });
});
