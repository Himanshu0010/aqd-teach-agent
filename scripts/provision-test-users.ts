import { credentialsPath, provisionTestUsers } from "../lib/auth";

try {
  await provisionTestUsers(process.argv.slice(2));
  console.log(`Test users created. Private credentials: ${credentialsPath}`);
} catch (error) {
  console.error(`Could not provision test users: ${error instanceof Error ? error.message : "unknown error"}`);
  process.exitCode = 1;
}
