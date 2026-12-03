// Usage: npm run recompile -- <procedure id>
// Rebuilds runs/<id>/task.json and instructions.md from the saved demo (steps.json, narration.txt) with the Flue compiler.
import { recompile, toMarkdown } from "../lib/procedures";

// A script is its own process: keep Flue's state in memory so it never contends with a running server for runs/flue.db.
process.env.FLUE_DB ??= ":memory:";

const id = process.argv[2];
if (!id) {
  console.error("usage: npm run recompile -- <procedure id>   (ids are folder names under runs/)");
  process.exit(2);
}
try {
  const detail = await recompile(id);
  console.log(toMarkdown(detail.task));
  console.log(`saved runs/${id}/task.json and instructions.md`);
  process.exit(0);
} catch (e) {
  console.error(String((e as Error).message || e));
  process.exit(1);
}
