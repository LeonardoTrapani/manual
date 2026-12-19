#!/usr/bin/env node
/**
 * Verifies the generated Manual.snplg archive structure, manifest fields,
 * PNG assets, Metro production bundle hygiene, and classes.dex inside app.npk.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

function unzipEntry(zipPath, entryName) {
  return execFileSync("unzip", ["-p", zipPath, entryName], {
    maxBuffer: 64 * 1024 * 1024,
  });
}

function listZipEntries(zipPath) {
  const out = execFileSync("unzip", ["-Z1", zipPath], { encoding: "utf8" });

  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function isPng(buf) {
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

  if (buf.length < 24) return false;

  for (let i = 0; i < magic.length; i++) {
    if (buf[i] !== magic[i]) return false;
  }

  return buf.subarray(12, 16).toString("ascii") === "IHDR";
}

export function verifySnplg(snplgPath = join(PLUGIN_ROOT, "build", "outputs", "Manual.snplg")) {
  assert.ok(existsSync(snplgPath), `Artifact not found: ${snplgPath}`);

  const entries = listZipEntries(snplgPath);

  for (const required of ["PluginConfig.json", "Manual.bundle", "icon.png", "app.npk"]) {
    assert.ok(
      entries.includes(required),
      `Missing ${required} in ${snplgPath}; entries=${entries.join(", ")}`,
    );
  }

  assert.ok(
    entries.some((e) => e.endsWith("assets_icon.png")),
    "Missing Metro drawable asset for assets/icon.png",
  );
  assert.ok(
    entries.some((e) => e.endsWith("assets_icon_send.png")),
    "Missing Metro drawable asset for assets/icon_send.png",
  );

  // 1. Validate PluginConfig.json
  const rootCfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "PluginConfig.json"), "utf8"));
  const cfg = JSON.parse(unzipEntry(snplgPath, "PluginConfig.json").toString("utf8"));
  const pkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "package.json"), "utf8"));
  assert.equal(cfg.versionName, "0.1.0-alpha.5");
  assert.equal(cfg.versionCode, "6");
  assert.equal(cfg.versionName, pkg.version);
  assert.equal(cfg.versionName, rootCfg.versionName);
  assert.equal(cfg.versionCode, rootCfg.versionCode);
  assert.equal(cfg.name, "Manual");
  assert.equal(cfg.pluginKey, "Manual");
  assert.ok(
    typeof cfg.pluginID === "string" && cfg.pluginID.length > 0,
    "Missing pluginID in PluginConfig.json",
  );
  assert.equal(
    cfg.pluginID,
    rootCfg.pluginID,
    "Packaged pluginID does not match source PluginConfig.json",
  );
  assert.equal(cfg.jsMainPath, "index");
  assert.equal(cfg.iconPath, "/icon.png");
  assert.equal(cfg.nativeCodePackage, "/app.npk");
  assert.deepEqual(cfg.reactPackages, ["io.manual.plugin.ManualStoragePackage"]);
  assert.ok(Array.isArray(cfg["uses-permissions"]), "uses-permissions must be an array");

  for (const perm of [
    "plugin.permission.INTERNET",
    "plugin.permission.FILE:READ",
    "plugin.permission.FILE:WRITE",
  ]) {
    assert.ok(cfg["uses-permissions"].includes(perm), `Missing declared permission: ${perm}`);
  }

  // 2. Validate root icon.png
  const iconBuf = unzipEntry(snplgPath, "icon.png");
  assert.ok(isPng(iconBuf), "icon.png is not a valid PNG");

  // 3. Validate Metro production bundle
  const bundleStr = unzipEntry(snplgPath, "Manual.bundle").toString("utf8");
  assert.ok(bundleStr.length > 50_000, "Manual.bundle is unexpectedly small");
  assert.ok(
    bundleStr.includes("__DEV__=false"),
    "Manual.bundle is not a production bundle (--dev false)",
  );
  assert.ok(
    bundleStr.includes("ManualNativeStorage"),
    "Manual.bundle missing ManualNativeStorage bridge",
  );
  assert.ok(
    bundleStr.includes("uploadPromptMultipart"),
    "Manual.bundle missing native uploadPromptMultipart path",
  );
  assert.ok(bundleStr.includes("requestJson"), "Manual.bundle missing native requestJson path");
  assert.ok(bundleStr.includes("nativeHttp"), "Manual.bundle missing nativeHttp wiring in App");
  assert.ok(bundleStr.includes("registerButton"), "Manual.bundle missing registerButton calls");
  assert.ok(
    bundleStr.includes("generateLassoPreview"),
    "Manual.bundle missing generateLassoPreview",
  );
  assert.ok(
    bundleStr.includes("generateCurrentDocImage"),
    "Manual.bundle missing generateCurrentDocImage",
  );
  assert.ok(bundleStr.includes("generateNotePng"), "Manual.bundle missing generateNotePng");
  assert.ok(
    bundleStr.includes("getPluginDirPath"),
    "Manual.bundle missing PluginManager.getPluginDirPath",
  );
  assert.ok(
    !bundleStr.includes("manual_plugin"),
    "Manual.bundle references forbidden filesDir/manual_plugin path",
  );
  assert.ok(!bundleStr.includes("/Users/"), "Manual.bundle leaks personal /Users/ path");

  // 4. Validate app.npk contains valid classes.dex with expected ReactPackage & NativeModule classes
  const npkBuf = unzipEntry(snplgPath, "app.npk");
  const tmpDir = mkdtempSync(join(tmpdir(), "manual-verify-npk-"));

  try {
    const tmpNpk = join(tmpDir, "app.npk");
    writeFileSync(tmpNpk, npkBuf);
    const npkEntries = listZipEntries(tmpNpk);
    assert.ok(npkEntries.includes("classes.dex"), "app.npk does not contain classes.dex");
    const dexBuf = unzipEntry(tmpNpk, "classes.dex");
    assert.ok(bundleStr.includes(cfg.versionName), "bundle reports a different plugin version");
    assert.ok(
      dexBuf.includes(Buffer.from(cfg.versionName, "ascii")),
      "native plugin version mismatch",
    );
    assert.equal(
      dexBuf.subarray(0, 4).toString("ascii"),
      "dex\n",
      "classes.dex has invalid DEX magic",
    );
    assert.ok(
      dexBuf.includes(Buffer.from("Lio/manual/plugin/ManualStoragePackage;", "ascii")),
      "classes.dex missing ManualStoragePackage descriptor",
    );
    assert.ok(
      dexBuf.includes(Buffer.from("Lio/manual/plugin/ManualStorageModule;", "ascii")),
      "classes.dex missing ManualStorageModule descriptor",
    );
    assert.ok(
      dexBuf.includes(Buffer.from("Lio/manual/plugin/PathGuard;", "ascii")),
      "classes.dex missing PathGuard descriptor",
    );
    assert.ok(
      dexBuf.includes(Buffer.from("Lio/manual/plugin/OriginGuard;", "ascii")),
      "classes.dex missing OriginGuard descriptor",
    );
    assert.ok(
      dexBuf.includes(Buffer.from("Lio/manual/plugin/ManualHttpClient;", "ascii")),
      "classes.dex missing ManualHttpClient descriptor",
    );
    assert.ok(
      dexBuf.includes(Buffer.from(cfg.pluginID, "ascii")),
      `classes.dex missing manifest pluginID (${cfg.pluginID})`,
    );
    assert.ok(
      !dexBuf.includes(Buffer.from("manual_plugin", "ascii")),
      "classes.dex references forbidden filesDir/manual_plugin path",
    );
    assert.ok(
      !dexBuf.includes(Buffer.from("/data/data", "ascii")),
      "classes.dex hardcodes /data/data",
    );
    assert.ok(
      !dexBuf.includes(Buffer.from("pluginhost", "ascii")),
      "classes.dex hardcodes host package name",
    );
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log(
    `[verify-package] OK: ${snplgPath} (${entries.length} entries, bundle ${(bundleStr.length / 1024).toFixed(1)} KiB, app.npk ${(npkBuf.length / 1024).toFixed(1)} KiB)`,
  );

  return { snplgPath, entries, cfg };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    verifySnplg();
  } catch (err) {
    console.error("[verify-package] Failed:", err.message);
    process.exit(1);
  }
}
