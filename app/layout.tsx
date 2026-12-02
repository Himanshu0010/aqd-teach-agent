import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "Teach the agent",
  description: "Show the agent a browser task once, review the procedure, then let it run.",
};

export default function RootLayout({ children }: LayoutProps<"/">) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
