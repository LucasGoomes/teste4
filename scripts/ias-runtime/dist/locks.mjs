// Re-export locks from ias-shared (canonical source).
// This shim exists so runtime consumers (control-plane-worker-http.mts)
// continue to import from "./locks.mjs" without changes.
export { acquireRepoLock, releaseRepoLock, resolveGitDir } from "../../ias-shared/dist/locks.mjs";
//# sourceMappingURL=locks.mjs.map
