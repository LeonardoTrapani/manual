#!/usr/bin/env node
/**
 * Reproducible Android compile/dex dependency fetcher with strict SHA-256 verification.
 *
 * Uses MANUAL_ANDROID_CACHE_DIR when set (e.g. a local or CI cache directory);
 * otherwise downloads verified Maven artifacts into plugin/.cache/android-deps.
 */
import { createHash } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

export const ANDROID_ARTIFACTS = [
  // JVM bridge test only. Matches the Kotlin version of React Native 0.79.2.
  {
    name: "kotlin-stdlib-2.0.21.jar",
    url: "https://repo.maven.apache.org/maven2/org/jetbrains/kotlin/kotlin-stdlib/2.0.21/kotlin-stdlib-2.0.21.jar",
    sha256: "f31cc53f105a7e48c093683bbd5437561d1233920513774b470805641bedbc09",
  },
  {
    name: "r8-8.9.35.jar",
    url: "https://dl.google.com/dl/android/maven2/com/android/tools/r8/8.9.35/r8-8.9.35.jar",
    sha256: "204b2fc2b0f4e888dc0ef748b58090def1bf4185068d36abbb94841dbc7107a8",
  },
  {
    name: "android-4.1.1.4.jar",
    url: "https://repo.maven.apache.org/maven2/com/google/android/android/4.1.1.4/android-4.1.1.4.jar",
    sha256: "84072541cbb711eff89f7277100ff854929a446dba7ceb1b195c340e0b4fd3cb",
  },
  {
    name: "react-android-0.79.2-release.aar",
    url: "https://repo.maven.apache.org/maven2/com/facebook/react/react-android/0.79.2/react-android-0.79.2-release.aar",
    sha256: "ded89e9c812baae6b4fdde639cbad64740134b8d6090aaffd2d1cf9dbd1096b2",
  },
];

export const REACT_JAR_SHA256 = "5413e72c459c8b9a9cb37eca993eb93eaccbdd9953e7399893ec9755da03430c";

export function sha256File(filePath) {
  const hash = createHash("sha256");
  hash.update(readFileSync(filePath));

  return hash.digest("hex");
}

function assertSha256(filePath, expected, label) {
  const actual = sha256File(filePath);

  if (actual !== expected) {
    throw new Error(
      `SHA-256 mismatch for ${label} (${filePath}):\n  expected: ${expected}\n  actual:   ${actual}`,
    );
  }
}

async function downloadFile(url, destPath) {
  const tmpPath = `${destPath}.tmp.${process.pid}`;

  try {
    const res = await fetch(url, { redirect: "follow" });

    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status} downloading ${url}`);
    }

    await pipeline(Readable.fromWeb(res.body), createWriteStream(tmpPath));
    renameSync(tmpPath, destPath);
  } catch (err) {
    if (existsSync(tmpPath)) {
      unlinkSync(tmpPath);
    }

    throw err;
  }
}

function extractReactJar(aarPath, destJarPath) {
  const tmpPath = `${destJarPath}.tmp.${process.pid}`;

  try {
    const bytes = execFileSync("unzip", ["-p", aarPath, "classes.jar"], {
      maxBuffer: 64 * 1024 * 1024,
    });

    const out = createWriteStream(tmpPath);
    out.end(bytes);

    return new Promise((resolvePromise, rejectPromise) => {
      out.on("finish", () => {
        renameSync(tmpPath, destJarPath);
        resolvePromise();
      });
      out.on("error", rejectPromise);
    });
  } catch (err) {
    if (existsSync(tmpPath)) {
      unlinkSync(tmpPath);
    }

    throw err;
  }
}

export async function ensureAndroidDeps(
  cacheDir = process.env.MANUAL_ANDROID_CACHE_DIR || join(PLUGIN_ROOT, ".cache", "android-deps"),
) {
  const resolvedDir = resolve(cacheDir);
  mkdirSync(resolvedDir, { recursive: true });

  for (const artifact of ANDROID_ARTIFACTS) {
    const dest = join(resolvedDir, artifact.name);

    if (!existsSync(dest)) {
      console.log(`[android-deps] Downloading ${artifact.name}...`);
      await downloadFile(artifact.url, dest);
    }

    assertSha256(dest, artifact.sha256, artifact.name);
    console.log(`[android-deps] Verified ${artifact.name} (${artifact.sha256.slice(0, 12)}...)`);
  }

  const aarPath = join(resolvedDir, "react-android-0.79.2-release.aar");
  const reactJarPath = join(resolvedDir, "react.jar");

  if (!existsSync(reactJarPath)) {
    console.log("[android-deps] Extracting classes.jar -> react.jar...");
    await extractReactJar(aarPath, reactJarPath);
  }

  assertSha256(reactJarPath, REACT_JAR_SHA256, "react.jar");
  console.log(`[android-deps] Verified react.jar (${REACT_JAR_SHA256.slice(0, 12)}...)`);

  return {
    cacheDir: resolvedDir,
    r8Jar: join(resolvedDir, "r8-8.9.35.jar"),
    androidJar: join(resolvedDir, "android-4.1.1.4.jar"),
    reactAar: aarPath,
    reactJar: reactJarPath,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureAndroidDeps().catch((err) => {
    console.error("[android-deps] Failed:", err.message);
    process.exit(1);
  });
}
