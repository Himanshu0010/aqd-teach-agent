// Helpers for converting the old procedure.json format. Pure, so they can be unit-tested.

/** A {{placeholder}} or a URL: the values an old step carried that the instruction text may not repeat. */
const KEPT_VALUE = /^(\{\{\s*[a-z][a-z0-9_]*\s*\}\}|https?:\/\/\S+)$/i;

/** One old step as a line of instructions: its text, plus its value when that is a placeholder or URL the text does not already contain. */
export function legacyStepText(s: { instruction: string; value?: string }): string {
  const text = s.instruction.trim();
  const value = (s.value ?? "").trim();
  if (value && KEPT_VALUE.test(value) && !text.includes(value)) return `${text} (value: ${value})`;
  return text;
}
