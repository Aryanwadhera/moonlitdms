// Prints instructions for setting a random 32-byte base64 secret in the Convex env without echoing it.
// Usage: node scripts/gen-secret.mjs [NAME ...]   (default: the four secrets moonlitdms needs)
const names = process.argv.slice(2);
const list = names.length ? names : ["DMS_TICKET_SECRET", "DMS_FILES_KEY", "DMS_FIELDS_KEY"];

console.log("Run each command in the moonlitdms repo. The value is generated and piped straight into Convex, never printed.");
console.log("Add --prod only for production, and only with the founder's OK.\n");
for (const name of list) {
  if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`Invalid env var name: ${name}`);
  console.log(`  openssl rand -base64 32 | tr -d '\\n' | npx convex env set ${name}`);
}
console.log("\nAlso set DMS_KEY_VERSION=1 (npx convex env set DMS_KEY_VERSION 1) and MYMOONLIT_ORIGIN.");
console.log("Keep a copy of the keys in the team password manager: losing DMS_FILES_KEY or DMS_FIELDS_KEY makes the data unreadable.");
