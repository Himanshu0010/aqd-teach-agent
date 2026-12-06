// Migrations are TypeScript modules exporting SQL so no bundler ever needs a filesystem path to find them.
// Forward-only: never edit a migration that has shipped; add the next number instead.
import { sql as platform001 } from "./001_platform";
import { sql as platform002 } from "./002_research";
import { sql as platform003 } from "./003_question_log";
import { sql as platform004 } from "./004_personal_layer";
import { sql as platform005 } from "./005_memory_listing";
import { sql as platform006 } from "./006_command_turns";
import { sql as platform007 } from "./007_trace_ids";

export type Migration = { name: string; sql: string };

export const migrations: readonly Migration[] = [
  { name: "001_platform", sql: platform001 },
  { name: "002_research", sql: platform002 },
  { name: "003_question_log", sql: platform003 },
  { name: "004_personal_layer", sql: platform004 },
  { name: "005_memory_listing", sql: platform005 },
  { name: "006_command_turns", sql: platform006 },
  { name: "007_trace_ids", sql: platform007 },
];
