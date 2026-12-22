#!/usr/bin/env node
/**
 * Verify the FAL_KEY used by Pranko against the fal.ai API.
 *
 * Usage:
 *   node scripts/check-fal-key.mjs
 *
 * Reads FAL_KEY from .env.local (falls back to the process environment) and
 * makes a read-only call to fal.ai's upload-initiate endpoint. A 200 means the
 * key is accepted; 401 "API key has been revoked" means it must be replaced at
 * https://fal.ai/dashboard/keys.
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ENV_PATH = path.resolve(__dirname, "..", ".env.local");

function readEnvFile(file) {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

async function main() {
  const env = { ...readEnvFile(ENV_PATH), ...process.env };
  const key = (env.FAL_KEY || "").trim();

  if (!key || key.length < 10) {
    console.error("✗ FAL_KEY is not set (checked .env.local and the environment).");
    process.exit(1);
  }

  console.log(`FAL_KEY: ${key.slice(0, 6)}… (${key.length} chars) — checking with fal.ai…`);

  const res = await fetch("https://rest.fal.ai/storage/upload/initiate", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Key ${key}` },
    body: JSON.stringify({ content_type: "image/jpeg", file_name: "pranko-key-check.jpg" }),
  });

  const text = await res.text();
  if (!res.ok) {
    console.error(`✗ FAL_KEY rejected (HTTP ${res.status}): ${text.substring(0, 200)}`);
    console.error("  → Create a new key at https://fal.ai/dashboard/keys and update FAL_KEY.");
    process.exit(1);
  }

  let fileUrl = "";
  try {
    fileUrl = JSON.parse(text).file_url || "";
  } catch {}
  console.log(`✓ FAL_KEY is valid${fileUrl ? ` (upload URL issued: ${fileUrl.substring(0, 60)}…)` : ""}`);
}

main().catch((err) => {
  console.error("✗ Check failed:", err?.message || err);
  process.exit(1);
});
