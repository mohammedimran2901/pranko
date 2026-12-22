#!/usr/bin/env node
/**
 * Point Pranko at a (new) Supabase project.
 *
 * Usage:
 *   node scripts/set-supabase-env.mjs <url> <anon_key> <service_role_key> [--dry-run]
 *
 *   1. Checks the URL/key works and that the `user_credits` + `prank_jobs` tables exist.
 *   2. Updates NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY and
 *      SUPABASE_SERVICE_ROLE_KEY on the Vercel project `pranko`.
 *   3. Triggers a production redeploy.
 *
 * Don't forget to run supabase/schema.sql in the new project's SQL editor first.
 */
import fs from "fs";
import os from "os";
import path from "path";

const VERCEL_PROJECT_ID = "prj_RlHwVYKzA0hbO02RPWJAU9WjpT7V";
const VERCEL_TEAM_ID = "team_WfYY0aRBDuAE0J9ELsz4bei5";
const VERCEL_PROJECT_NAME = "pranko";

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const dryRun = process.argv.includes("--dry-run");
const [url, anonKey, serviceKey] = args;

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
      try { return JSON.parse(fs.readFileSync(f, "utf-8")).token; } catch {}
    }
  }
  return process.env.VERCEL_TOKEN || "";
}

async function vercel(method, urlPath, body) {
  const t = readVercelToken();
  if (!t) abort("No Vercel token found (run `vercel login` first).");
  const res = await fetch(`https://api.vercel.com${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${t}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) abort(`Vercel API ${method} ${urlPath} failed (${res.status}): ${text.slice(0, 300)}`);
  try { return JSON.parse(text); } catch { return text; }
}

async function upsertEnv(key, value) {
  const envs = await vercel("GET", `/v10/projects/${VERCEL_PROJECT_ID}/env?teamId=${VERCEL_TEAM_ID}`);
  const item = (envs.envs || []).find((e) => e.key === key);
  if (!item) abort(`${key} env var not found on the Vercel pranko project.`);
  await vercel("PATCH", `/v10/projects/${VERCEL_PROJECT_ID}/env/${item.id}?teamId=${VERCEL_TEAM_ID}`, {
    value,
    target: ["production", "preview"],
    type: item.type === "sensitive" ? "sensitive" : item.type || "encrypted",
  });
  console.log(`✓ Updated ${key}`);
}

async function main() {
  if (!url || !anonKey || !serviceKey) {
    abort("Usage: node scripts/set-supabase-env.mjs <url> <anon_key> <service_role_key> [--dry-run]");
  }
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(url)) {
    abort("URL should look like https://<project-ref>.supabase.co");
  }
  const base = url.replace(/\/$/, "");

  console.log(`Checking ${base} …`);
  let res;
  try {
    res = await fetch(`${base}/rest/v1/user_credits?select=user_id&limit=1`, {
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    abort(`Could not reach ${base}: ${e.message}`);
  }
  if (res.status === 401 || res.status === 403) {
    abort(`Supabase rejected the service_role key (HTTP ${res.status}) — double-check you copied the service_role key.`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    abort(`user_credits table check failed (HTTP ${res.status}): ${text.slice(0, 200)} — did you run supabase/schema.sql?`);
  }
  const jobs = await fetch(`${base}/rest/v1/prank_jobs?select=id&limit=1`, {
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}` },
    signal: AbortSignal.timeout(8000),
  }).catch(() => null);
  if (!jobs || !jobs.ok) {
    console.warn("⚠️  Could not read prank_jobs — run the whole supabase/schema.sql (the job store uses it).");
  } else {
    console.log("✓ Supabase reachable, user_credits + prank_jobs tables exist");
  }

  if (dryRun) {
    console.log("(dry run — nothing changed)");
    return;
  }

  await upsertEnv("NEXT_PUBLIC_SUPABASE_URL", base);
  await upsertEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", anonKey);
  await upsertEnv("SUPABASE_SERVICE_ROLE_KEY", serviceKey);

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
  console.log("\nVerify in ~1 min:  curl -sS https://www.pranko.xyz/api/health");
}

main().catch((err) => {
  console.error("Fatal:", err?.message || err);
  process.exit(1);
});
