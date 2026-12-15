#!/usr/bin/env node
/**
 * Compiles plugin/android-native Java sources with JDK 21 (javac --release 11)
 * and dexes them with D8 (r8-8.9.35.jar) into build/native/app.npk (zip with classes.dex).
 *
 * Requires JDK 21 on JAVA_HOME / PATH. No Android SDK installation needed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAndroidDeps } from "./fetch-android-deps.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));

const PLUGIN_ROOT = resolve(__dirname, "..");

function resolveJavaTool(toolName) {
  const javaHome = process.env.JAVA_HOME;

  if (javaHome) {
    const candidate = join(javaHome, "bin", toolName);

    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return toolName;
}

function walkFiles(dir, suffix, acc = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);

    if (st.isDirectory()) {
      walkFiles(full, suffix, acc);
    } else if (full.endsWith(suffix)) {
      acc.push(full);
    }
  }

  return acc;
}

export async function buildNativeNpk() {
  const deps = await ensureAndroidDeps();
  const srcDir = join(PLUGIN_ROOT, "android-native", "src");
  const buildDir = join(PLUGIN_ROOT, "build", "native");
  const classesDir = join(buildDir, "classes");
  const outNpk = join(buildDir, "app.npk");

  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(classesDir, { recursive: true });

  const javaFiles = walkFiles(srcDir, ".java").sort();

  if (javaFiles.length === 0) {
    throw new Error(`No .java sources found under ${srcDir}`);
  }

  const javac = resolveJavaTool("javac");
  const java = resolveJavaTool("java");
  const cpSep = process.platform === "win32" ? ";" : ":";
  const classpath = [deps.androidJar, deps.reactJar].join(cpSep);

  console.log(`[build-native] Compiling ${javaFiles.length} Java sources...`);
  execFileSync(
    javac,
    [
      "--release",
      "11",
      "-encoding",
      "UTF-8",
      "-Xlint:unchecked",
      "-cp",
      classpath,
      "-d",
      classesDir,
      ...javaFiles,
    ],
    { stdio: "inherit" },
  );

  const classFiles = walkFiles(classesDir, ".class").sort();
  const tmpDexZip = join(buildDir, "app.dex.zip");
  console.log(`[build-native] Dexing ${classFiles.length} class files into app.npk with D8...`);
  execFileSync(
    java,
    [
      "-cp",
      deps.r8Jar,
      "com.android.tools.r8.D8",
      "--release",
      "--min-api",
      "26",
      "--lib",
      deps.androidJar,
      "--lib",
      deps.reactJar,
      "--output",
      tmpDexZip,
      ...classFiles,
    ],
    { stdio: "inherit" },
  );
  renameSync(tmpDexZip, outNpk);

  const listing = execFileSync("unzip", ["-l", outNpk], { encoding: "utf8" });

  if (!listing.includes("classes.dex")) {
    throw new Error("Generated app.npk does not contain classes.dex");
  }

  console.log(`[build-native] Created ${outNpk}`);

  return { outNpk, classesDir, deps };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildNativeNpk().catch((err) => {
    console.error("[build-native] Failed:", err.message);
    process.exit(1);
  });
}
