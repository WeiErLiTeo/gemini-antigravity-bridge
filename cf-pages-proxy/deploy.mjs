import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const ACCOUNT = process.env.CF_ACCOUNT;
const EMAIL = process.env.CF_EMAIL;
const KEY = process.env.CF_KEY;
const PROJECT = process.env.CF_PROJECT;

if (!ACCOUNT || !EMAIL || !KEY || !PROJECT) {
  throw new Error("Missing CF_ACCOUNT / CF_EMAIL / CF_KEY / CF_PROJECT");
}

const API = "https://api.cloudflare.com/client/v4";
const AUTH_HEADERS = {
  "X-Auth-Email": EMAIL,
  "X-Auth-Key": KEY,
};

async function cfJson(path, init = {}) {
  const res = await fetch(API + path, {
    ...init,
    headers: { ...AUTH_HEADERS, ...(init.headers || {}) },
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  if (!res.ok || json.success === false) {
    throw new Error(`${path} -> HTTP ${res.status}: ${text.slice(0, 600)}`);
  }
  return json;
}

// 1. Get Pages direct-upload JWT
const tokenRes = await cfJson(`/accounts/${ACCOUNT}/pages/projects/${PROJECT}/upload-token`);
const jwt = tokenRes.result?.jwt;
if (!jwt) throw new Error("No upload JWT returned");

// 2. Upload static asset(s) from public/
const indexBuf = readFileSync("public/index.html");
const indexBase64 = indexBuf.toString("base64");
const indexHash = createHash("sha256").update(indexBase64 + "html").digest("hex").slice(0, 32);

const checkRes = await fetch(`${API}/pages/assets/check-missing`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${jwt}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ hashes: [indexHash] }),
});
const checkJson = await checkRes.json();
const missing = Array.isArray(checkJson.result) ? checkJson.result : [indexHash];

if (missing.includes(indexHash)) {
  const upRes = await fetch(`${API}/pages/assets/upload`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${jwt}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify([
      {
        key: indexHash,
        value: indexBase64,
        metadata: { contentType: "text/html; charset=utf-8" },
        base64: true,
      },
    ]),
  });
  const upText = await upRes.text();
  if (!upRes.ok) {
    throw new Error(`assets/upload -> HTTP ${upRes.status}: ${upText.slice(0, 500)}`);
  }
}

await fetch(`${API}/pages/assets/upsert-hashes`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${jwt}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({ hashes: [indexHash] }),
});

// 3. Wrap functions/[[path]].js (onRequest) into standard Pages Advanced Mode _worker.js
const fnSource = readFileSync("functions/[[path]].js", "utf8");
const workerSource = `${fnSource}

export default {
  async fetch(request, env, ctx) {
    return onRequest({
      request,
      env,
      params: {},
      data: {},
      waitUntil: ctx.waitUntil.bind(ctx),
      passThroughOnException: ctx.passThroughOnException.bind(ctx),
      next: (input, init) => env.ASSETS.fetch(input ?? request, init),
    });
  },
};
`;

const manifest = { "/index.html": indexHash };
const form = new FormData();
form.append("branch", "main");
form.append("manifest", JSON.stringify(manifest));
form.append(
  "_worker.js",
  new Blob([workerSource], { type: "application/javascript+module" }),
  "_worker.js",
);

const deployJson = await cfJson(`/accounts/${ACCOUNT}/pages/projects/${PROJECT}/deployments`, {
  method: "POST",
  body: form,
});

const r = deployJson.result || {};
console.log(
  JSON.stringify({
    ok: true,
    id: r.id,
    url: r.url,
    environment: r.environment,
    uses_functions: r.uses_functions,
    stage: r.latest_stage,
  }),
);
