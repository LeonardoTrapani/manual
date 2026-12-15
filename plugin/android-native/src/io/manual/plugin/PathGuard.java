package io.manual.plugin;

import java.io.File;
import java.io.IOException;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;

/**
 * Enforces strict path confinement for Manual's private storage and
 * dedicated shared workspace folders (Note/Manual and MyStyle/Manual).
 */
public final class PathGuard {
    private static final Set<String> ALLOWED_PUBLIC_SUBDIRS = new HashSet<String>(
        Arrays.asList("Note/Manual", "MyStyle/Manual")
    );

    private PathGuard() {}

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
        File root = new File(externalRoot, allowedSubdir).getCanonicalFile();
        File target = new File(root, relPath).getCanonicalFile();
        assertInside(root, target);
        return target;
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

    public static void assertInside(File canonicalRoot, File canonicalTarget) {
        String rootPath = canonicalRoot.getPath();
        String targetPath = canonicalTarget.getPath();
        String prefix = rootPath.endsWith(File.separator) ? rootPath : rootPath + File.separator;
        if (!targetPath.startsWith(prefix)) {
            throw new SecurityException("Path escapes confined root");
        }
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
