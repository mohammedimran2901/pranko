#!/usr/bin/env node
/**
 * One-command FAL_KEY rotation for Pranko.
 *
 * Usage:
 *   node scripts/set-fal-key.mjs "<key_id>:<key_secret>"
 *   FAL_KEY="<key_id>:<key_secret>" node scripts/set-fal-key.mjs
 *   node scripts/set-fal-key.mjs "<key_id>:<key_secret>" --dry-run
 *
 * What it does:
 *   1. Validates the key against fal.ai (does nothing if rejected).
 *   2. Updates local .env files (pranko, pranko-content, pranko-video-pipeline).
 *   3. Updates the FAL_KEY env var on the Vercel project `pranko`.
 *   4. Triggers a production redeploy so the new key goes live.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, "..");
const WORKSPACE = path.resolve(PROJECT_DIR, "..");

const VERCEL_PROJECT_ID = "prj_RlHwVYKzA0hbO02RPWJAU9WjpT7V";
const VERCEL_TEAM_ID = "team_WfYY0aRBDuAE0J9ELsz4bei5";
const VERCEL_PROJECT_NAME = "pranko";
const APP_URL = "https://www.pranko.xyz";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const keyArg = args.find((a) => !a.startsWith("--"));
const key = (keyArg || process.env.FAL_KEY || "").trim();

const envFiles = [
  path.join(PROJECT_DIR, ".env.local"),
  path.join(WORKSPACE, "pranko-content", ".env"),
  path.join(WORKSPACE, "pranko-video-pipeline", ".env.local"),
];

function abort(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

function readVercelToken() {
  const candidates = [
    path.join(os.homedir(), ".local/share/com.vercel.cli/auth.json"),
    path.join(os.homedir(), ".config/vercel/auth.json"),
  ];
  for (const f of candidates) {
    if (fs.existsSync(f)) {
      try {
        return JSON.parse(fs.readFileSync(f, "utf-8")).token;
      } catch {}
    }
  }
  return process.env.VERCEL_TOKEN || "";
}

async function vercel(method, urlPath, body) {
  const token = readVercelToken();
  if (!token) abort("No Vercel token found (run `vercel login` first).");
  const res = await fetch(`https://api.vercel.com${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) abort(`Vercel API ${method} ${urlPath} failed (${res.status}): ${text.substring(0, 300)}`);
  return data;
}

function upsertEnvFile(file, value) {
  if (!fs.existsSync(file)) return false;
  const lines = fs.readFileSync(file, "utf-8").split(/\r?\n/);
  let replaced = false;
  const next = lines.map((line) => {
    if (/^\s*FAL_KEY\s*=/.test(line)) {
      replaced = true;
      return `FAL_KEY=${value}`;
    }
    return line;
  });
  if (!replaced) next.push(`FAL_KEY=${value}`);
  fs.writeFileSync(file, next.join("\n"));
  return true;
}

async function main() {
  if (!key) {
    abort(
      'No key given. Usage: node scripts/set-fal-key.mjs "<key_id>:<key_secret>"\n' +
        "  (create one at https://fal.ai/dashboard/keys)"
    );
  }
  if (!/^[0-9a-zA-Z_-]{8,}:[0-9a-zA-Z_-]{8,}$/.test(key)) {
    abort("That doesn't look like a fal.ai key (expected <key_id>:<key_secret>).");
  }

  console.log(`Checking key ${key.slice(0, 6)}… with fal.ai…`);
  const res = await fetch("https://rest.fal.ai/storage/upload/initiate", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Key ${key}` },
    body: JSON.stringify({ content_type: "image/jpeg", file_name: "pranko-key-check.jpg" }),
  });
  const text = await res.text();
  if (!res.ok) abort(`fal.ai rejected the key (HTTP ${res.status}): ${text.substring(0, 200)}`);
  console.log("✓ Key is valid at fal.ai");

  if (dryRun) {
    console.log("(dry run — nothing changed)");
    return;
  }

  // 1. Local env files
  for (const f of envFiles) {
    if (upsertEnvFile(f, key)) console.log(`✓ Updated ${f}`);
    else console.log(`– Skipped (missing): ${f}`);
  }

  // 2. Vercel env var
  const envs = await vercel("GET", `/v10/projects/${VERCEL_PROJECT_ID}/env?teamId=${VERCEL_TEAM_ID}`);
  const falEnv = (envs.envs || []).find((e) => e.key === "FAL_KEY");
  if (!falEnv) abort("FAL_KEY env var not found on the Vercel pranko project.");
  await vercel("PATCH", `/v10/projects/${VERCEL_PROJECT_ID}/env/${falEnv.id}?teamId=${VERCEL_TEAM_ID}`, {
    value: key,
    target: ["production", "preview"],
    type: "sensitive",
  });
  console.log("✓ Updated FAL_KEY on Vercel project `pranko`");

  // 3. Redeploy production from the latest production deployment
  const deps = await vercel(
    "GET",
    `/v6/deployments?projectId=${VERCEL_PROJECT_ID}&target=production&limit=1&teamId=${VERCEL_TEAM_ID}`
  );
  const latest = deps.deployments?.[0];
  if (!latest) abort("No production deployment found to redeploy.");
  const redeploy = await vercel("POST", `/v13/deployments?teamId=${VERCEL_TEAM_ID}`, {
    name: VERCEL_PROJECT_NAME,
    deploymentId: latest.id,
    target: "production",
  });
  console.log(`✓ Redeploy triggered: https://${redeploy.url}`);

  console.log(`\nVerify in ~1 minute:  curl -sS ${APP_URL}/api/health`);
  console.log("Then test a real generation at https://www.pranko.xyz/create");
}

main().catch((err) => {
  console.error("Fatal:", err?.message || err);
  process.exit(1);
});
