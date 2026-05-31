type RedactableScalar = string | number | boolean | null;
type RedactableValue = RedactableScalar | RedactableScalar[] | undefined;
export declare function redactDetails(details: Record<string, RedactableValue>): Record<string, RedactableScalar | RedactableScalar[]>;
export {};
//# sourceMappingURL=redact-details.d.mts.map