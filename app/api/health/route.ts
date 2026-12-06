import { withRequestLog } from "@/lib/http-log";

// Which keys are configured, so the page can say what is missing. A monitor may poll it, so a healthy answer is logged at debug.
export function GET(req: Request) {
  return withRequestLog(
    req,
    () =>
      Response.json({
        steel: !!process.env.STEEL_API_KEY,
        anthropic: !!process.env.ANTHROPIC_API_KEY,
        openai: !!process.env.OPENAI_API_KEY,
      }),
    { quiet: true },
  );
}
