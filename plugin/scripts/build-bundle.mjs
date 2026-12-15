#!/usr/bin/env node
/**
 * Builds the Android production React Native Metro bundle and assets into build/generated,
 * matching Supernote's official buildPlugin.sh invocation.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

export function buildMetroBundle(outDir = join(PLUGIN_ROOT, "build", "generated")) {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  const packageName = pkg.name;
  mkdirSync(outDir, { recursive: true });

  const bundleOutput = join(outDir, `${packageName}.bundle`);
  const rnBin = join(PLUGIN_ROOT, "node_modules", ".bin", "react-native");

  if (!existsSync(rnBin)) {
    throw new Error("react-native CLI not installed. Run `pnpm install` inside plugin/.");
  }

  console.log(`[build-bundle] Bundling Android production JS -> ${bundleOutput}`);
  execFileSync(
    rnBin,
    [
      "bundle",
      "--entry-file",
      "index.js",
      "--bundle-output",
      bundleOutput,
      "--platform",
      "android",
      "--assets-dest",
      outDir,
      "--dev",
      "false",
    ],
    {
      cwd: PLUGIN_ROOT,
      env: { ...process.env, CI: "1" },
      stdio: "inherit",
    },
  );

  if (!existsSync(bundleOutput) || statSync(bundleOutput).size < 1024) {
    throw new Error(`Metro bundle missing or unexpectedly small: ${bundleOutput}`);
  }

  console.log(
    `[build-bundle] Bundle ready (${(statSync(bundleOutput).size / 1024).toFixed(1)} KiB)`,
  );

  return { bundleOutput, packageName, outDir };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    buildMetroBundle();
  } catch (err) {
    console.error("[build-bundle] Failed:", err.message);
    process.exit(1);
  }
}
