const CLAUDE_FAMILY_VERSION =
  /(opus|sonnet|haiku|fable|mythos)[-_.]?(\d{1,2})(?!\d)(?:[-_.](\d{1,2})(?!\d))?/;

/**
 * Claude Opus 4.7+ and every Claude 5.x model (Opus, Sonnet, Haiku, Fable, Mythos)
 * answer 400 to a non-default `temperature`. Matches first-party IDs (`claude-opus-4-7`),
 * Bedrock IDs (`us.anthropic.claude-sonnet-5-5-v1:0`) and OpenRouter IDs
 * (`anthropic/claude-opus-4.7`). Older names such as `claude-3-5-sonnet-20241022` or
 * `claude-sonnet-4-20250514` keep accepting it.
 */
export function claudeModelRejectsTemperature(modelName: string) {
  const normalized = modelName.trim().toLowerCase();
  if (!/claude|fable|mythos/.test(normalized)) return false;
  const match = CLAUDE_FAMILY_VERSION.exec(normalized);
  if (!match) return false;
  const family = match[1];
  if (family === "fable" || family === "mythos") return true;
  const major = Number(match[2]);
  const minor = match[3] === undefined ? 0 : Number(match[3]);
  if (major >= 5) return true;
  return family === "opus" && major === 4 && minor >= 7;
}
