/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
// Cross-platform launcher for the Linux Node 24 smoke-test image (Windows cmd/PowerShell + Linux/macOS shells).
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeImage = process.env.NODE_IMAGE || "node:24-alpine";
const image = "channels-hub-test:linux";

function run(command, args) {
  const result = spawnSync(command, args, { cwd: root, stdio: "inherit", shell: false });
  if (result.error) {
    console.error(`无法执行 ${command}：${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run("docker", ["build", "-f", "Dockerfile.test", "--build-arg", `NODE_IMAGE=${nodeImage}`, "-t", image, "."]);
run("docker", ["run", "--rm", image]);
