#!/usr/bin/env node
// CLI: login / logout / status / tools / call <tool> [json-args]
import { login, logout, status } from "./lib/auth.js";
import { callTool, catalog } from "./lib/tools.js";

const [cmd, ...rest] = process.argv.slice(2);
const usage = `pi-google-node — Google Workspace tools in pure Node

  pi-google-node login [credentials.json]   connect your Google account
  pi-google-node status                     show login state
  pi-google-node logout                     forget the saved login
  pi-google-node tools                      list actions and their args
  pi-google-node call <action> ['{"k":"v"}'] run one action`;

try {
	if (cmd === "login") console.log(await login({ credentialsPath: rest[0], onUrl: (u) => console.log(`Open this URL to approve (a browser should open):\n${u}\n`) }));
	else if (cmd === "status") console.log(status());
	else if (cmd === "logout") logout(), console.log("Logged out.");
	else if (cmd === "tools") console.log(catalog());
	else if (cmd === "call" && rest[0]) console.log(await callTool(rest[0], rest[1] ? JSON.parse(rest[1]) : {}));
	else console.log(usage);
} catch (e) {
	console.error(`Error: ${e.message}`);
	process.exit(1);
}
