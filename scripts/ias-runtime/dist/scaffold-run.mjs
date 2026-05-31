import fs from "node:fs/promises";
import path from "node:path";
function validateRunRef(runRef) {
    const normalized = String(runRef ?? "").trim();
    if (!normalized)
        throw new Error("Invalid run ref: empty");
    if (normalized.includes(".."))
        throw new Error("Invalid run ref: path traversal detected");
    if (normalized.includes("/") || normalized.includes("\\"))
        throw new Error("Invalid run ref: path separators are not allowed");
    return normalized;
}
export async function scaffoldRun(repoDir, runRef, requirements) {
    const safeRunRef = validateRunRef(runRef);
    const runsRoot = path.resolve(repoDir, "docs", "ias", "runs");
    const runDir = path.resolve(runsRoot, safeRunRef);
    if (!runDir.startsWith(`${runsRoot}${path.sep}`) && runDir !== runsRoot) {
        throw new Error("Invalid run ref: path traversal detected");
    }
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, "requirements.md"), String(requirements ?? ""), "utf8");
    await fs.writeFile(path.join(runDir, "run-state.md"), "# Run State\n\nStatus: pending\n", "utf8");
    return runDir;
}
//# sourceMappingURL=scaffold-run.mjs.map
