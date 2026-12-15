#!/usr/bin/env node
/**
 * Assembles the real Supernote plugin archive (Manual.snplg) following the official
 * Supernote buildPlugin.sh zip layout:
 *   - Manual.bundle         (Metro Android production bundle)
 *   - drawable-mdpi/...     (Metro bundled assets)
 *   - icon.png              (plugin icon referenced by PluginConfig.json)
 *   - app.npk               (zip containing D8-compiled classes.dex)
 *   - PluginConfig.json     (manifest with uses-permissions, nativeCodePackage, reactPackages)
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMetroBundle } from "./build-bundle.mjs";
import { buildNativeNpk } from "./build-native.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

export async function packagePlugin() {
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  const packageName = pkg.name;
  const generatedDir = join(PLUGIN_ROOT, "build", "generated");
  const outputsDir = join(PLUGIN_ROOT, "build", "outputs");

  rmSync(generatedDir, { recursive: true, force: true });
  mkdirSync(generatedDir, { recursive: true });
  mkdirSync(outputsDir, { recursive: true });

  // 1. Compile and dex native Java ReactPackage -> build/native/app.npk
  const { outNpk } = await buildNativeNpk();

  // 2. Build Android production Metro bundle & drawable assets into build/generated
  buildMetroBundle(generatedDir);

  // 3. Copy icon, app.npk, and finalize build/generated/PluginConfig.json
  const rootCfgPath = join(PLUGIN_ROOT, "PluginConfig.json");
  const cfg = JSON.parse(readFileSync(rootCfgPath, "utf8"));
  const srcIconPath = resolve(PLUGIN_ROOT, cfg.iconPath || "assets/icon.png");

  if (!existsSync(srcIconPath)) {
    throw new Error(`Plugin icon not found: ${srcIconPath}`);
  }

  const iconFileName = basename(srcIconPath);
  copyFileSync(srcIconPath, join(generatedDir, iconFileName));
  copyFileSync(outNpk, join(generatedDir, "app.npk"));

  const generatedCfg = {
    ...cfg,
    name: packageName,
    desc: pkg.description || cfg.desc || "",
    versionName: pkg.version || cfg.versionName || "0.1.0",
    iconPath: `/${iconFileName}`,
    nativeCodePackage: "/app.npk",
    reactPackages: ["io.manual.plugin.ManualStoragePackage"],
  };

  writeFileSync(
    join(generatedDir, "PluginConfig.json"),
    `${JSON.stringify(generatedCfg, null, 2)}\n`,
    "utf8",
  );

  // 4. Zip build/generated contents into Manual.zip and Manual.snplg
  const zipPath = join(outputsDir, `${packageName}.zip`);
  const snplgPath = join(outputsDir, `${packageName}.snplg`);
  rmSync(zipPath, { force: true });
  rmSync(snplgPath, { force: true });

  execFileSync("zip", ["-r", "-q", zipPath, "."], { cwd: generatedDir, stdio: "inherit" });
  copyFileSync(zipPath, snplgPath);

  console.log(`[package] Created ${snplgPath}`);

  return { snplgPath, zipPath, generatedDir };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  packagePlugin().catch((err) => {
    console.error("[package] Failed:", err.message);
    process.exit(1);
  });
}
