/**
 * Credential discovery: the OAuth client JSON must be found under either the
 * tidy name or the name Google Cloud Console actually downloads it as.
 */
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const expect = (desc, condition) => {
  if (!condition) failures++;
  console.log(`  ${condition ? "PASS" : "FAIL"}: ${desc}`);
};

const FIXTURE = JSON.stringify({
  installed: { client_id: "test-id.apps.googleusercontent.com", client_secret: "test-secret" },
});

async function loadFrom(filename, contents = FIXTURE) {
  const dir = await mkdtemp(join(tmpdir(), "ga4-creds-"));
  await writeFile(join(dir, filename), contents);
  process.env.GA4_CONFIG_DIR = dir;
  // Fresh import each time so nothing is cached across cases.
  const mod = await import(`../dist/auth.js?t=${Date.now()}${Math.random()}`);
  try {
    return { ok: true, value: await mod.loadClientCredentials() };
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// The environment must not leak into these cases.
delete process.env.GA4_CLIENT_ID;
delete process.env.GA4_CLIENT_SECRET;

console.log("CREDENTIAL DISCOVERY:");

const tidy = await loadFrom("credentials.json");
expect("finds credentials.json", tidy.ok && tidy.value.clientSecret === "test-secret");

const downloaded = await loadFrom(
  "client_secret_172263160887-abc123.apps.googleusercontent.com.json",
);
expect(
  "finds the raw client_secret_*.json download name",
  downloaded.ok && downloaded.value.clientSecret === "test-secret",
);

const webEnvelope = await loadFrom(
  "credentials.json",
  JSON.stringify({ web: { client_id: "w", client_secret: "ws" } }),
);
expect("accepts a web envelope", webEnvelope.ok && webEnvelope.value.clientSecret === "ws");

const bare = await loadFrom(
  "credentials.json",
  JSON.stringify({ client_id: "b", client_secret: "bs" }),
);
expect("accepts a bare object", bare.ok && bare.value.clientSecret === "bs");

const missing = await loadFrom("unrelated.json");
expect("errors when nothing matches", !missing.ok);
expect(
  "the error names both accepted filenames",
  !missing.ok &&
    missing.error.includes("credentials.json") &&
    missing.error.includes("client_secret_"),
);

const malformed = await loadFrom("credentials.json", JSON.stringify({ installed: {} }));
expect("errors on a file with no client_id/secret", !malformed.ok);

console.log("\nSERVICE ACCOUNT DISCOVERY:");

const SA_KEY = JSON.stringify({
  type: "service_account",
  client_email: "mcp@test-project.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\\nnot-a-real-key\\n-----END PRIVATE KEY-----\\n",
});

async function withDir(files, fn) {
  const dir = await mkdtemp(join(tmpdir(), "ga4-sa-"));
  for (const [name, contents] of Object.entries(files)) await writeFile(join(dir, name), contents);
  process.env.GA4_CONFIG_DIR = dir;
  const mod = await import(`../dist/auth.js?t=${Date.now()}${Math.random()}`);
  try {
    return await fn(mod, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

delete process.env.GA4_SERVICE_ACCOUNT_KEY;
delete process.env.GA4_ACCESS_TOKEN;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;

await withDir({ "service-account.json": SA_KEY }, async (mod) => {
  const found = await mod.findServiceAccountKey();
  expect("finds service-account.json", found?.key.client_email === "mcp@test-project.iam.gserviceaccount.com");
});

await withDir({ "credentials.json": FIXTURE, "test-project-1a2b3c4d5e6f.json": SA_KEY }, async (mod) => {
  const found = await mod.findServiceAccountKey();
  expect("finds a key under its downloaded <project>-<hash>.json name", found?.path.endsWith("test-project-1a2b3c4d5e6f.json"));
});

await withDir({ "credentials.json": FIXTURE }, async (mod) => {
  expect("an OAuth client JSON is not mistaken for a key", (await mod.findServiceAccountKey()) === undefined);
});

await withDir({}, async (mod, dir) => {
  const keyPath = join(dir, "elsewhere.json");
  await writeFile(keyPath, SA_KEY);
  process.env.GA4_SERVICE_ACCOUNT_KEY = keyPath;
  const found = await mod.findServiceAccountKey();
  expect("GA4_SERVICE_ACCOUNT_KEY is honored", found?.path === keyPath);
  process.env.GA4_SERVICE_ACCOUNT_KEY = join(dir, "missing.json");
  let error = "";
  try {
    await mod.findServiceAccountKey();
  } catch (err) {
    error = err.message;
  }
  expect("a bad GA4_SERVICE_ACCOUNT_KEY path is an error, not a silent fallback", error.includes("GA4_SERVICE_ACCOUNT_KEY"));
  delete process.env.GA4_SERVICE_ACCOUNT_KEY;
});

await withDir({ "credentials.json": FIXTURE }, async (mod, dir) => {
  const keyPath = join(dir, "..", `gac-${Date.now()}.json`);
  await writeFile(keyPath, SA_KEY);
  process.env.GOOGLE_APPLICATION_CREDENTIALS = keyPath;
  const found = await mod.findServiceAccountKey();
  expect("falls back to GOOGLE_APPLICATION_CREDENTIALS", found?.path === keyPath);
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  await rm(keyPath, { force: true });
});

// With a key present and no OAuth token cached, the server must take the
// service-account path (this fake key fails to sign, offline) rather than
// complain about a missing token.json.
await withDir({ "service-account.json": SA_KEY }, async (mod) => {
  let error = "";
  try {
    await mod.getAccessToken();
  } catch (err) {
    error = err.message;
  }
  expect("prefers the service account over the OAuth token", error.includes("service account mcp@test-project"));
  expect("still offers both auth routes in the hint", error.includes("service-account key") && error.includes("npm run auth"));
});

console.log(`\n${failures === 0 ? "ALL ASSERTIONS PASSED" : `${failures} ASSERTION(S) FAILED`}`);
process.exit(failures === 0 ? 0 : 1);
