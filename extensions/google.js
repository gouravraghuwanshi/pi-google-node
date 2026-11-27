// Pi extension: one `google` tool that dispatches to all Google Workspace actions.
import { Type } from "typebox";
import { login, logout, status } from "../lib/auth.js";
import { callTool, catalog } from "../lib/tools.js";

const text = (t) => ({ content: [{ type: "text", text: t }], details: {} });

export default function (pi) {
	pi.registerTool({
		name: "google",
		label: "Google",
		description: `Google Calendar, Gmail, Tasks, Drive, Contacts, Forms, Docs and Sheets for the user's account.
Call with {tool, args}. Account actions:
- status: show login state
- login: connect the Google account (opens a browser on this device, waits for approval). Args: credentialsPath (path to the OAuth client JSON from Google Cloud, needed once)
- logout: forget the saved login
Google actions (* = required):
${catalog()}`,
		promptSnippet: "Google Calendar, Gmail, Tasks, Drive, Contacts, Forms, Docs, Sheets (call google with {tool, args})",
		promptGuidelines: [
			"Use the google tool for the user's Google Calendar, Gmail, Tasks, Drive, Contacts, Forms, Docs and Sheets. If it says not logged in, call google with tool 'login'.",
			"Before sending email or deleting events, tasks or files with the google tool, confirm with the user unless they explicitly asked for it.",
		],
		parameters: Type.Object({
			tool: Type.String({ description: "Action name, e.g. list-events, send-email, login" }),
			args: Type.Optional(Type.Record(Type.String(), Type.Any(), { description: "Arguments for the action" })),
		}),
		async execute(_id, { tool, args = {} }, signal, onUpdate, ctx) {
			if (tool === "status") return text(status());
			if (tool === "logout") return logout(), text("Logged out of Google.");
			if (tool === "login") {
				const msg = await login({
					credentialsPath: args.credentialsPath,
					signal,
					onUrl: (url) => onUpdate?.(text(`Approve access in the browser that just opened. If none opened, open this URL on this device:\n${url}`)),
				});
				return text(msg);
			}
			return text(await callTool(tool, args, ctx));
		},
	});
}
