import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../../node_modules/@mobrowser/cli/cli.js", import.meta.url));

export function mobrowser(...args) {
  return execFileSync(process.execPath, [cli, ...args], {
    encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 45000,
  });
}

export const agent = (...args) => JSON.parse(mobrowser("agent", ...args));
