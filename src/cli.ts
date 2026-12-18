// Admin CLI: manage users and agent tokens. Run inside the container:
//   docker compose exec stibbum node src/cli.ts <command>
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface, type Interface } from "node:readline";
import { addAgent, createUser, listAgents, listUsers, removeAgent, setPassword } from "./core/auth.ts";
import { UserError } from "./core/errors.ts";
import { openDb } from "./db.ts";

const USAGE = `Usage: node src/cli.ts <command>
  user add <username>            create a user (asks for the password)
  user passwd <username>         change a password
  user list
  agent add <username> <name>    create an agent and print its MCP token (shown once)
  agent remove <username> <name> revoke an agent's token
  agent list`;

// One shared interface read through its line iterator, which buffers lines that arrive
// before they are asked for (piped stdin); rl.question() would drop them.
let rl: Interface | undefined;
let lines: AsyncIterator<string>;
let muted = false;

async function ask(question: string, hidden: boolean): Promise<string> {
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
    lines = rl[Symbol.asyncIterator]();
    // Hide typed passwords; readline has no public option for this.
    const internal = rl as unknown as { _writeToOutput: (s: string) => void };
    const write = internal._writeToOutput.bind(rl);
    internal._writeToOutput = (s) => { if (!muted) write(s); };
  }
  process.stdout.write(question);
  muted = hidden;
  const next = await lines.next();
  if (muted) process.stdout.write("\n");
  muted = false;
  if (next.done) throw new UserError("No input.");
  return next.value;
}

async function newPassword(): Promise<string> {
  const pw = await ask("Password: ", true);
  if (pw !== (await ask("Repeat password: ", true))) throw new UserError("Passwords do not match.");
  return pw;
}

async function main(args: string[]) {
  const dataDir = process.env.DATA_DIR ?? "./data";
  mkdirSync(dataDir, { recursive: true });
  const db = openDb(join(dataDir, "stibbum.db"));
  const [area, cmd, a, b] = args;
  try {
    switch (`${area} ${cmd}`) {
      case "user add":
        if (!a) break;
        createUser(db, a, await newPassword());
        return console.log(`Created user ${a}.`);
      case "user passwd":
        if (!a) break;
        setPassword(db, a, await newPassword());
        return console.log(`Password changed for ${a}.`);
      case "user list":
        return listUsers(db).forEach((u) => console.log(`${u.username}\t${u.created_at}`));
      case "agent add":
        if (!a || !b) break;
        console.log(`Token for agent @${b.replace(/^@/, "").toLowerCase()} of ${a} (shown only now, store it in the agent's config):`);
        return console.log(addAgent(db, a, b));
      case "agent remove":
        if (!a || !b) break;
        removeAgent(db, a, b);
        return console.log(`Removed agent ${b} of ${a}.`);
      case "agent list":
        return listAgents(db).forEach((x) => console.log(`${x.username}\t@${x.name}\t${x.created_at}`));
    }
    console.error(USAGE);
    process.exitCode = 2;
  } finally {
    rl?.close();
    db.close();
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof UserError ? err.message : err);
  process.exitCode = 1;
});
