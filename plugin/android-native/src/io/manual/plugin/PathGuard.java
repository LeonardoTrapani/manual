package io.manual.plugin;

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.FileSystemException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/**
 * Enforces strict path confinement for Manual's private storage strictly inside
 * Supernote's Default Accessible Scope (files/plugins/<pluginID>/data),
 * dedicated shared workspace folders (Note/Manual, MyStyle/Manual and Document/Manual),
 * plus non-destructive atomic file replacement.
 */
public final class PathGuard {
    public static final int MAX_PRIVATE_TEXT_BYTES = 4 * 1024 * 1024;
    /** Must exactly match plugin/PluginConfig.json "pluginID". */
    public static final String PLUGIN_ID = "manualnomad00001";
    public static final String PLUGINS_DIR_NAME = "plugins";
    public static final String PRIVATE_DATA_DIR_NAME = "data";

    private static final Set<String> ALLOWED_PUBLIC_SUBDIRS = new HashSet<String>(
        Arrays.asList("Note/Manual", "MyStyle/Manual", "Document/Manual")
    );

    public static final class FileHashResult {
        public final String sha256;
        public final long byteLength;

        public FileHashResult(String sha256, long byteLength) {
            this.sha256 = sha256;
            this.byteLength = byteLength;
        }
    }

    private PathGuard() {}

    /**
     * Resolves the canonical Supernote SDK plugin directory derived from Context.getFilesDir():
     * <filesDir>/plugins/<pluginId>, without hardcoding host data paths or package names.
     */
    public static File resolveExpectedPluginDir(File filesDir, String pluginId) throws IOException {
        if (filesDir == null) {
            // An unavailable Android volume is retryable. A policy violation would discard the queued upload.
            throw new IOException("Application private files directory unavailable");
        }
        if (pluginId == null || pluginId.trim().isEmpty()) {
            throw new SecurityException("Plugin ID is required");
        }
        validateRelativePath(pluginId);
        if (pluginId.indexOf('/') >= 0) {
            throw new SecurityException("Plugin ID must be a single path segment");
        }
        File filesCanon = filesDir.getCanonicalFile();
        File pluginsDir = new File(filesCanon, PLUGINS_DIR_NAME).getCanonicalFile();
        assertInside(filesCanon, pluginsDir);
        File pluginDir = new File(pluginsDir, pluginId).getCanonicalFile();
        assertInside(pluginsDir, pluginDir);
        return pluginDir;
    }

    /**
     * Resolves Manual's dedicated private data subdirectory inside the SDK plugin directory:
     * <filesDir>/plugins/<pluginId>/data.
     */
    public static File resolveExpectedPluginDataRoot(File filesDir, String pluginId) throws IOException {
        File pluginDir = resolveExpectedPluginDir(filesDir, pluginId);
        File dataDir = new File(pluginDir, PRIVATE_DATA_DIR_NAME).getCanonicalFile();
        assertInside(pluginDir, dataDir);
        return dataDir;
    }

    public static File resolvePrivateFile(String rootDir, String relPath) throws IOException {
        if (rootDir == null || rootDir.trim().isEmpty()) {
            throw new SecurityException("Private storage root is required");
        }
        validateRelativePath(relPath);
        File root = new File(rootDir).getCanonicalFile();
        File target = new File(root, relPath).getCanonicalFile();
        assertInside(root, target);
        return target;
    }

    /**
     * Resolves a private file strictly inside the Android Context-owned trustedPrivateRoot
     * (<filesDir>/plugins/<pluginID>/data). Requires caller-supplied requestedRootDir
     * (derived from PluginManager.getPluginDirPath() + "/data") to canonically match trustedPrivateRoot.
     */
    public static File resolveTrustedPrivateFile(
        File trustedPrivateRoot,
        String requestedRootDir,
        String relPath
    ) throws IOException {
        if (trustedPrivateRoot == null) {
            throw new SecurityException("Trusted private storage root is unavailable");
        }
        if (requestedRootDir == null || requestedRootDir.trim().isEmpty()) {
            throw new SecurityException("Private storage root is required");
        }
        if (requestedRootDir.indexOf('\0') >= 0) {
            throw new SecurityException("Invalid character in root path");
        }
        validateRelativePath(relPath);
        File trustedCanon = trustedPrivateRoot.getCanonicalFile();
        File reqCanon = new File(requestedRootDir).getCanonicalFile();
        if (!reqCanon.equals(trustedCanon)) {
            throw new SecurityException("Untrusted private storage root");
        }
        File target = new File(reqCanon, relPath).getCanonicalFile();
        assertInside(trustedCanon, target);
        return target;
    }

    /**
     * Validates that a source file path resides strictly inside one of the trusted source roots.
     */
    public static File resolveTrustedSourceFile(List<File> allowedRoots, String srcAbsPath) throws IOException {
        if (srcAbsPath == null || srcAbsPath.trim().isEmpty()) {
            throw new SecurityException("Source path is required");
        }
        if (srcAbsPath.indexOf('\0') >= 0) {
            throw new SecurityException("Invalid character in source path");
        }
        if (allowedRoots == null || allowedRoots.isEmpty()) {
            throw new SecurityException("No trusted source roots configured");
        }
        File src = new File(srcAbsPath).getCanonicalFile();
        for (File root : allowedRoots) {
            if (root == null) {
                continue;
            }
            File rootCanon = root.getCanonicalFile();
            if (isInside(rootCanon, src)) {
                return src;
            }
        }
        throw new SecurityException("Untrusted source file path");
    }

    public static File resolvePublicWorkspaceFile(
        String externalRoot,
        String allowedSubdir,
        String relPath
    ) throws IOException {
        if (externalRoot == null || externalRoot.trim().isEmpty()) {
            throw new SecurityException("External storage root is required");
        }
        if (allowedSubdir == null || !ALLOWED_PUBLIC_SUBDIRS.contains(allowedSubdir)) {
            throw new SecurityException("Disallowed workspace subdir: " + allowedSubdir);
        }
        validateRelativePath(relPath);
        File extCanon = new File(externalRoot).getCanonicalFile();
        File root = new File(extCanon, allowedSubdir).getCanonicalFile();
        assertInside(extCanon, root);
        File target = new File(root, relPath).getCanonicalFile();
        assertInside(root, target);
        return target;
    }

    /**
     * Resolves a workspace file under Android's trusted external storage root only.
     */
    public static File resolveTrustedPublicWorkspaceFile(
        File trustedExternalRoot,
        String requestedExternalRoot,
        String allowedSubdir,
        String relPath
    ) throws IOException {
        if (trustedExternalRoot == null) {
            throw new SecurityException("Trusted external storage root is unavailable");
        }
        File trustedCanon = trustedExternalRoot.getCanonicalFile();
        if (requestedExternalRoot != null && !requestedExternalRoot.trim().isEmpty()) {
            if (requestedExternalRoot.indexOf('\0') >= 0) {
                throw new SecurityException("Invalid character in external root");
            }
            File reqCanon = new File(requestedExternalRoot).getCanonicalFile();
            if (!reqCanon.equals(trustedCanon)) {
                throw new SecurityException("Untrusted external storage root");
            }
        }
        return resolvePublicWorkspaceFile(trustedCanon.getPath(), allowedSubdir, relPath);
    }

    public static void validateRelativePath(String relPath) {
        if (relPath == null || relPath.isEmpty()) {
            throw new SecurityException("Relative path cannot be empty");
        }
        if (relPath.indexOf('\0') >= 0 || relPath.indexOf('\\') >= 0) {
            throw new SecurityException("Invalid character in relative path");
        }
        if (relPath.startsWith("/")) {
            throw new SecurityException("Relative path must not be absolute");
        }
        String[] parts = relPath.split("/");
        for (String part : parts) {
            if (part.isEmpty() || ".".equals(part) || "..".equals(part)) {
                throw new SecurityException("Path traversal segment rejected");
            }
        }
    }

    public static boolean isInside(File canonicalRoot, File canonicalTarget) {
        String rootPath = canonicalRoot.getPath();
        String targetPath = canonicalTarget.getPath();
        String prefix = rootPath.endsWith(File.separator) ? rootPath : rootPath + File.separator;
        return targetPath.startsWith(prefix);
    }

    public static void assertInside(File canonicalRoot, File canonicalTarget) {
        if (!isInside(canonicalRoot, canonicalTarget)) {
            throw new SecurityException("Path escapes confined root");
        }
    }

    /**
     * Atomically replaces target with data via temp file + fsync + Files.move(REPLACE_EXISTING, ATOMIC_MOVE)
     * without ever deleting target before replacement.
     */
    public static void writeAtomic(File target, byte[] data, boolean lockDown) throws IOException {
        File parent = target.getParentFile();
        if (parent == null) {
            throw new IOException("Target has no parent directory");
        }
        File tmp = new File(
            parent,
            target.getName() + ".tmp." + System.nanoTime() + "." + Thread.currentThread().getId()
        );
        FileOutputStream fos = null;
        try {
            if (!tmp.createNewFile() && !tmp.exists()) {
                throw new IOException("Unable to create temp file");
            }
            if (lockDown) {
                lockDownPrivateFile(tmp);
            }
            fos = new FileOutputStream(tmp);
            fos.write(data);
            fos.flush();
            try {
                fos.getFD().sync();
            } catch (IOException ignored) {
                // Best-effort fsync on filesystems that support it.
            }
            fos.close();
            fos = null;

            try {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
                );
            } catch (AtomicMoveNotSupportedException e) {
                Files.move(
                    tmp.toPath(),
                    target.toPath(),
                    StandardCopyOption.REPLACE_EXISTING
                );
            }

            if (lockDown) {
                lockDownPrivateFile(target);
            }
        } finally {
            if (fos != null) {
                try {
                    fos.close();
                } catch (IOException ignored) {
                }
            }
            if (tmp.exists()) {
                tmp.delete();
            }
        }
    }

    /**
     * Moves a completed temporary file into target ONLY if target does not already exist.
     * Never overwrites or deletes an existing target file.
     *
     * A hard link is the atomic way: it fails when the name is taken. Android's shared storage
     * (FUSE, sdcardfs) has no hard links, so there the name is checked right before a plain move.
     * This method is synchronized, so two downloads of this plugin cannot race each other. Only
     * another app creating the very same name between the check and the rename could.
     */
    public static synchronized void moveIfAbsent(File source, File target) throws IOException {
        if (source == null || target == null) {
            throw new IOException("Source and target files are required");
        }
        Path srcPath = source.toPath();
        Path dstPath = target.toPath();
        if (Files.exists(dstPath, LinkOption.NOFOLLOW_LINKS)) {
            throw new FileAlreadyExistsException(target.getAbsolutePath());
        }
        try {
            Files.createLink(dstPath, srcPath);
        } catch (FileAlreadyExistsException e) {
            throw e;
        } catch (UnsupportedOperationException | FileSystemException | SecurityException fallback) {
            // Hard links are not supported on Android external FUSE/sdcardfs volumes;
            // fall back to non-overwriting Files.move without REPLACE_EXISTING or ATOMIC_MOVE.
            if (Files.exists(dstPath, LinkOption.NOFOLLOW_LINKS)) {
                throw new FileAlreadyExistsException(target.getAbsolutePath());
            }
            Files.move(srcPath, dstPath);
            return;
        }
        // The target is complete. A leftover link is only the caller's own temporary file.
        source.delete();
    }

    /**
     * Computes SHA-256 and exact byte length by streaming in fixed 8 KiB chunks.
     * Never loads the whole file into memory.
     */
    public static FileHashResult sha256File(File file) throws IOException {
        if (file == null || !file.exists() || !file.isFile()) {
            throw new FileNotFoundException("File does not exist");
        }
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException e) {
            throw new IOException("SHA-256 unavailable", e);
        }
        long total = 0L;
        byte[] buf = new byte[8192];
        InputStream in = new BufferedInputStream(new FileInputStream(file));
        try {
            int n;
            while ((n = in.read(buf)) >= 0) {
                if (n > 0) {
                    digest.update(buf, 0, n);
                    total += n;
                }
            }
        } finally {
            in.close();
        }
        return new FileHashResult(toLowerHex(digest.digest()), total);
    }

    public static String toLowerHex(byte[] bytes) {
        char[] hexChars = "0123456789abcdef".toCharArray();
        char[] out = new char[bytes.length * 2];
        for (int i = 0; i < bytes.length; i++) {
            int v = bytes[i] & 0xFF;
            out[i * 2] = hexChars[v >>> 4];
            out[i * 2 + 1] = hexChars[v & 0x0F];
        }
        return new String(out);
    }

    public static void lockDownPrivateDir(File dir) {
        if (dir == null) {
            return;
        }
        dir.setReadable(false, false);
        dir.setWritable(false, false);
        dir.setExecutable(false, false);
        dir.setReadable(true, true);
        dir.setWritable(true, true);
        dir.setExecutable(true, true);
    }

    public static void lockDownPrivateFile(File file) {
        if (file == null) {
            return;
        }
        file.setReadable(false, false);
        file.setWritable(false, false);
        file.setExecutable(false, false);
        file.setReadable(true, true);
        file.setWritable(true, true);
    }
}
