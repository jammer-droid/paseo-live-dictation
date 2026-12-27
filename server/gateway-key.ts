import { execFile } from "node:child_process";
import type { KeyResult } from "../shared/correction";

const service = "Paseo.LiveDictation.VercelGateway";
const account = "live-dictation";
const security = "/usr/bin/security";
const find = ["find-generic-password", "-s", service, "-a", account];

// Neither the plugin RPC nor argv carries the key. Discard all subprocess diagnostics.
function run(file: string, args: string[], stdin?: string) {
  return new Promise<string>((resolve, reject) => {
    const child = execFile(file, args, { timeout: file === security ? 5000 : 60000 }, (error, stdout) => {
      if (error) reject(new Error("Keychain operation unavailable."));
      else resolve(stdout.trim());
    });
    child.stdin?.on("error", () => reject(new Error("Keychain input unavailable.")));
    child.stdin?.end(stdin);
  });
}

export async function gatewayKeyRegistered() {
  if (process.platform !== "darwin") return false;
  try {
    await run(security, find);
    return true;
  } catch {
    return false;
  }
}

export async function readGatewayKey() {
  if (process.platform !== "darwin") throw new Error("macOS Keychain required.");
  return run(security, [...find, "-w"]);
}

export async function configureGatewayKey(execute = run): Promise<KeyResult> {
  let failure: KeyResult = "keyDialogFailed";
  try {
    const key = await execute("/usr/bin/osascript", ["-e",
      'text returned of (display dialog "Vercel Token Pass API key" with title "Paseo · Live Dictation" default answer "" with hidden answer buttons {"Cancel", "Save"} default button "Save" cancel button "Cancel")',
    ]);
    if (!/^[!-~]+$/.test(key)) return "keyInvalid";
    // security -i parses commands from stdin. Hex keeps punctuation out of its command syntax.
    failure = "keyWriteFailed";
    const hex = Buffer.from(key, "utf8").toString("hex");
    await execute(security, ["-i"], `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`);
    failure = "keyVerifyFailed";
    return await execute(security, [...find, "-w"]) === key ? "keyStored" : failure;
  } catch {
    return failure;
  }
}
