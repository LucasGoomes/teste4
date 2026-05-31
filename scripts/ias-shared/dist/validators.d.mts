/**
 * Validator taxonomy — deterministic rule evaluation for the IAS framework.
 *
 * Validators observe execution context and produce feedback envelopes.
 * They never mutate repository state directly or call LLMs. The four kinds
 * describe the failure domain; explicit plan fields (`required`, `blocking`)
 * decide whether a failing result gates the session.
 *
 * This module is the canonical source for the validator taxonomy.
 */
import type { RepoCapabilityState } from "./capability-states.mts";
export type ValidatorKind = "hard_stop" | "repairable" | "policy" | "evidence";
export type ValidatorPhase = "pre-run" | "per-change" | "pre-complete" | "post-repair";
export type ValidatorStatus = "pass" | "fail" | "skipped";
export type ValidatorSuggestedAction = "retry" | "repair" | "request_input" | "request_approval" | "escalate" | "gate";
export interface ValidatorStructuredFeedback {
    phase?: ValidatorPhase | string;
    command?: string;
    cwd?: string;
    exitCode?: number | null;
    stdoutTail?: string;
    stderrTail?: string;
    files?: string[];
    ruleIds?: string[];
    missingEvidenceKeys?: string[];
    missingValidatorIds?: string[];
    failedValidatorIds?: string[];
    skippedValidatorIds?: string[];
    staleValidatorIds?: string[];
    typecheckErrors?: string[];
    skipReason?: string;
    retryable?: boolean;
    suggestedAction?: ValidatorSuggestedAction;
    jobKind?: string;
    sessionId?: string;
    runId?: string;
    runRef?: string;
    [key: string]: unknown;
}
export interface ValidatorRepairAttempt {
    attempt: number;
    startedAt: number;
    completedAt: number | null;
    outcome: "repaired" | "failed" | "no_change" | "skipped";
    summary?: string;
}
export interface RuntimeValidatorPlanEntry {
    validatorId: string;
    kind: ValidatorKind;
    phases?: ValidatorPhase[];
    required?: boolean;
    blocking?: boolean;
    sourceLayer?: "enterprise" | "team" | "repo";
    sourceProfileId?: string;
    policyRuleIds?: string[];
    minConfig?: Record<string, string | number | boolean | null>;
    command?: string;
    plannedAt?: number;
}
export declare const DEFAULT_RUNTIME_VALIDATOR_PLAN: ReadonlyArray<Pick<RuntimeValidatorPlanEntry, "validatorId" | "kind" | "required" | "blocking">>;
export interface ValidatorCommandRequest {
    command: string;
    cwd: string;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
}
export interface ValidatorCommandResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    error?: string;
    timedOut?: boolean;
}
export type ValidatorCommandRunner = (request: ValidatorCommandRequest) => Promise<ValidatorCommandResult>;
export declare function optionalPlanBoolean(value: unknown, defaultValue: boolean): boolean;
export declare function buildRuntimeValidatorPlan(args: {
    effectivePolicySnapshot?: {
        validatorBaselines?: unknown[];
    } | null;
    plannedAt: number;
    defaultPlan?: ReadonlyArray<Pick<RuntimeValidatorPlanEntry, "validatorId" | "kind" | "required" | "blocking">>;
}): RuntimeValidatorPlanEntry[];
interface ValidatorFeedbackBase {
    kind: ValidatorKind;
    validatorId: string;
    passed: boolean;
    message: string;
    status?: ValidatorStatus;
    phase?: ValidatorPhase;
    required?: boolean;
    blocking?: boolean;
    structuredFeedback?: ValidatorStructuredFeedback;
    repairAttempts?: ValidatorRepairAttempt[];
    invokedAt?: number;
    completedAt?: number;
    policyRuleIds?: string[];
}
export type ValidatorFeedback = (ValidatorFeedbackBase & {
    kind: "hard_stop";
    blockReason?: string;
}) | (ValidatorFeedbackBase & {
    kind: "repairable";
    repairHint?: string;
}) | (ValidatorFeedbackBase & {
    kind: "policy";
}) | (ValidatorFeedbackBase & {
    kind: "evidence";
    evidenceRef?: string;
});
export interface ValidatorContext {
    repoRoot: string;
    jobKind?: string;
    sessionId?: string;
    runId?: string;
    runRef?: string;
    phase?: ValidatorPhase;
    required?: boolean;
    blocking?: boolean;
    capabilityState?: RepoCapabilityState;
    validatorPlan?: RuntimeValidatorPlanEntry[];
    validatorResults?: ValidatorFeedback[];
    validatorCommands?: Partial<Record<"tests-pass" | "typecheck-pass", string>>;
    commandRunner?: ValidatorCommandRunner;
    commandTimeoutMs?: number;
    commandEnv?: NodeJS.ProcessEnv;
    now?: () => number;
}
export interface ValidatorDefinition {
    id: string;
    name: string;
    kind: ValidatorKind;
    description: string;
    evaluate: (context: ValidatorContext) => ValidatorFeedback | Promise<ValidatorFeedback>;
}
export interface ValidatorRegistry {
    register(validator: ValidatorDefinition): void;
    evaluate(context: ValidatorContext): Promise<ValidatorFeedback[]>;
    getById(id: string): ValidatorDefinition | undefined;
    list(): ValidatorDefinition[];
}
export declare function createValidatorRegistry(): ValidatorRegistry;
/** True when the feedback is a failure that should gate the session. */
export declare function isBlockingFailure(feedback: ValidatorFeedback): boolean;
/** Filter feedback to all explicit or kind-derived blocking failures. */
export declare function getBlockingFailures(feedback: ValidatorFeedback[]): ValidatorFeedback[];
/** True when any feedback in the set is a blocking failure. */
export declare function hasBlockingFailure(feedback: ValidatorFeedback[]): boolean;
/** Filter feedback to only hard-stop failures. */
export declare function getHardStops(feedback: ValidatorFeedback[]): ValidatorFeedback[];
/** Filter feedback to only repairable failures. */
export declare function getRepairableFailures(feedback: ValidatorFeedback[]): ValidatorFeedback[];
export declare const testsPassValidator: ValidatorDefinition;
export declare const typecheckPassValidator: ValidatorDefinition;
export declare const requiredChecksRanValidator: ValidatorDefinition;
export declare const DEFAULT_VALIDATORS: readonly ValidatorDefinition[];
export declare function registerDefaultValidators(registry: ValidatorRegistry): ValidatorRegistry;
export declare function createDefaultValidatorRegistry(): ValidatorRegistry;
export {};
//# sourceMappingURL=validators.d.mts.map