function collapseToSingleLine(text) {
    return String(text ?? "")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .join(" ");
}
function replaceFirstLine(text, matcher, replacementLine) {
    const lines = String(text ?? "").split(/\r?\n/);
    const idx = lines.findIndex((l) => matcher.test(l));
    if (idx === -1)
        return String(text ?? "");
    lines[idx] = replacementLine;
    return lines.join("\n");
}
function upsertBulletsInMarkdownSection(args) {
    const lines = String(args.markdown ?? "").split(/\r?\n/);
    const headerIdx = lines.findIndex((l) => args.headerRe.test(l.trim()));
    if (headerIdx === -1)
        return args.markdown;
    let endIdx = lines.length;
    for (let i = headerIdx + 1; i < lines.length; i++) {
        if (/^##\s+/.test(lines[i].trim())) {
            endIdx = i;
            break;
        }
    }
    const section = lines.slice(headerIdx + 1, endIdx);
    const hasNonTodoBullet = section.some((l) => {
        const t = l.trim();
        if (!t.startsWith("- "))
            return false;
        const body = t.slice(2).trim();
        return body !== "" && body !== "TODO" && !body.startsWith("TODO ");
    });
    if (hasNonTodoBullet && !args.force)
        return args.markdown;
    const toInsert = args.bullets.map((b) => `- ${b}`);
    if (toInsert.length === 0)
        return args.markdown;
    const outSection = [...section];
    const todoIdx = outSection.findIndex((l) => l.trim() === "- TODO");
    if (todoIdx !== -1 && (args.replaceTodoOnly || !hasNonTodoBullet)) {
        outSection.splice(todoIdx, 1, ...toInsert);
    }
    else {
        let insertAt = 0;
        while (insertAt < outSection.length && outSection[insertAt].trim() === "")
            insertAt++;
        outSection.splice(insertAt, 0, ...toInsert, "");
    }
    return [...lines.slice(0, headerIdx + 1), ...outSection, ...lines.slice(endIdx)].join("\n");
}
function upsertInputsMarkdown(markdown, inputs, force) {
    return upsertBulletsInMarkdownSection({
        markdown,
        headerRe: /^##\s+External links\s*$/i,
        bullets: inputs,
        force,
        replaceTodoOnly: true,
    });
}
export function applyInitRepoContextMarkdown(args) {
    const goalLine = collapseToSingleLine(args.baseGoal);
    const baseGoalMarkdown = replaceFirstLine(args.baseGoalMarkdown, /^TODO\s*$/m, goalLine);
    let pc = String(args.projectContextMarkdown ?? "");
    pc = replaceFirstLine(pc, /^- production:\s.*$/m, `- production: ${args.production ? "true" : "false"}`);
    pc = replaceFirstLine(pc, /^- engagement_type:\s.*$/m, `- engagement_type: ${args.engagementType}`);
    pc = replaceFirstLine(pc, /^- sensitive_data:\s.*$/m, `- sensitive_data: ${args.sensitiveData}`);
    if (args.production) {
        pc = replaceFirstLine(pc, /^- deployed_version_ref:\s.*$/m, `- deployed_version_ref: ${args.deployedVersionRef}`);
    }
    pc = upsertBulletsInMarkdownSection({
        markdown: pc,
        headerRe: /^##\s+Non-negotiable constraints\s*\(hard constraints\)\s*$/i,
        bullets: args.hardConstraints,
        force: args.force,
        replaceTodoOnly: true,
    });
    let inputsMarkdown = args.inputsMarkdown;
    if (inputsMarkdown && args.inputs.length > 0) {
        inputsMarkdown = upsertInputsMarkdown(inputsMarkdown, args.inputs, args.force);
    }
    return { baseGoalMarkdown, projectContextMarkdown: pc, inputsMarkdown };
}
//# sourceMappingURL=repo-context-init.mjs.map
