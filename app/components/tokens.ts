// {{name}} tokens in the instructions versus the task's inputs. Pure, so it can be unit-tested.

/** Every {{token}} in the text, in order of first appearance (the text inside the braces, trimmed). */
export function tokensIn(instructions: string): string[] {
  const found: string[] = [];
  for (const m of instructions.matchAll(/\{\{([^{}]*)\}\}/g)) {
    const name = m[1].trim();
    if (!found.includes(name)) found.push(name);
  }
  return found;
}

/** `unknown`: tokens that name no input (they would reach the agent as literal text). `unused`: inputs the instructions never mention. */
export function tokenIssues(instructions: string, inputNames: string[]): { unknown: string[]; unused: string[] } {
  const names = new Set(inputNames.map((n) => n.trim()).filter(Boolean));
  const used = tokensIn(instructions);
  return { unknown: used.filter((t) => !names.has(t)), unused: [...names].filter((n) => !used.includes(n)) };
}
