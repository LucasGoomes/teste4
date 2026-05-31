export declare function isGitBashDriveAbsolutePath(value: string): boolean;
export declare function gitBashDrivePathToWindowsPath(value: string): string | null;
export declare function resolveUserPathForHost(value: string | null | undefined, options?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
}): string;
//# sourceMappingURL=path-compat.d.mts.map