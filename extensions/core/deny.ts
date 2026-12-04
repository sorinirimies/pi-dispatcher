/** Files that must never leave the machine for a cheaper (often cloud) model: keys, credentials, env files. */
import { matchesGlob } from "./paths.ts";

export const SECRET_GLOBS = [
	".env",
	".env.*",
	"*.pem",
	"*.key",
	"*.p12",
	"*.pfx",
	"*.jks",
	"*.keystore",
	"id_rsa",
	"id_rsa.*",
	"id_ed25519",
	"id_ed25519.*",
	"id_ecdsa",
	"id_dsa",
	".npmrc",
	".netrc",
	".pypirc",
	"credentials",
	"credentials.json",
	"*secret*",
	"**/.ssh/**",
	"**/.aws/**",
	"**/.gnupg/**",
	"auth.json",
];

/** Example/template env files are not secrets. */
const SAFE = [".env.example", ".env.sample", ".env.template", ".env.dist"];

export function isSecretPath(path: string, extraGlobs: string[] = []): boolean {
	const base = path.split(/[\\/]/).pop() ?? path;
	if (SAFE.includes(base.toLowerCase())) return false;
	return matchesGlob(path.replace(/\\/g, "/"), [...SECRET_GLOBS, ...extraGlobs]);
}
