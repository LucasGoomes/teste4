export function capabilityBoolean(capabilities, key, defaultValue) {
    const value = capabilities && typeof capabilities === "object" ? capabilities[key] : undefined;
    if (value === undefined)
        return defaultValue;
    if (typeof value !== "boolean")
        throw new Error(`capabilities.${key} must be a boolean`);
    return value;
}
//# sourceMappingURL=control-plane-capabilities.mjs.map