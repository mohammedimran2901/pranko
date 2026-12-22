/**
 * GET /api/status?id=<jobId>&fal=<falRequestId>
 * Polls fal.ai for video generation status and returns the video URL
 * when complete.
 */
import { NextRequest, NextResponse } from "next/server";
import { store } from "@/lib/store";
import { describeFalError } from "@/lib/fal";

const FAL_KEY = process.env.FAL_KEY || "";
const FAL_MODEL = process.env.FAL_MODEL || "fal-ai/xai/reference-to-video";

function authHeaders(): Record<string, string> {
  return { Authorization: `Key ${FAL_KEY}` };
}

function findVideoUrl(obj: any, depth = 0): string | null {
  if (!obj || depth > 20 || typeof obj !== "object") return null;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const f = findVideoUrl(item, depth + 1);
      if (f) return f;
    }
    return null;
  }
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string" && value.length > 10 && value.startsWith("http")) {
      if (/\.(mp4|webm|mov|avi|mkv)(\?|$)/i.test(value)) return value;
      if (key.toLowerCase() === "url") return value;
      if (/fal\.(ai|run|media)|falcdn|v\d+\.fal\.|storage\.googleapis/i.test(value)) return value;
    }
    if (typeof value === "object" && value !== null) {
      const f = findVideoUrl(value, depth + 1);
      if (f) return f;
    }
  }
  return null;
}

export async function GET(req: NextRequest) {
  const id = req.nextUrl.searchParams.get("id");
  const falRequestId = req.nextUrl.searchParams.get("fal");
  if (!id) return NextResponse.json({ error: "Missing job id" }, { status: 400 });

  let job: any = undefined;
  try { job = await store.getJob(id); } catch {}

  if (job?.status === "completed" && job?.resultVideoUrl) {
    return NextResponse.json({ id: job.id, status: "completed", shareToken: job.shareToken, resultVideoUrl: job.resultVideoUrl });
  }
  if (job?.status === "failed") {
    return NextResponse.json({ id: job.id, status: "failed", error: job.error });
  }

  const falId = falRequestId || job?.falRequestId;
  if (!falId) return NextResponse.json({ id, status: "generating" });

  const statusUrl = job?.falStatusUrl || `https://queue.fal.run/${FAL_MODEL}/requests/${falId}/status`;
  const resultUrl = job?.falResultUrl || `https://queue.fal.run/${FAL_MODEL}/requests/${falId}`;

  try {
    const statusRes = await fetch(statusUrl, { method: "GET", headers: authHeaders() });
    if (!statusRes.ok) {
      // 401/403 means the fal key itself is bad — fail fast instead of
      // making the user watch a spinner for 6 minutes.
      if ([401, 403, 404].includes(statusRes.status)) {
        const body = await statusRes.text().catch(() => "");
        const error = describeFalError(statusRes.status, "status check", body);
        if (job) {
          try { await store.updateJob(job.id, { status: "failed", error }); } catch {}
        }
        return NextResponse.json({ id, status: "failed", error });
      }
      return NextResponse.json({ id, status: "generating" });
    }

    const statusData = await statusRes.json();

    if (statusData.status === "COMPLETED") {
      const resultRes = await fetch(resultUrl, { method: "GET", headers: authHeaders() });
      if (!resultRes.ok) return NextResponse.json({ id, status: "generating" });

      const resultData = await resultRes.json();
      const videoUrl = resultData?.video?.url || findVideoUrl(resultData) || null;

      if (videoUrl) {
        if (job) {
          try { await store.updateJob(job.id, { status: "completed", resultVideoUrl: videoUrl, completedAt: Date.now() }); } catch {}
        }
        return NextResponse.json({ id, status: "completed", shareToken: job?.shareToken || "pending", resultVideoUrl: videoUrl });
      }
      return NextResponse.json({ id, status: "generating", debug: "video_url_missing" });
    }

    if (statusData.status === "FAILED" || statusData.status === "ERROR") {
      // Try to pull the real reason from fal's result endpoint.
      let detail = "Fal generation failed";
      try {
        const errRes = await fetch(resultUrl, { method: "GET", headers: authHeaders() });
        const txt = await errRes.text().catch(() => "");
        if (txt) {
          try {
            const parsed = JSON.parse(txt);
            detail =
              parsed?.detail ||
              parsed?.error?.message ||
              parsed?.error ||
              statusData?.error?.message ||
              statusData?.error ||
              detail;
          } catch {
            detail = txt.substring(0, 200) || detail;
          }
        }
      } catch {}
      try { if (job) await store.updateJob(job.id, { status: "failed", error: String(detail) }); } catch {}
      return NextResponse.json({ id, status: "failed", error: String(detail) });
    }

    return NextResponse.json({ id, status: "generating", falStatus: statusData.status });
  } catch (e: any) {
    console.error("[status] Exception:", e.message);
    return NextResponse.json({ id, status: "generating" });
  }
}