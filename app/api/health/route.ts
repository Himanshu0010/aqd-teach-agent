// Which keys are configured, so the page can say what is missing.
export function GET() {
  return Response.json({
    steel: !!process.env.STEEL_API_KEY,
    anthropic: !!process.env.ANTHROPIC_API_KEY,
    openai: !!process.env.OPENAI_API_KEY,
  });
}
