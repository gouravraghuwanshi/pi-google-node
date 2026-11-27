// Google API tools over plain fetch (no googleapis dependency, so it runs anywhere Node runs, incl. Android).
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { accessToken } from "./auth.js";

const CAL = "https://www.googleapis.com/calendar/v3";
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const TASKS = "https://tasks.googleapis.com/tasks/v1";
const DRIVE = "https://www.googleapis.com/drive/v3";
const PEOPLE = "https://people.googleapis.com/v1";
const FORMS = "https://forms.googleapis.com/v1/forms";
const DOCS = "https://docs.googleapis.com/v1/documents";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";

// One HTTP call to a Google API. `body` objects are sent as JSON, Buffers as-is.
export async function api(method, url, { query, body, headers = {}, raw = false } = {}) {
	const u = new URL(url);
	for (const [k, v] of Object.entries(query || {})) {
		if (v === undefined || v === null || v === "") continue;
		for (const x of [].concat(v)) u.searchParams.append(k, String(x));
	}
	const isJson = body !== undefined && !Buffer.isBuffer(body);
	const res = await fetch(u, {
		method,
		headers: { authorization: `Bearer ${await accessToken()}`, ...(isJson ? { "content-type": "application/json" } : {}), ...headers },
		body: isJson ? JSON.stringify(body) : body,
	});
	if (!res.ok) {
		const text = await res.text();
		let msg = text;
		try {
			msg = JSON.parse(text).error?.message || text;
		} catch {}
		throw new Error(`Google API ${res.status}: ${msg}`);
	}
	if (raw) return Buffer.from(await res.arrayBuffer());
	return res.status === 204 ? null : res.json().catch(() => null);
}

// ---------- helpers ----------
const csv = (s) => (s ? String(s).split(",").map((x) => x.trim()).filter(Boolean) : []);
const qstr = (s) => String(s).replace(/\\/g, "\\\\").replace(/'/g, "\\'"); // Drive query string literal
const noCrlf = (s) => String(s ?? "").replace(/[\r\n]+/g, " "); // block header injection
const trunc = (s, n) => (s && s.length > n ? `${s.slice(0, n)}…` : s || "");
const when = (dt) => dt?.dateTime || dt?.date || "";
const header = (headers, name) => headers?.find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || "";

function todayRange(min, max) {
	const start = new Date();
	start.setHours(0, 0, 0, 0);
	return {
		timeMin: min || start.toISOString(),
		timeMax: max || new Date(start.getTime() + 86_400_000).toISOString(),
	};
}

function fmtEvents(items) {
	if (!items?.length) return "No events found.";
	return items
		.map((e, i) => {
			let s = `${i + 1}. ${e.summary || "(no title)"}\n   ${when(e.start)} → ${when(e.end)}\n   ID: ${e.id}`;
			if (e.location) s += `\n   📍 ${e.location}`;
			if (e.hangoutLink) s += `\n   🎥 ${e.hangoutLink}`;
			if (e.description) s += `\n   📝 ${trunc(e.description, 200)}`;
			return s;
		})
		.join("\n");
}

export function encodeSubject(s) {
	s = noCrlf(s);
	return /^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`;
}

// RFC 2822 message; returned base64url-encoded for Gmail's `raw` field.
export function buildMime({ to, subject, body = "", attachments = [], extraHeaders = "" }) {
	let head = `To: ${noCrlf(to)}\r\nSubject: ${encodeSubject(subject)}\r\n${extraHeaders}MIME-Version: 1.0\r\n`;
	let msg;
	if (!attachments.length) {
		msg = `${head}Content-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(body).toString("base64")}`;
	} else {
		const b = `pi-google-${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
		msg = `${head}Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n`;
		msg += `--${b}\r\nContent-Type: text/plain; charset="UTF-8"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(body).toString("base64")}\r\n`;
		for (const a of attachments) {
			const name = noCrlf(a.filename).replace(/"/g, "'");
			msg += `--${b}\r\nContent-Type: ${a.mimeType || "application/octet-stream"}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename="${name}"\r\n\r\n`;
			msg += `${a.data.toString("base64").replace(/.{76}/g, "$&\r\n")}\r\n`;
		}
		msg += `--${b}--\r\n`;
	}
	return Buffer.from(msg).toString("base64url");
}

const MIME = { pdf: "application/pdf", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", txt: "text/plain", md: "text/markdown", csv: "text/csv", html: "text/html", json: "application/json", zip: "application/zip", doc: "application/msword", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation", mp3: "audio/mpeg", mp4: "video/mp4", m4a: "audio/mp4" };
const mimeOf = (file) => MIME[path.extname(file).slice(1).toLowerCase()] || "application/octet-stream";
const localPath = (p) => String(p).replace(/^@/, "");

async function loadAttachments(list = []) {
	const out = [];
	for (const a of list) {
		if (a.localPath) {
			const p = localPath(a.localPath);
			out.push({ filename: path.basename(p), mimeType: mimeOf(p), data: readFileSync(p) });
		} else if (a.driveFileId) {
			const meta = await api("GET", `${DRIVE}/files/${encodeURIComponent(a.driveFileId)}`, { query: { fields: "name,mimeType" } });
			const data = await api("GET", `${DRIVE}/files/${encodeURIComponent(a.driveFileId)}`, { query: { alt: "media" }, raw: true });
			out.push({ filename: meta.name, mimeType: meta.mimeType, data });
		}
	}
	return out;
}

// Prefer text/plain; fall back to HTML stripped to text.
export function extractBody(part, depth = 0) {
	if (!part || depth > 8) return "";
	const data = part.body?.data && Buffer.from(part.body.data, "base64url").toString("utf8");
	if (part.mimeType === "text/plain" && data) return data;
	if (part.mimeType === "text/html" && data) return htmlToText(data);
	let html = "";
	for (const p of part.parts || []) {
		if (p.mimeType === "text/html") html ||= extractBody(p, depth + 1);
		else {
			const b = extractBody(p, depth + 1);
			if (b) return b;
		}
	}
	return html;
}

export const htmlToText = (h) =>
	h
		.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\n\s*\n\s*\n+/g, "\n\n")
		.trim();

async function listMessages(query, maxResults, pageToken, labelIds) {
	const r = await api("GET", `${GMAIL}/messages`, { query: { q: query, maxResults: Math.min(maxResults || 20, 100), pageToken, labelIds } });
	const msgs = await Promise.all(
		(r.messages || []).map((m) =>
			api("GET", `${GMAIL}/messages/${m.id}`, { query: { format: "metadata", metadataHeaders: ["Subject", "From", "Date"] } }).catch(() => null),
		),
	);
	const lines = msgs.filter(Boolean).map((m, i) => {
		const h = m.payload?.headers;
		const unread = m.labelIds?.includes("UNREAD") ? "🔵 " : "";
		return `${i + 1}. ${unread}${header(h, "Subject") || "(no subject)"}\n   From: ${header(h, "From")}\n   Date: ${header(h, "Date")}\n   id: ${m.id}  thread_id: ${m.threadId}\n   ${trunc(m.snippet, 160)}`;
	});
	let out = lines.length ? lines.join("\n") : "No emails found.";
	if (r.nextPageToken) out += `\n\nMore results: pageToken=${r.nextPageToken}`;
	return out;
}

export function replySubject(s) {
	s = (s || "").trim();
	return !s || /^re\s?:/i.test(s) ? s : `Re: ${s}`;
}

export function referencesChain(existing, id) {
	if (!id) return existing || "";
	if (!existing) return id;
	return existing.includes(id) ? existing : `${existing} ${id}`;
}

export function docText(content = []) {
	let out = "";
	for (const el of content) {
		if (el.paragraph) for (const pe of el.paragraph.elements || []) out += pe.textRun?.content || "";
		else if (el.table)
			for (const row of el.table.tableRows || []) out += `${(row.tableCells || []).map((c) => docText(c.content).trim()).join(" | ")}\n`;
	}
	return out;
}

const fmtFiles = (files) =>
	files?.length
		? files.map((f, i) => `${i + 1}. ${f.mimeType === "application/vnd.google-apps.folder" ? "📁" : "📄"} ${f.name}\n   ID: ${f.id}  ${f.mimeType}${f.size ? `  ${f.size} B` : ""}  modified ${f.modifiedTime || ""}${f.webViewLink ? `\n   ${f.webViewLink}` : ""}`).join("\n")
		: "No files found.";

const fmtPerson = (p, i) => {
	let s = `${i + 1}. 👤 ${p.names?.[0]?.displayName || "(no name)"}`;
	for (const e of p.emailAddresses || []) s += `\n   📧 ${e.value}`;
	for (const ph of p.phoneNumbers || []) s += `\n   📞 ${ph.value}${ph.type ? ` (${ph.type})` : ""}`;
	return `${s}\n   🔖 ${p.resourceName}`;
};

const FILE_FIELDS = "id,name,mimeType,size,modifiedTime,webViewLink";
let peopleWarm = false;

// ---------- tool table: name -> { d: description, p: {param: "type!? description"}, run } ----------
// "!" after the type marks a required parameter.
export const TOOLS = {
	// Calendar
	"list-events": {
		d: "List calendar events in a range (default: today)",
		p: { timeMin: "string ISO 8601 start", timeMax: "string ISO 8601 end", calendarId: "string default primary", maxResults: "number default 50" },
		run: async (a) => {
			const r = await api("GET", `${CAL}/calendars/${encodeURIComponent(a.calendarId || "primary")}/events`, {
				query: { ...todayRange(a.timeMin, a.timeMax), maxResults: a.maxResults || 50, singleEvents: true, orderBy: "startTime" },
			});
			return fmtEvents(r.items);
		},
	},
	"create-event": {
		d: "Create a calendar event (optional attendees, Google Meet). Use a date YYYY-MM-DD for all-day events",
		p: { summary: "string! title", startTime: "string! ISO 8601 or YYYY-MM-DD", endTime: "string! ISO 8601 or YYYY-MM-DD", description: "string", location: "string", attendees: "string comma-separated emails", withMeet: "boolean add Meet link", timeZone: "string IANA zone, e.g. Asia/Kolkata", calendarId: "string default primary" },
		run: async (a) => {
			const t = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(v) ? { date: v } : { dateTime: v, timeZone: a.timeZone });
			const ev = { summary: a.summary, description: a.description, location: a.location, start: t(a.startTime), end: t(a.endTime) };
			const att = csv(a.attendees);
			if (att.length) ev.attendees = att.map((email) => ({ email }));
			if (a.withMeet) ev.conferenceData = { createRequest: { requestId: `pi-${Date.now()}`, conferenceSolutionKey: { type: "hangoutsMeet" } } };
			const e = await api("POST", `${CAL}/calendars/${encodeURIComponent(a.calendarId || "primary")}/events`, {
				query: { conferenceDataVersion: a.withMeet ? 1 : undefined, sendUpdates: att.length ? "all" : undefined },
				body: ev,
			});
			return `✅ Event created: ${e.summary}\n   ${when(e.start)} → ${when(e.end)}\n   ID: ${e.id}\n   Link: ${e.htmlLink}${e.hangoutLink ? `\n   Meet: ${e.hangoutLink}` : ""}`;
		},
	},
	"update-event": {
		d: "Update fields of an existing event (only the given fields change)",
		p: { eventId: "string!", summary: "string", startTime: "string ISO 8601", endTime: "string ISO 8601", description: "string", location: "string", calendarId: "string default primary" },
		run: async (a) => {
			const patch = {};
			for (const k of ["summary", "description", "location"]) if (a[k] !== undefined) patch[k] = a[k];
			if (a.startTime) patch.start = { dateTime: a.startTime };
			if (a.endTime) patch.end = { dateTime: a.endTime };
			const e = await api("PATCH", `${CAL}/calendars/${encodeURIComponent(a.calendarId || "primary")}/events/${encodeURIComponent(a.eventId)}`, { body: patch });
			return `✅ Event updated: ${e.summary}\n   ${when(e.start)} → ${when(e.end)}\n   Link: ${e.htmlLink}`;
		},
	},
	"delete-event": {
		d: "Delete a calendar event",
		p: { eventId: "string!", calendarId: "string default primary" },
		run: async (a) => {
			await api("DELETE", `${CAL}/calendars/${encodeURIComponent(a.calendarId || "primary")}/events/${encodeURIComponent(a.eventId)}`);
			return `✅ Event deleted (ID: ${a.eventId})`;
		},
	},
	"search-events": {
		d: "Search events on the primary calendar by text",
		p: { query: "string!", timeMin: "string ISO 8601 (optional)", maxResults: "number default 50" },
		run: async (a) => {
			const r = await api("GET", `${CAL}/calendars/primary/events`, { query: { q: a.query, timeMin: a.timeMin, maxResults: a.maxResults || 50, singleEvents: true, orderBy: "startTime" } });
			return fmtEvents(r.items);
		},
	},
	"list-calendars": {
		d: "List all calendars",
		p: {},
		run: async () => {
			const r = await api("GET", `${CAL}/users/me/calendarList`);
			return (r.items || []).map((c) => `📅 ${c.summary}${c.primary ? " (primary)" : ""}\n   ID: ${c.id}  access: ${c.accessRole}`).join("\n") || "No calendars.";
		},
	},
	"get-freebusy": {
		d: "Busy slots across calendars (default: today, primary)",
		p: { timeMin: "string ISO 8601", timeMax: "string ISO 8601", calendarIds: "string comma-separated, default primary" },
		run: async (a) => {
			const ids = csv(a.calendarIds);
			const r = await api("POST", `${CAL}/freeBusy`, { body: { ...todayRange(a.timeMin, a.timeMax), items: (ids.length ? ids : ["primary"]).map((id) => ({ id })) } });
			return Object.entries(r.calendars || {})
				.map(([id, c]) => `📅 ${id}\n${c.errors ? `   error: ${c.errors.map((e) => e.reason).join(", ")}` : c.busy.length ? c.busy.map((b) => `   busy ${b.start} → ${b.end}`).join("\n") : "   free the whole range"}`)
				.join("\n");
		},
	},

	// Gmail
	"list-inbox": {
		d: "List recent inbox emails",
		p: { maxResults: "number default 20", query: "string Gmail filter", pageToken: "string next page" },
		run: (a) => listMessages(a.query, a.maxResults, a.pageToken, ["INBOX"]),
	},
	"search-emails": {
		d: "Search the whole mailbox with Gmail syntax (e.g. 'from:x is:unread', 'in:sent after:2026/08/01')",
		p: { query: "string!", maxResults: "number default 20", pageToken: "string" },
		run: (a) => listMessages(a.query, a.maxResults, a.pageToken),
	},
	"get-email": {
		d: "Read a full email by message id",
		p: { id: "string!" },
		run: async (a) => {
			const m = await api("GET", `${GMAIL}/messages/${encodeURIComponent(a.id)}`, { query: { format: "full" } });
			const h = m.payload?.headers;
			const atts = [];
			const walk = (p) => (p.filename && atts.push(p.filename), (p.parts || []).forEach(walk));
			walk(m.payload || {});
			return `Subject: ${header(h, "Subject")}\nFrom: ${header(h, "From")}\nTo: ${header(h, "To")}\nDate: ${header(h, "Date")}\nthread_id: ${m.threadId}${atts.length ? `\nAttachments: ${atts.join(", ")}` : ""}\n\n${trunc(extractBody(m.payload) || m.snippet, 20000)}`;
		},
	},
	"send-email": {
		d: "Send an email, optionally with attachments [{localPath}|{driveFileId}]",
		p: { to: "string! recipient(s), comma-separated", subject: "string!", body: "string!", cc: "string", attachments: "array of {localPath} or {driveFileId}" },
		run: async (a) => {
			const extra = a.cc ? `Cc: ${noCrlf(a.cc)}\r\n` : "";
			const raw = buildMime({ to: a.to, subject: a.subject, body: a.body, attachments: await loadAttachments(a.attachments), extraHeaders: extra });
			const r = await api("POST", `${GMAIL}/messages/send`, { body: { raw } });
			return `✅ Email sent to ${a.to} (id: ${r.id})`;
		},
	},
	"reply-to-email": {
		d: "Reply in-thread. Recipient and subject come from the thread; usually pass only threadId and body",
		p: { threadId: "string! thread_id", body: "string!", to: "string override recipient", attachments: "array of {localPath} or {driveFileId}" },
		run: async (a) => {
			const t = await api("GET", `${GMAIL}/threads/${encodeURIComponent(a.threadId)}`, {
				query: { format: "metadata", metadataHeaders: ["Message-ID", "References", "Subject", "From", "Reply-To"] },
			});
			const last = t.messages?.at(-1);
			if (!last) throw new Error(`thread ${a.threadId} has no messages`);
			const h = last.payload?.headers;
			const msgId = header(h, "Message-ID");
			const to = a.to || header(h, "Reply-To") || header(h, "From");
			const subject = replySubject(header(h, "Subject")) || a.subject || "Re:";
			let extra = msgId ? `In-Reply-To: ${noCrlf(msgId)}\r\n` : "";
			const refs = referencesChain(header(h, "References"), msgId);
			if (refs) extra += `References: ${noCrlf(refs)}\r\n`;
			const raw = buildMime({ to, subject, body: a.body, attachments: await loadAttachments(a.attachments), extraHeaders: extra });
			const r = await api("POST", `${GMAIL}/messages/send`, { body: { raw, threadId: a.threadId } });
			return `✅ Reply sent to ${to}\n   Subject: ${subject}\n   threaded: ${r.threadId === a.threadId}`;
		},
	},

	// Tasks
	"list-tasklists": {
		d: "List task lists",
		p: {},
		run: async () => (await api("GET", `${TASKS}/users/@me/lists`)).items?.map((l) => `📋 ${l.title}\n   ID: ${l.id}`).join("\n") || "No task lists.",
	},
	"list-tasks": {
		d: "List tasks",
		p: { taskListId: "string default @default", status: "string pending | completed | '' (all)", maxResults: "number default 50" },
		run: async (a) => {
			const r = await api("GET", `${TASKS}/lists/${encodeURIComponent(a.taskListId || "@default")}/tasks`, {
				query: { maxResults: a.maxResults || 50, showCompleted: a.status !== "pending", showHidden: a.status !== "pending" },
			});
			const items = (r.items || []).filter((t) => !a.status || t.status === (a.status === "pending" ? "needsAction" : "completed"));
			if (!items.length) return "No tasks found.";
			return items.map((t, i) => `${i + 1}. ${t.status === "completed" ? "✅" : "⬜"} ${t.title} (ID: ${t.id})${t.due ? ` (due: ${t.due.slice(0, 10)})` : ""}${t.notes ? `\n   📝 ${trunc(t.notes, 80)}` : ""}`).join("\n");
		},
	},
	"create-task": {
		d: "Create a task",
		p: { title: "string!", notes: "string", dueDate: "string YYYY-MM-DD", taskListId: "string default @default" },
		run: async (a) => {
			if (a.dueDate && !/^\d{4}-\d{2}-\d{2}/.test(a.dueDate)) throw new Error(`invalid dueDate ${a.dueDate}: expected YYYY-MM-DD`);
			const due = a.dueDate ? `${a.dueDate.slice(0, 10)}T00:00:00.000Z` : undefined;
			const t = await api("POST", `${TASKS}/lists/${encodeURIComponent(a.taskListId || "@default")}/tasks`, { body: { title: a.title, notes: a.notes, due } });
			return `✅ Task created: ${t.title}${t.due ? ` (due ${t.due.slice(0, 10)})` : ""}\n   ID: ${t.id}`;
		},
	},
	"complete-task": {
		d: "Mark a task completed",
		p: { taskId: "string!", taskListId: "string default @default" },
		run: async (a) => {
			const t = await api("PATCH", `${TASKS}/lists/${encodeURIComponent(a.taskListId || "@default")}/tasks/${encodeURIComponent(a.taskId)}`, { body: { status: "completed" } });
			return `✅ Task completed: ${t.title}`;
		},
	},
	"delete-task": {
		d: "Delete a task",
		p: { taskId: "string!", taskListId: "string default @default" },
		run: async (a) => {
			await api("DELETE", `${TASKS}/lists/${encodeURIComponent(a.taskListId || "@default")}/tasks/${encodeURIComponent(a.taskId)}`);
			return `✅ Task deleted (ID: ${a.taskId})`;
		},
	},

	// Drive
	"list-files": {
		d: "List files in Drive root or a folder",
		p: { folderId: "string default root", query: "string name contains", limit: "number default 50, max 100" },
		run: async (a) => {
			let q = `trashed=false and '${qstr(a.folderId || "root")}' in parents`;
			if (a.query) q += ` and name contains '${qstr(a.query)}'`;
			const r = await api("GET", `${DRIVE}/files`, { query: { q, pageSize: Math.min(a.limit || 50, 100), orderBy: "modifiedTime desc", fields: `files(${FILE_FIELDS})` } });
			return fmtFiles(r.files);
		},
	},
	"search-drive": {
		d: "Search Drive by file name or content",
		p: { query: "string!", limit: "number default 50, max 100" },
		run: async (a) => {
			const q = `trashed=false and (name contains '${qstr(a.query)}' or fullText contains '${qstr(a.query)}')`;
			const r = await api("GET", `${DRIVE}/files`, { query: { q, pageSize: Math.min(a.limit || 50, 100), fields: `files(${FILE_FIELDS})` } });
			return fmtFiles(r.files);
		},
	},
	"upload-file": {
		d: "Upload a local file to Drive",
		p: { localPath: "string!", parentFolderId: "string default root", name: "string override file name" },
		run: async (a) => {
			const p = localPath(a.localPath);
			const meta = { name: a.name || path.basename(p), ...(a.parentFolderId ? { parents: [a.parentFolderId] } : {}) };
			const b = `pi${Date.now().toString(36)}`;
			const body = Buffer.concat([
				Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${b}\r\nContent-Type: ${mimeOf(p)}\r\n\r\n`),
				readFileSync(p),
				Buffer.from(`\r\n--${b}--`),
			]);
			const f = await api("POST", "https://www.googleapis.com/upload/drive/v3/files", { query: { uploadType: "multipart", fields: FILE_FIELDS }, headers: { "content-type": `multipart/related; boundary=${b}` }, body });
			return `✅ Uploaded: ${f.name}\n   ID: ${f.id}\n   ${f.webViewLink || ""}`;
		},
	},
	"download-file": {
		d: "Download a Drive file to local disk. Google Docs/Sheets/Slides are exported (PDF/XLSX/PPTX)",
		p: { fileId: "string!", destDir: "string default current dir" },
		run: async (a, ctx) => {
			const id = encodeURIComponent(a.fileId);
			const meta = await api("GET", `${DRIVE}/files/${id}`, { query: { fields: "name,mimeType" } });
			const exp = { document: ["application/pdf", ".pdf"], spreadsheet: [MIME.xlsx, ".xlsx"], presentation: [MIME.pptx, ".pptx"], drawing: ["image/png", ".png"] }[meta.mimeType.replace("application/vnd.google-apps.", "")];
			const data = exp
				? await api("GET", `${DRIVE}/files/${id}/export`, { query: { mimeType: exp[0] }, raw: true })
				: await api("GET", `${DRIVE}/files/${id}`, { query: { alt: "media" }, raw: true });
			const dir = path.resolve(ctx?.cwd || process.cwd(), localPath(a.destDir || "."));
			mkdirSync(dir, { recursive: true });
			const file = path.join(dir, path.basename(meta.name.replace(/[\\/]/g, "_")) + (exp && !meta.name.endsWith(exp[1]) ? exp[1] : ""));
			writeFileSync(file, data);
			return `✅ Downloaded ${data.length} bytes to ${file}`;
		},
	},
	"create-folder": {
		d: "Create a Drive folder",
		p: { name: "string!", parentFolderId: "string default root" },
		run: async (a) => {
			const f = await api("POST", `${DRIVE}/files`, { query: { fields: FILE_FIELDS }, body: { name: a.name, mimeType: "application/vnd.google-apps.folder", ...(a.parentFolderId ? { parents: [a.parentFolderId] } : {}) } });
			return `✅ Folder created: ${f.name}\n   ID: ${f.id}\n   ${f.webViewLink || ""}`;
		},
	},
	"delete-file": {
		d: "Move a Drive file to trash (only files created by this app, due to drive.file scope)",
		p: { fileId: "string!" },
		run: async (a) => {
			await api("PATCH", `${DRIVE}/files/${encodeURIComponent(a.fileId)}`, { body: { trashed: true } });
			return `✅ Moved to trash (ID: ${a.fileId})`;
		},
	},

	// Contacts
	"search-contacts": {
		d: "Search contacts by name, email or phone",
		p: { query: "string!", limit: "number default 10, max 30" },
		run: async (a) => {
			const readMask = "names,emailAddresses,phoneNumbers";
			// People API needs one empty "warmup" search per session before results are fresh.
			if (!peopleWarm) await api("GET", `${PEOPLE}/people:searchContacts`, { query: { query: "", readMask } }).catch(() => {}), (peopleWarm = true);
			const r = await api("GET", `${PEOPLE}/people:searchContacts`, { query: { query: a.query, pageSize: Math.min(a.limit || 10, 30), readMask } });
			return (r.results || []).map((x, i) => fmtPerson(x.person, i)).join("\n") || "No contacts found.";
		},
	},
	"get-contact": {
		d: "Get a contact's details",
		p: { resourceName: "string! e.g. people/c123" },
		run: async (a) => {
			const p = await api("GET", `${PEOPLE}/${a.resourceName}`, { query: { personFields: "names,emailAddresses,phoneNumbers,addresses,organizations,birthdays,biographies" } });
			let s = fmtPerson(p, 0).replace(/^1\. /, "");
			for (const ad of p.addresses || []) s += `\n   🏠 ${ad.formattedValue}`;
			for (const o of p.organizations || []) s += `\n   🏢 ${[o.title, o.name].filter(Boolean).join(", ")}`;
			for (const b of p.birthdays || []) if (b.date) s += `\n   🎂 ${[b.date.year, b.date.month, b.date.day].filter(Boolean).join("-")}`;
			for (const b of p.biographies || []) s += `\n   📝 ${b.value}`;
			return s;
		},
	},
	"create-contact": {
		d: "Create a contact",
		p: { name: "string!", email: "string", phone: "string" },
		run: async (a) => {
			const body = { names: [{ unstructuredName: a.name }] };
			if (a.email) body.emailAddresses = [{ value: a.email }];
			if (a.phone) body.phoneNumbers = [{ value: a.phone }];
			const p = await api("POST", `${PEOPLE}/people:createContact`, { body });
			return `✅ Contact created\n${fmtPerson(p, 0)}`;
		},
	},

	// Forms
	"create-form": {
		d: "Create an empty Google Form (then add sections/questions)",
		p: { title: "string!", description: "string" },
		run: async (a) => {
			let f = await api("POST", FORMS, { body: { info: { title: a.title } } });
			if (a.description)
				f = (await api("POST", `${FORMS}/${f.formId}:batchUpdate`, { body: { includeFormInResponse: true, requests: [{ updateFormInfo: { info: { description: a.description }, updateMask: "description" } }] } })).form || f;
			return `✅ Form created: ${f.info?.title}\n   ID: ${f.formId}\n   🔗 ${f.responderUri}`;
		},
	},
	"add-form-section": {
		d: "Add a section header (title + description) to a form",
		p: { formId: "string!", title: "string!", description: "string" },
		run: (a) => addFormItem(a.formId, { title: a.title, description: a.description, textItem: {} }),
	},
	"add-form-question": {
		d: "Add a question. Without options it's free text; with options it's a choice question",
		p: { formId: "string!", title: "string!", description: "string", paragraph: "boolean long text answer", required: "boolean", options: "string comma-separated choices", choiceType: "string RADIO | CHECKBOX | DROP_DOWN" },
		run: (a) => {
			const opts = csv(a.options);
			const question = { required: !!a.required, ...(opts.length ? { choiceQuestion: { type: a.choiceType || "RADIO", options: opts.map((value) => ({ value })) } } : { textQuestion: { paragraph: !!a.paragraph } }) };
			return addFormItem(a.formId, { title: a.title, description: a.description, questionItem: { question } });
		},
	},
	"get-form": {
		d: "Show a form's structure and responder link",
		p: { formId: "string!" },
		run: async (a) => fmtForm(await api("GET", `${FORMS}/${encodeURIComponent(a.formId)}`)),
	},
	"list-responses": {
		d: "List responses submitted to a form, with answers",
		p: { formId: "string!", limit: "number default 100" },
		run: async (a) => {
			const id = encodeURIComponent(a.formId);
			const [form, r] = await Promise.all([api("GET", `${FORMS}/${id}`), api("GET", `${FORMS}/${id}/responses`, { query: { pageSize: Math.min(a.limit || 100, 5000) } })]);
			const titles = Object.fromEntries((form.items || []).filter((i) => i.questionItem).map((i) => [i.questionItem.question.questionId, i.title]));
			const list = r.responses || [];
			if (!list.length) return "No responses yet.";
			return list
				.map((x, i) => `${i + 1}. ${x.respondentEmail || "anonymous"} at ${x.lastSubmittedTime}\n${Object.entries(x.answers || {}).map(([q, ans]) => `   ${titles[q] || q}: ${(ans.textAnswers?.answers || []).map((t) => t.value).join(", ")}`).join("\n")}`)
				.join("\n");
		},
	},

	// Docs
	"get-doc": {
		d: "Read a Google Doc as plain text",
		p: { docId: "string!" },
		run: async (a) => {
			const d = await api("GET", `${DOCS}/${encodeURIComponent(a.docId)}`);
			return `📄 ${d.title}\n\n${trunc(docText(d.body?.content).trimEnd(), 50000)}`;
		},
	},
	"create-doc": {
		d: "Create an empty Google Doc",
		p: { title: "string!" },
		run: async (a) => {
			const d = await api("POST", DOCS, { body: { title: a.title } });
			return `✅ Doc created: ${d.title}\n   ID: ${d.documentId}\n   https://docs.google.com/document/d/${d.documentId}/edit`;
		},
	},
	"append-to-doc": {
		d: "Append text at the end of a Google Doc",
		p: { docId: "string!", text: "string!" },
		run: async (a) => {
			await api("POST", `${DOCS}/${encodeURIComponent(a.docId)}:batchUpdate`, { body: { requests: [{ insertText: { endOfSegmentLocation: {}, text: a.text } }] } });
			return `✅ Appended ${a.text.length} chars`;
		},
	},

	// Sheets (read-only)
	"list-sheets": {
		d: "List tab names of a spreadsheet",
		p: { spreadsheetId: "string!" },
		run: async (a) => {
			const s = await api("GET", `${SHEETS}/${encodeURIComponent(a.spreadsheetId)}`, { query: { fields: "properties.title,sheets.properties.title" } });
			return `📊 ${s.properties?.title}\n${(s.sheets || []).map((x, i) => `${i + 1}. ${x.properties.title}`).join("\n")}`;
		},
	},
	"read-sheet": {
		d: "Read cell values from a range",
		p: { spreadsheetId: "string!", range: "string A1 notation, e.g. 'Sheet1'!A1:C10 (default A1:Z100 of first tab)" },
		run: async (a) => {
			const r = await api("GET", `${SHEETS}/${encodeURIComponent(a.spreadsheetId)}/values/${encodeURIComponent(a.range || "A1:Z100")}`);
			return r.values?.length ? r.values.map((row) => row.join(" | ")).join("\n") : "No values in range.";
		},
	},
};

async function addFormItem(formId, item) {
	const id = encodeURIComponent(formId);
	const current = await api("GET", `${FORMS}/${id}`);
	const r = await api("POST", `${FORMS}/${id}:batchUpdate`, { body: { includeFormInResponse: true, requests: [{ createItem: { item, location: { index: (current.items || []).length } } }] } });
	return `✅ Added "${item.title}"\n${fmtForm(r.form || current)}`;
}

function fmtForm(f) {
	let s = `📋 ${f.info?.title || f.formId}\n   ID: ${f.formId}\n   🔗 ${f.responderUri || ""}\n`;
	if (!f.items?.length) return `${s}No items yet.`;
	return (
		s +
		f.items
			.map((it, i) => {
				const q = it.questionItem?.question;
				const detail = q?.textQuestion ? (q.textQuestion.paragraph ? " (paragraph)" : " (short text)") : q?.choiceQuestion ? ` (${q.choiceQuestion.type}: ${q.choiceQuestion.options.map((o) => o.value).join(", ")})` : it.textItem ? " (section)" : "";
				return `${i + 1}. ${it.textItem ? "📌" : "📝"} ${it.title || ""}${detail}${q?.required ? " *" : ""}`;
			})
			.join("\n")
	);
}

export function catalog() {
	const arg = ([k, v]) => {
		const [type, ...desc] = v.split(" ");
		return `${k}${type.endsWith("!") ? "*" : ""}: ${type.replace("!", "")}${desc.length ? ` (${desc.join(" ")})` : ""}`;
	};
	return Object.entries(TOOLS)
		.map(([n, t]) => `- ${n}: ${t.d}${Object.keys(t.p).length ? `. Args: ${Object.entries(t.p).map(arg).join("; ")}` : ""}`)
		.join("\n");
}

// Validates required args, then runs the tool.
export async function callTool(name, args = {}, ctx) {
	const t = TOOLS[name];
	if (!t) throw new Error(`Unknown Google tool "${name}". Available: ${Object.keys(TOOLS).join(", ")}`);
	const missing = Object.entries(t.p).filter(([k, v]) => v.split(" ")[0].endsWith("!") && (args[k] === undefined || args[k] === "")).map(([k]) => k);
	if (missing.length) throw new Error(`${name}: missing required argument(s): ${missing.join(", ")}`);
	return t.run(args, ctx);
}
