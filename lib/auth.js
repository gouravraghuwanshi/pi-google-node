// OAuth 2.0 (PKCE + loopback redirect) for a Google "Desktop app" client.
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";

export const CONFIG_DIR = process.env.PI_GOOGLE_NODE_DIR || path.join(os.homedir(), ".config", "pi-google-node");
const CRED_FILE = path.join(CONFIG_DIR, "credentials.json");
const TOKEN_FILE = path.join(CONFIG_DIR, "tokens.json");
const AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

export const SCOPES = [
	"https://www.googleapis.com/auth/calendar",
	"https://www.googleapis.com/auth/gmail.modify",
	"https://www.googleapis.com/auth/gmail.send",
	"https://www.googleapis.com/auth/tasks",
	"https://www.googleapis.com/auth/drive.file",
	"https://www.googleapis.com/auth/drive.readonly",
	"https://www.googleapis.com/auth/contacts",
	"https://www.googleapis.com/auth/forms.body",
	"https://www.googleapis.com/auth/forms.responses.readonly",
	"https://www.googleapis.com/auth/documents",
	"https://www.googleapis.com/auth/spreadsheets.readonly",
];

function writePrivate(file, data) {
	mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
	writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
	chmodSync(file, 0o600);
}

// Accepts the JSON downloaded from Google Cloud Console ({installed:{...}} or {web:{...}}).
export function parseCredentials(text) {
	const j = JSON.parse(text);
	const c = j.installed || j.web || j;
	if (!c.client_id || !c.client_secret) throw new Error("credentials.json has no client_id/client_secret (create an OAuth client of type 'Desktop app')");
	return { client_id: c.client_id, client_secret: c.client_secret };
}

export function loadCredentials() {
	const file = process.env.GOOGLE_OAUTH_CREDENTIALS || CRED_FILE;
	if (!existsSync(file)) throw new Error(`No OAuth client found. Run login with the path to your credentials.json (expected at ${CRED_FILE}).`);
	return parseCredentials(readFileSync(file, "utf8"));
}

export function saveCredentials(srcPath) {
	const creds = parseCredentials(readFileSync(srcPath, "utf8"));
	writePrivate(CRED_FILE, { installed: creds });
	return creds;
}

export const loadTokens = () => (existsSync(TOKEN_FILE) ? JSON.parse(readFileSync(TOKEN_FILE, "utf8")) : null);

export function logout() {
	rmSync(TOKEN_FILE, { force: true });
}

async function tokenRequest(params) {
	const res = await fetch(TOKEN_URL, { method: "POST", body: new URLSearchParams(params) });
	const j = await res.json().catch(() => ({}));
	if (!res.ok) throw new Error(`Google token error: ${j.error || res.status} ${j.error_description || ""}`.trim());
	return j;
}

function storeToken(j, prev = {}) {
	const t = {
		access_token: j.access_token,
		refresh_token: j.refresh_token || prev.refresh_token,
		scope: j.scope || prev.scope,
		expiry: Date.now() + (j.expires_in || 3600) * 1000,
	};
	writePrivate(TOKEN_FILE, t);
	return t;
}

// Returns a valid access token, refreshing it when it is about to expire.
export async function accessToken() {
	const t = loadTokens();
	if (!t) throw new Error("Not logged in to Google. Run the `login` action first.");
	if (t.expiry - 60_000 > Date.now()) return t.access_token;
	if (!t.refresh_token) throw new Error("Google session expired. Run the `login` action again.");
	const c = loadCredentials();
	try {
		return storeToken(await tokenRequest({ ...c, grant_type: "refresh_token", refresh_token: t.refresh_token }), t).access_token;
	} catch (e) {
		throw new Error(`${e.message}. Run the \`login\` action again.`);
	}
}

// Best effort: Saturn/Termux first, then desktop openers. The URL is also returned to the caller.
function openBrowser(url) {
	for (const cmd of ["termux-open-url", "xdg-open", "open"]) {
		try {
			const p = spawn(cmd, [url], { stdio: "ignore", detached: true });
			p.on("error", () => {});
			p.unref();
			if (p.pid) return;
		} catch {}
	}
}

// Full login: loopback server on 127.0.0.1, user approves in a browser on the SAME device.
// shortcut: no paste-the-code fallback, so the browser must run on the same machine; add one if headless use is needed.
export async function login({ credentialsPath, onUrl = () => {}, signal, timeoutMs = 5 * 60_000 } = {}) {
	const c = credentialsPath ? saveCredentials(credentialsPath) : loadCredentials();
	const verifier = randomBytes(32).toString("base64url");
	const challenge = createHash("sha256").update(verifier).digest("base64url");
	const state = randomBytes(16).toString("hex");

	let server;
	try {
		const code = await new Promise((resolve, reject) => {
			server = createServer((req, res) => {
				const q = new URL(req.url, "http://127.0.0.1").searchParams;
				if (!q.get("code") && !q.get("error")) return res.writeHead(404).end();
				const ok = q.get("state") === state && q.get("code");
				res.writeHead(ok ? 200 : 400, { "content-type": "text/html; charset=utf-8" });
				res.end(ok ? "<h2>✓ Google connected. You can close this tab and go back.</h2>" : "<h2>Authorization failed.</h2>");
				if (ok) resolve(q.get("code"));
				else reject(new Error(`Authorization failed: ${q.get("error") || "state mismatch"}`));
			});
			server.on("error", reject);
			const timer = setTimeout(() => reject(new Error("Login timed out (no approval within 5 minutes)")), timeoutMs);
			timer.unref();
			signal?.addEventListener("abort", () => reject(new Error("Login cancelled")));
			server.listen(0, "127.0.0.1", () => {
				server.redirect = `http://127.0.0.1:${server.address().port}`;
				const url = `${AUTH_URL}?${new URLSearchParams({
					client_id: c.client_id,
					redirect_uri: server.redirect,
					response_type: "code",
					scope: SCOPES.join(" "),
					access_type: "offline",
					prompt: "consent",
					code_challenge: challenge,
					code_challenge_method: "S256",
					state,
				})}`;
				onUrl(url);
				openBrowser(url);
			});
		});
		const j = await tokenRequest({ ...c, grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: server.redirect });
		storeToken(j);
		return "✓ Logged in to Google.";
	} finally {
		server?.close();
	}
}

export function status() {
	let creds = "missing";
	try {
		creds = `ok (${loadCredentials().client_id.slice(0, 12)}…)`;
	} catch {}
	const t = loadTokens();
	return `OAuth client: ${creds}\nLogged in: ${t ? "yes" : "no"}${t?.refresh_token ? " (auto-refresh on)" : ""}\nConfig: ${CONFIG_DIR}`;
}
