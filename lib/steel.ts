import Steel from "steel-sdk";

let client: Steel | undefined;

/** Steel Cloud client, created on first use so a missing key fails the call, not the app. */
export function getSteel(): Steel {
  if (!process.env.STEEL_API_KEY) throw new Error("STEEL_API_KEY is not set in .env");
  return (client ??= new Steel());
}
