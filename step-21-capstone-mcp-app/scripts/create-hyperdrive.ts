// Creates the Hyperdrive config described in hyperdrive.json (written by
// `npm run db:connector-password:staging` or `:production`), then deletes that file.
//
//   npm run hyperdrive:create
//
// Run it in YOUR OWN terminal: hyperdrive.json holds the connector's password.
// Why a script: Windows PowerShell 5.1 strips the double quotes out of a JSON
// argument passed to a program, so `cf hyperdrive create --body (Get-Content ...)`
// breaks there. Node passes the JSON as one argument, unchanged, on every shell.
// It prints only the config's name and ID, never the password.

import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import path from "node:path";

const STEP_DIR = path.join(import.meta.dirname, "..");
const file = path.resolve(process.argv[2] ?? path.join(STEP_DIR, "hyperdrive.json"));
const dryRun = process.argv.includes("--dry-run");
const cf = path.join(STEP_DIR, "node_modules", "cf", "bin", "cf");

try {
  const body = JSON.stringify(JSON.parse(await readFile(file, "utf8")));
  const args = [cf, "hyperdrive", "create", "--body", body, ...(dryRun ? ["--dry-run"] : [])];
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  const output = `${run.stdout}\n${run.stderr}`;
  const id = /"id":\s*"([0-9a-f]{32})"/.exec(output)?.[1];
  const name = /"name":\s*"([^"]+)"/.exec(output)?.[1];
  if (run.status === 0 && (id || dryRun)) {
    console.log(dryRun ? "Dry run OK: the request is valid." : `Created Hyperdrive "${name}" with ID ${id}. Tell Claude this ID.`);
  } else {
    // Only the first error lines, with anything that looks like a password or URL hidden.
    const reason = output.split("\n").filter((l) => /error|invalid|already|limit|fail/i.test(l)).slice(0, 4).join("\n");
    console.error(`Not created.\n${reason.replace(/postgres(ql)?:\/\/\S+/g, "<hidden>").replace(/"password":\s*"[^"]*"/g, '"password": "<hidden>"')}`);
    process.exitCode = 1;
  }
} catch (error) {
  console.error(`Could not read ${path.basename(file)}: ${(error as Error).message}. Run npm run db:connector-password:staging (or :production) first.`);
  process.exitCode = 1;
} finally {
  // The password must not stay on disk, whether or not the create worked.
  if (!dryRun) await rm(file, { force: true });
}
