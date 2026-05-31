/**
 * Checkpoint assumption validator — wraps the existing validateCheckpointsForRunDir()
 * logic as a formal repairable validator in the validator taxonomy.
 *
 * The underlying implementation in checkpoints.mts is unchanged; this module
 * provides the ValidatorDefinition interface for the validator registry.
 */
import { validateCheckpointsForRunDir } from "./checkpoints.mjs";
export const checkpointAssumptionValidator = {
    id: "checkpoint_assumptions",
    name: "Checkpoint Assumption Validator",
    kind: "repairable",
    description: "Blocks when high-impact assumptions are pending review",
    async evaluate(context) {
        // The existing checkpoint validation requires a run directory.
        // We derive it from repoRoot; if no run dir is found, pass.
        const runDir = context.repoRoot;
        const result = await validateCheckpointsForRunDir(runDir, {
            blockOnHighImpact: true,
        });
        if (!result.valid) {
            return {
                validatorId: "checkpoint_assumptions",
                kind: "repairable",
                passed: false,
                message: result.message,
                // Invariant: valid===false only when highImpact.length > 0 (see checkpoints.mts)
                repairHint: `Review and resolve ${result.highImpactIds.length} high/critical impact assumption(s): ${result.highImpactIds.join(", ")}`,
            };
        }
        return {
            validatorId: "checkpoint_assumptions",
            kind: "repairable",
            passed: true,
            message: result.message,
        };
    },
};
//# sourceMappingURL=checkpoint-validator.mjs.map
