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

  // Supabase reachability — credits fall back to in-memory when it's down.
  const supaUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const supaKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  let supabaseHost: string | null = null;
  try {
    if (supaUrl) supabaseHost = new URL(supaUrl).hostname;
  } catch {
    supabaseHost = "invalid-url";
  }
  const supabase: { configured: boolean; host?: string | null; reachable?: boolean; error?: string } = {
    configured: Boolean(supaUrl && supaKey),
    host: supabaseHost,
  };
  if (supabase.configured) {
    try {
      const res = await fetch(`${supaUrl}/rest/v1/user_credits?select=user_id&limit=1`, {
        headers: { apikey: supaKey, Authorization: `Bearer ${supaKey}` },
        signal: AbortSignal.timeout(4000),
      });
      supabase.reachable = res.ok;
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        supabase.error = `HTTP ${res.status}${text ? `: ${text.substring(0, 120)}` : ""}`;
      }
    } catch (e: any) {
      supabase.reachable = false;
      supabase.error = e.message || "network error";
    }
  }

  const ok = Boolean(falKey.configured && falKey.valid);
  const creditsBackend = supabase.configured && supabase.reachable ? "supabase" : "memory";
  return NextResponse.json(
    { ok, model, falKey, supabase, creditsBackend },
    { status: ok ? 200 : 503 }
  );
}
