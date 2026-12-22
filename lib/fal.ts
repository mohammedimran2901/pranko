/**
 * Fal.ai HTTP client for prank video generation using xAI Grok Imagine.
 * Uses FAL_KEY from env to call Fal.ai REST API directly.
 *
 * Model: fal-ai/xai/reference-to-video (Grok Imagine)
 * Input: image + text prompt → output: video
 *
 * Reliable xAI infrastructure. $0.25 per 5-second video at 480p.
 * 9:16 aspect ratio for TikTok/Reels/Shorts.
 */

const FAL_BASE = "https://queue.fal.run";
const STORAGE_BASE = "https://rest.fal.ai/storage";
const FAL_KEY = process.env.FAL_KEY || "";
const FAL_MODEL = process.env.FAL_MODEL || "fal-ai/xai/reference-to-video";

function authHeaders(): Record<string, string> {
  return { Authorization: `Key ${FAL_KEY}` };
}

function requireFalKey(): void {
  if (!FAL_KEY || FAL_KEY.length < 10) {
    throw new Error("FAL_KEY is not configured. Add it to .env.");
  }
}

/**
 * Turn a fal.ai error body into a readable message. Recognises the
 * "API key has been revoked" response so the failure is obvious in logs
 * and in the UI instead of a generic 401.
 */
export function describeFalError(status: number, label: string, bodyText: string): string {
  let detail = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    detail = parsed?.detail || parsed?.error?.message || parsed?.error || parsed?.message || bodyText;
  } catch {
    // Body was not JSON — keep the raw text.
  }
  detail = String(detail ?? "").trim();
  if (status === 401 || status === 403 || /revoked|invalid api key|invalid key/i.test(detail)) {
    return `fal.ai rejected the FAL_KEY (${detail || `HTTP ${status}`}). Create a new key at https://fal.ai/dashboard/keys and update FAL_KEY.`;
  }
  return `Fal ${label} failed (${status}): ${detail.substring(0, 300)}`;
}

/** Helper: safely parse JSON from a response, throwing a clear error on failure. */
async function safeJson(res: Response, label: string): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Fal ${label} returned non-JSON (status ${res.status}): ${text.substring(0, 300)}`
    );
  }
}

export async function uploadImage(base64DataUri: string): Promise<string> {
  requireFalKey();
  const match = base64DataUri.match(/^data:(image\/\w+);base64,(.+)$/);
  if (!match) throw new Error("Invalid data URI");
  const contentType = match[1];
  const base64Data = match[2];
  const buffer = Buffer.from(base64Data, "base64");
  const ext = contentType.split("/")[1] || "png";

  const initRes = await fetch(`${STORAGE_BASE}/upload/initiate`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Key ${FAL_KEY}` },
    body: JSON.stringify({ content_type: contentType, file_name: `selfie.${ext}` }),
  });
  if (!initRes.ok) {
    const text = await initRes.text();
    throw new Error(describeFalError(initRes.status, "upload initiate", text));
  }
  const { upload_url, file_url } = await safeJson(initRes, "upload initiate");

  const uploadRes = await fetch(upload_url, {
    method: "PUT", headers: { "Content-Type": contentType }, body: buffer,
  });
  if (!uploadRes.ok) {
    const text = await uploadRes.text();
    throw new Error(`Fal upload PUT failed: ${uploadRes.status} ${text.substring(0, 200)}`);
  }
  return file_url;
}

export async function submitVideoGeneration(prompt: string, imageUrl: string): Promise<{ requestId: string; statusUrl: string; resultUrl: string }> {
  requireFalKey();
  const response = await fetch(`${FAL_BASE}/${FAL_MODEL}`, {
    method: "POST",
    headers: { Authorization: `Key ${FAL_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      prompt,
      reference_image_urls: [imageUrl],
      duration: 5,
      resolution: "480p",
      aspect_ratio: "9:16",
    }),
  });
  const data = await safeJson(response, "generation submit");
  if (!response.ok) {
    throw new Error(describeFalError(response.status, "generation submit", JSON.stringify(data)));
  }
  return {
    requestId: data.request_id,
    statusUrl: data.status_url,
    resultUrl: data.response_url,
  };
}

export async function pollForVideoResult(
  requestId: string, maxRetries = 60, intervalMs = 2000
): Promise<{ videoUrl: string }> {
  const statusUrl = `${FAL_BASE}/${FAL_MODEL}/requests/${requestId}/status`;
  const resultUrl = `${FAL_BASE}/${FAL_MODEL}/requests/${requestId}`;

  for (let i = 0; i < maxRetries; i++) {
    const statusRes = await fetch(statusUrl, { method: "GET", headers: authHeaders() });
    if (!statusRes.ok) { await new Promise(r => setTimeout(r, intervalMs)); continue; }
    const statusData = await safeJson(statusRes, "status poll");

    if (statusData.status === "COMPLETED") {
      for (let r = 0; r < 10; r++) {
        const resultRes = await fetch(resultUrl, { method: "GET", headers: authHeaders() });
        if (resultRes.ok) {
          const resultData = await safeJson(resultRes, "result fetch");
          const videoUrl = resultData?.video?.url || "";
          if (videoUrl) return { videoUrl };
        }
        await new Promise(r => setTimeout(r, 2000));
      }
      throw new Error("Fal result fetch failed after retries");
    }
    if (statusData.status === "FAILED" || statusData.status === "ERROR") {
      throw new Error("Fal generation failed");
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error("Fal generation timed out");
}