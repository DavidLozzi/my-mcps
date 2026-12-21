import { JWT, OAuth2Client } from "google-auth-library";
import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export const SCOPE = "https://www.googleapis.com/auth/analytics.readonly";

/** Absolute path to the ga4 package root, used in the "run npm run auth" hint. */
export const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Credentials live alongside the server in `ga4/.credentials/`, kept out of git
 * by the repo's .gitignore. Set GA4_CONFIG_DIR to relocate them.
 */
export function configDir(): string {
  return process.env.GA4_CONFIG_DIR ?? join(PACKAGE_ROOT, ".credentials");
}

export function tokenPath(): string {
  return join(configDir(), "token.json");
}

export function credentialsPath(): string {
  return join(configDir(), "credentials.json");
}

export class NotAuthenticatedError extends Error {
  constructor(reason: string) {
    super(
      `${reason}\n\nTo authenticate, either:\n` +
        `  - drop a service-account key JSON into ${configDir()} (does not expire; see README), or\n` +
        `  - run: cd ${PACKAGE_ROOT} && npm run auth`,
    );
    this.name = "NotAuthenticatedError";
  }
}

export interface ClientCredentials {
  clientId: string;
  clientSecret: string;
}

/**
 * Locate the OAuth client JSON. Google Cloud Console downloads it as
 * `client_secret_<id>.apps.googleusercontent.com.json`, so accept that name as
 * well as the tidier `credentials.json` rather than making the rename a
 * prerequisite nobody remembers.
 */
async function findCredentialsFile(): Promise<string | undefined> {
  const preferred = credentialsPath();
  try {
    await readFile(preferred, "utf8");
    return preferred;
  } catch {
    /* Fall through to the downloaded-name scan. */
  }

  try {
    const entries = await readdir(configDir());
    const match = entries.find(
      (name) => name.startsWith("client_secret") && name.endsWith(".json"),
    );
    return match ? join(configDir(), match) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * OAuth client id/secret come from the environment, or from the JSON file
 * downloaded out of Google Cloud Console (which wraps them in an "installed"
 * or "web" envelope depending on the client type).
 */
export async function loadClientCredentials(): Promise<ClientCredentials> {
  const envId = process.env.GA4_CLIENT_ID;
  const envSecret = process.env.GA4_CLIENT_SECRET;
  if (envId && envSecret) {
    return { clientId: envId, clientSecret: envSecret };
  }

  const found = await findCredentialsFile();
  if (!found) {
    throw new NotAuthenticatedError(
      `No OAuth client credentials found in ${configDir()}. Set GA4_CLIENT_ID and ` +
        `GA4_CLIENT_SECRET, or download your Desktop app OAuth client JSON there ` +
        `(either named credentials.json, or left under its downloaded ` +
        `client_secret_*.json name).`,
    );
  }

  const parsed = JSON.parse(await readFile(found, "utf8")) as Record<string, any>;
  const envelope = parsed.installed ?? parsed.web ?? parsed;
  const clientId = envelope.client_id;
  const clientSecret = envelope.client_secret;

  if (!clientId || !clientSecret) {
    throw new NotAuthenticatedError(
      `${found} is missing client_id / client_secret. ` +
        `Re-download the OAuth client JSON from Google Cloud Console.`,
    );
  }

  return { clientId, clientSecret };
}

/** Mirrors google-auth-library's Credentials, which uses null rather than undefined. */
interface StoredToken {
  refresh_token?: string | null;
  access_token?: string | null;
  expiry_date?: number | null;
  scope?: string;
}

async function loadStoredToken(): Promise<StoredToken> {
  let raw: string;
  try {
    raw = await readFile(tokenPath(), "utf8");
  } catch {
    throw new NotAuthenticatedError(`No cached token at ${tokenPath()}.`);
  }

  const token = JSON.parse(raw) as StoredToken;
  if (!token.refresh_token) {
    throw new NotAuthenticatedError(
      `Cached token at ${tokenPath()} has no refresh_token.`,
    );
  }
  return token;
}

export async function saveToken(token: StoredToken): Promise<void> {
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  // Mode 0600 — this file grants access to the account's Google Analytics data.
  await writeFile(tokenPath(), JSON.stringify(token, null, 2), { mode: 0o600 });
}

export function createOAuthClient(
  credentials: ClientCredentials,
  redirectUri?: string,
): OAuth2Client {
  return new OAuth2Client({
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
    redirectUri,
  });
}

// ---------------------------------------------------------------------------
// Service account. Preferred when present: its key never expires, whereas a
// refresh token issued to an OAuth app still in "Testing" dies after 7 days.
// ---------------------------------------------------------------------------

export interface ServiceAccountKey {
  client_email: string;
  private_key: string;
}

export function serviceAccountPath(): string {
  return join(configDir(), "service-account.json");
}

async function readServiceAccountKey(path: string): Promise<ServiceAccountKey | undefined> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    if (
      parsed.type === "service_account" &&
      typeof parsed.client_email === "string" &&
      typeof parsed.private_key === "string"
    ) {
      return { client_email: parsed.client_email, private_key: parsed.private_key };
    }
  } catch {
    /* Missing or not JSON: not a key. */
  }
  return undefined;
}

/**
 * Locate a service-account key: GA4_SERVICE_ACCOUNT_KEY wins outright; then
 * service-account.json, or any JSON in the config dir that is a key (Cloud
 * Console downloads it as <project>-<hash>.json, and renaming a file from a
 * phone is a chore); then GOOGLE_APPLICATION_CREDENTIALS, which may point at an
 * unrelated key and so only counts when nothing local exists.
 */
export async function findServiceAccountKey(): Promise<{ path: string; key: ServiceAccountKey } | undefined> {
  const explicit = process.env.GA4_SERVICE_ACCOUNT_KEY;
  if (explicit) {
    const key = await readServiceAccountKey(explicit);
    if (!key) {
      throw new NotAuthenticatedError(
        `GA4_SERVICE_ACCOUNT_KEY points at ${explicit}, which is not a readable service-account key JSON.`,
      );
    }
    return { path: explicit, key };
  }

  const candidates = [serviceAccountPath()];
  try {
    const entries = (await readdir(configDir())).filter(
      (name) => name.endsWith(".json") && name !== "token.json" && name !== "service-account.json",
    );
    candidates.push(...entries.sort().map((name) => join(configDir(), name)));
  } catch {
    /* No config dir yet. */
  }
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS) {
    candidates.push(process.env.GOOGLE_APPLICATION_CREDENTIALS);
  }

  for (const path of candidates) {
    const key = await readServiceAccountKey(path);
    if (key) return { path, key };
  }
  return undefined;
}

let cachedServiceAccount: { client: JWT; email: string } | null | undefined;

async function getServiceAccountClient(): Promise<{ client: JWT; email: string } | null> {
  if (cachedServiceAccount !== undefined) return cachedServiceAccount;
  const found = await findServiceAccountKey();
  cachedServiceAccount = found
    ? {
        client: new JWT({ email: found.key.client_email, key: found.key.private_key, scopes: [SCOPE] }),
        email: found.key.client_email,
      }
    : null;
  return cachedServiceAccount;
}

/** The service account in use, if any — for error messages about granting access. */
export async function serviceAccountEmail(): Promise<string | undefined> {
  try {
    return (await getServiceAccountClient())?.email;
  } catch {
    return undefined;
  }
}

let cachedClient: OAuth2Client | undefined;

/**
 * The authenticated client used by the server. Never runs an interactive flow:
 * a stdio server has no TTY and the host would time out waiting on a browser.
 * Consent happens once, out of band, via `npm run auth`.
 */
export async function getAuthenticatedClient(): Promise<OAuth2Client> {
  if (cachedClient) return cachedClient;

  const credentials = await loadClientCredentials();
  const stored = await loadStoredToken();
  const client = createOAuthClient(credentials);

  client.setCredentials(stored);

  // Google rotates refresh tokens occasionally; persist whatever comes back so
  // the cached copy does not silently go stale.
  client.on("tokens", (tokens) => {
    void saveToken({
      ...stored,
      ...tokens,
      refresh_token: tokens.refresh_token ?? stored.refresh_token,
    });
  });

  cachedClient = client;
  return client;
}

export async function getAccessToken(): Promise<string> {
  // Escape hatch for supplying a token minted elsewhere (gcloud, CI, a stub
  // API during testing). Bypasses the cached-token flow entirely.
  const preset = process.env.GA4_ACCESS_TOKEN;
  if (preset) return preset;

  const serviceAccount = await getServiceAccountClient();
  if (serviceAccount) {
    try {
      const { token } = await serviceAccount.client.getAccessToken();
      if (!token) throw new Error("empty access token");
      return token;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new NotAuthenticatedError(
        `Could not mint an access token from the service account ${serviceAccount.email} (${detail}). ` +
          `The key may have been deleted or disabled in Cloud Console; download a new one.`,
      );
    }
  }

  const client = await getAuthenticatedClient();
  try {
    const { token } = await client.getAccessToken();
    if (!token) throw new Error("empty access token");
    return token;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new NotAuthenticatedError(
      `Could not refresh the access token (${detail}). The refresh token may have been revoked.`,
    );
  }
}
