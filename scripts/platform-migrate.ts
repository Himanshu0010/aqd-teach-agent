// Applies pending platform migrations to AQD_PLATFORM_DATABASE_URL: `npm run platform:migrate`.
import { closePlatformPool, getPlatformPool, migrate } from "../lib/platform/db";

async function main() {
  const applied = await migrate(getPlatformPool());
  console.log(applied.length ? `Applied platform migrations: ${applied.join(", ")}` : "Platform database is up to date.");
}

main()
  .catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(closePlatformPool);
