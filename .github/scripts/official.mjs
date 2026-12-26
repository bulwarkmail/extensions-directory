// One request to /api/v2/official for the Official extensions workflow. Writes
// what the directory answered to result/ and fails the job when it refused.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const { ACTION, TARGET, SHA256, NOTES, DIRECTORY, ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN } = process.env;
mkdirSync("result", { recursive: true });

function stop(message) {
  writeFileSync("result/result.json", JSON.stringify({ error: message }, null, 2));
  console.log(`::error::${message.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A")}`);
  process.exit(1);
}

/** The directory takes each token once, so every request gets its own. */
async function idToken() {
  const res = await fetch(`${ACTIONS_ID_TOKEN_REQUEST_URL}&audience=${encodeURIComponent(DIRECTORY)}`, { headers: { Authorization: `Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}` } });
  if (!res.ok) stop(`GitHub gave no OIDC token (${res.status})`);
  return (await res.json()).value;
}

async function ask(method, path, body) {
  const res = await fetch(`${DIRECTORY}/api/v2/official${path}`, {
    method,
    headers: { Authorization: `Bearer ${await idToken()}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  if (res.ok) return res;
  const answer = await res.json().catch(() => null);
  return stop(answer?.error ? `${answer.error.message} (${answer.error.code})` : `The directory answered ${res.status}`);
}

const submission = `/submissions/${encodeURIComponent(TARGET)}`;
let result;
if (ACTION === "reserve") {
  result = (await (await ask("POST", "/extensions", { slug: TARGET })).json()).data;
} else if (ACTION === "approve" || ACTION === "reject") {
  result = (await (await ask("POST", `${submission}/${ACTION}`, { artifactSha256: SHA256 || null, notes: NOTES })).json()).data;
} else if (ACTION === "show") {
  result = (await (await ask("GET", submission)).json()).data;
  if (result.files.length) {
    const zip = Buffer.from(await (await ask("GET", `${submission}/bundle`)).arrayBuffer());
    if (createHash("sha256").update(zip).digest("hex") !== result.bundle.sha256) stop("The bundle changed while it was read; run show again");
    writeFileSync("result/bundle.zip", zip);
    const before = result.diff?.previousVersion;
    if (before) {
      const res = await fetch(`${DIRECTORY}/api/v2/extensions/${encodeURIComponent(result.slug)}/versions/${encodeURIComponent(before)}/bundle`);
      if (res.ok) writeFileSync("result/previous.zip", Buffer.from(await res.arrayBuffer()));
      else console.log(`::warning::${result.slug} ${before} could not be fetched (${res.status}), so there is nothing to compare with`);
    }
  }
} else stop(`Unknown action ${ACTION}`);
writeFileSync("result/result.json", JSON.stringify(result, null, 2));
console.log(`${ACTION} ${TARGET}: ${result.status}`);
