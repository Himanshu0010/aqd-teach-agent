// Migrations are TypeScript modules exporting SQL so no bundler ever needs a filesystem path to find them.
// Forward-only: never edit a migration that has shipped; add the next number instead.
import { sql as platform001 } from "./001_platform";

export type Migration = { name: string; sql: string };

export const migrations: readonly Migration[] = [{ name: "001_platform", sql: platform001 }];
