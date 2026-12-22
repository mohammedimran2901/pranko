/**
 * GET /api/health
 *
 * Quick production check: reports whether FAL_KEY is configured and whether
 * fal.ai accepts it. Handy after rotating the key:
 *   curl https://www.pranko.xyz/api/health
 *
 * Never returns the key itself.
 */
import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const key = process.env.FAL_KEY || "";
  const model = process.env.FAL_MODEL || "fal-ai/xai/reference-to-video";

  const falKey: { configured: boolean; valid?: boolean; error?: string } = {
    configured: key.length >= 10,
  };

  if (falKey.configured) {
    try {
      const res = await fetch("https://rest.fal.ai/storage/upload/initiate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Key ${key}` },
        body: JSON.stringify({ content_type: "image/jpeg", file_name: "pranko-health-check.jpg" }),
      });
      falKey.valid = res.ok;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        falKey.error = `HTTP ${res.status}${text ? `: ${text.substring(0, 120)}` : ""}`;
      }
    } catch (e: any) {
      falKey.error = e.message || "network error";
    }
  }

  const ok = Boolean(falKey.configured && falKey.valid);
  return NextResponse.json({ ok, model, falKey }, { status: ok ? 200 : 503 });
}
