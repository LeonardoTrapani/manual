/**
 * Origin validation and strict HTTPS URL pinning.
 * Prevents plaintext transmission in production and blocks token leakage across origins.
 */

export interface OriginOptions {
  /** Only enabled in automated local loopback tests; never enabled in production UI. */
  allowLoopbackHttp?: boolean;
}

interface ParsedOrigin {
  protocol: "https:" | "http:";
  hostname: string;
  port: string;
  origin: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function parseOriginStrict(raw: string): ParsedOrigin {
  const trimmed = raw.trim().replace(/\/+$/, "");
  const match = /^(https?):\/\/([^/?#]+)(\/.*)?$/i.exec(trimmed);

  if (!match) {
    throw new Error("Inserisci un URL HTTPS valido, es. https://machine.example.ts.net:8443");
  }

  const protocol = `${match[1].toLowerCase()}:` as "https:" | "http:";
  const authority = match[2];
  const trailing = match[3] ?? "";

  if (trailing && trailing !== "/") {
    throw new Error("Inserisci solo l’origine HTTPS senza percorsi o parametri");
  }

  if (authority.includes("@")) {
    throw new Error("L’URL non può contenere credenziali");
  }

  let hostname = authority;
  let port = "";

  if (authority.startsWith("[")) {
    const endBracket = authority.indexOf("]");

    if (endBracket === -1) {
      throw new Error("Indirizzo IPv6 non valido");
    }

    hostname = authority.slice(0, endBracket + 1).toLowerCase();
    const rest = authority.slice(endBracket + 1);

    if (rest.startsWith(":")) {
      port = rest.slice(1);
    } else if (rest.length > 0) {
      throw new Error("Porta non valida");
    }
  } else {
    const colonIdx = authority.lastIndexOf(":");

    if (colonIdx !== -1) {
      hostname = authority.slice(0, colonIdx).toLowerCase();
      port = authority.slice(colonIdx + 1);
    } else {
      hostname = authority.toLowerCase();
    }
  }

  if (!hostname || /\s/.test(hostname)) {
    throw new Error("Host non valido");
  }

  if (port) {
    if (!/^\d{1,5}$/.test(port)) {
      throw new Error("Porta non valida");
    }

    const portNum = Number(port);

    if (portNum < 1 || portNum > 65535) {
      throw new Error("Porta fuori intervallo");
    }
  }

  const defaultPort = protocol === "https:" ? "443" : "80";
  const normalizedPort = port && port !== defaultPort ? `:${port}` : "";

  return {
    protocol,
    hostname,
    port: port || defaultPort,
    origin: `${protocol}//${hostname}${normalizedPort}`,
  };
}

export function normalizeOrigin(raw: string, opts: OriginOptions = {}): string {
  const parsed = parseOriginStrict(raw);

  if (parsed.protocol !== "https:") {
    if (!(opts.allowLoopbackHttp && LOOPBACK_HOSTS.has(parsed.hostname))) {
      throw new Error("Manual richiede HTTPS (es. https://machine.example.ts.net:8443)");
    }
  }

  return parsed.origin;
}

/**
 * Resolves a server-relative path (like `/v1/device/projects`) against a pinned origin.
 * Rejects absolute URLs, protocol-relative URLs, or anything that could leave the origin.
 */
export function resolvePinnedUrl(
  pinnedOrigin: string,
  relativePath: string,
  opts: OriginOptions = {},
): string {
  const normalizedOrigin = normalizeOrigin(pinnedOrigin, opts);

  if (
    !relativePath ||
    !relativePath.startsWith("/") ||
    relativePath.startsWith("//") ||
    /[\r\n\s]/.test(relativePath)
  ) {
    throw new Error("Percorso API non valido o fuori origine");
  }

  if (/^[a-z][a-z0-9+.-]*:/i.test(relativePath)) {
    throw new Error("URL assoluto non consentito");
  }

  return `${normalizedOrigin}${relativePath}`;
}

export function isSameOriginAndDevice(
  a: { origin: string; deviceId: string },
  b: { origin: string; deviceId: string },
): boolean {
  return a.origin === b.origin && a.deviceId === b.deviceId;
}

export function formatOriginHost(origin: string): string {
  return origin.replace(/^https?:\/\//i, "");
}
