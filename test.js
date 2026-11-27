// Self-checks for the pure helpers (no network). Run: npm test
import assert from "node:assert/strict";
import { parseCredentials } from "./lib/auth.js";
import { buildMime, callTool, catalog, docText, encodeSubject, extractBody, htmlToText, referencesChain, replySubject, TOOLS } from "./lib/tools.js";

const dec = (raw) => Buffer.from(raw, "base64url").toString();

// MIME: header injection blocked, UTF-8 subject encoded, body round-trips
let m = dec(buildMime({ to: "a@b.c\r\nBcc: evil@x.y", subject: "Hola ñ", body: "héllo" }));
assert.ok(!/\r\nBcc:/.test(m), "CRLF in To must not create a header");
assert.match(m, /Subject: =\?UTF-8\?B\?/);
assert.equal(Buffer.from(m.split("\r\n\r\n")[1], "base64").toString(), "héllo");
assert.equal(encodeSubject("plain"), "plain");

// MIME with attachment
m = dec(buildMime({ to: "a@b.c", subject: "s", body: "b", attachments: [{ filename: 'x"y.txt', mimeType: "text/plain", data: Buffer.from("hi") }] }));
assert.match(m, /multipart\/mixed/);
assert.match(m, /filename="x'y.txt"/);
assert.match(m, /aGk=/);

// Body extraction prefers text/plain, falls back to HTML
const b64 = (s) => Buffer.from(s).toString("base64url");
assert.equal(extractBody({ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64("<p>H</p>") } }, { mimeType: "text/plain", body: { data: b64("P") } }] }), "P");
assert.equal(extractBody({ mimeType: "multipart/alternative", parts: [{ mimeType: "text/html", body: { data: b64("<b>A</b>&amp;B") } }] }), "A&B");
assert.equal(htmlToText("<style>x{}</style>a<br>b"), "a\nb");

// Reply helpers
assert.equal(replySubject("Hi"), "Re: Hi");
assert.equal(replySubject("RE: Hi"), "RE: Hi");
assert.equal(referencesChain("<a>", "<b>"), "<a> <b>");
assert.equal(referencesChain("<a> <b>", "<b>"), "<a> <b>");
assert.equal(referencesChain("", "<b>"), "<b>");

// Docs text incl. tables
assert.equal(docText([{ paragraph: { elements: [{ textRun: { content: "T\n" } }] } }, { table: { tableRows: [{ tableCells: [{ content: [{ paragraph: { elements: [{ textRun: { content: "a\n" } }] } }] }, { content: [] }] }] } }]), "T\na | \n");

// Credentials parsing
assert.deepEqual(parseCredentials('{"installed":{"client_id":"i","client_secret":"s"}}'), { client_id: "i", client_secret: "s" });
assert.throws(() => parseCredentials("{}"));

// Dispatcher validation (fails before any network call)
await assert.rejects(callTool("nope"), /Unknown Google tool/);
await assert.rejects(callTool("send-email", { to: "x" }), /missing required argument\(s\): subject, body/);
assert.equal(Object.keys(TOOLS).length, 36);
assert.match(catalog(), /- send-email: .*to\*: string/);

console.log("ok — all checks passed");
