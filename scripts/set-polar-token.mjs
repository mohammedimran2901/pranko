#!/usr/bin/env node
/**
 * Refresh the Polar access token used for checkout on pranko.xyz.
 *
 * Usage:
 *   node scripts/set-polar-token.mjs "polar_oat_..." [--server production|sandbox] [--dry-run]
 *
 *   1. Validates the token against the Polar API and lists your organizations/products.
 *   2. Updates POLAR_ACCESS_TOKEN (and optionally POLAR_SERVER) on the Vercel project `pranko`.
 *   3. Triggers a production redeploy.
 *
 * Get a token: Polar dashboard → Settings → Developers → Access Tokens → New
 */
import fs from "fs";
import os from "os";
import path from "path";

const VERCEL_PROJECT_ID = "prj_RlHwVYKzA0hbO02RPWJAU9WjpT7V";
const VERCEL_TEAM_ID = "team_WfYY0aRBDuAE0J9ELsz4bei5";
const VERCEL_PROJECT_NAME = "pranko";
const APP_URL = "https://www.pranko.xyz";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const serverIdx = args.indexOf("--server");
const serverArg = serverIdx !== -1 ? args[serverIdx + 1] : null;
const token = (args.find((a) => a.startsWith("polar_")) || process.env.POLAR_ACCESS_TOKEN || "").trim();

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
  console.log(`✓ Updated ${key} on Vercel project \`pranko\``);
}

async function main() {
  if (!token) {
    abort('No token given. Usage: node scripts/set-polar-token.mjs "polar_oat_..." [--server production|sandbox]');
  }

  const bases = serverArg
    ? [serverArg === "sandbox" ? "https://sandbox-api.polar.sh" : "https://api.polar.sh"]
    : ["https://api.polar.sh", "https://sandbox-api.polar.sh"];

  let working = null;
  let orgs = [];
  for (const base of bases) {
    console.log(`Checking token against ${base}…`);
    try {
      const res = await fetch(`${base}/v1/organizations`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const text = await res.text();
      if (!res.ok) {
        console.log(`   ✗ HTTP ${res.status}: ${text.slice(0, 120)}`);
        continue;
      }
      const data = JSON.parse(text);
      orgs = data.items || [];
      working = base;
      console.log(`✓ Token valid — ${orgs.length} organization(s): ${orgs.map((o) => `${o.name} (${o.id})`).join(", ")}`);
      break;
    } catch (e) {
      console.log(`   ✗ ${e.message}`);
    }
  }
  if (!working) abort("Token was rejected by both Polar production and sandbox APIs.");

  // Show products so the product-id env vars can be cross-checked.
  for (const org of orgs) {
    try {
      const res = await fetch(`${working}/v1/products?organization_id=${org.id}&limit=20`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) continue;
      const data = await res.json();
      console.log(
        `   ${org.name} products: ` +
          (data.items || []).map((p) => `${p.name} (${p.id})`).join(", ")
      );
    } catch {}
  }

  if (dryRun) {
    console.log("(dry run — nothing changed)");
    return;
  }

  await upsertEnv("POLAR_ACCESS_TOKEN", token);
  if (serverArg) {
    if (serverArg !== "sandbox" && serverArg !== "production") {
      abort("--server must be production or sandbox");
    }
    await upsertEnv("POLAR_SERVER", serverArg);
  }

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
  console.log(`\nTest checkout (~1 min):  curl -sS -X POST ${APP_URL}/api/checkout -H 'Content-Type: application/json' -d '{"locale":"en","type":"weekly"}'`);
}

main().catch((err) => {
  console.error("Fatal:", err?.message || err);
  process.exit(1);
});
