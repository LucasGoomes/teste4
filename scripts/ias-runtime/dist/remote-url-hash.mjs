import crypto from "node:crypto";
function canonicalizeKnownHosts(host) {
    const h = String(host ?? "").trim().toLowerCase();
    if (!h)
        return "";
    // Treat common GitHub host variants/SSH aliases as the same identity.
    // Examples:
    // - github.com
    // - ssh.github.com
    // - github.com-niklas (SSH config alias)
    if (h === "ssh.github.com")
        return "github.com";
    if (h === "github.com")
        return "github.com";
    if (h.startsWith("github.com-"))
        return "github.com";
    if (h.endsWith("-github.com"))
        return "github.com";
    if (h.endsWith(".github.com"))
        return "github.com";
    return h;
}
function normalizeRepoIdentityFromRemoteUrl(remoteUrl) {
    const raw = String(remoteUrl ?? "").trim();
    if (!raw)
        return "";
    // SCP-style SSH: git@github.com:owner/repo.git
    const scp = raw.match(/^(?<user>[^@]+)@(?<host>[^:]+):(?<path>.+)$/);
    if (scp?.groups?.host && scp.groups.path) {
        const host = canonicalizeKnownHosts(scp.groups.host);
        const p = String(scp.groups.path).replace(/^\/+/, "").replace(/\.git$/i, "");
        const parts = p.split("/").filter(Boolean);
        if (parts.length >= 2)
            return `${host}/${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
        return `${host}/${p.toLowerCase()}`;
    }
    const asUrl = (() => {
        try {
            if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw))
                return new URL(raw);
            if (raw.includes("/") && !raw.includes(" "))
                return new URL(`https://${raw}`);
            return null;
        }
        catch {
            return null;
        }
    })();
    if (asUrl) {
        const host = canonicalizeKnownHosts(asUrl.host);
        const p = asUrl.pathname.replace(/^\/+/, "").replace(/\.git$/i, "");
        const parts = p.split("/").filter(Boolean);
        if (parts.length >= 2)
            return `${host}/${parts[0].toLowerCase()}/${parts[1].toLowerCase()}`;
        if (p)
            return `${host}/${p.toLowerCase()}`;
        return host;
    }
    return raw.toLowerCase();
}
export function remoteUrlHashFromRemoteUrl(remoteUrl) {
    const identity = normalizeRepoIdentityFromRemoteUrl(remoteUrl);
    return crypto.createHash("sha256").update(identity).digest("hex");
}
//# sourceMappingURL=remote-url-hash.mjs.map
