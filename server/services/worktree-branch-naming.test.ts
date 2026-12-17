import { expect, spyOn, test } from "bun:test";
import * as agent from "../lib/agent";
import { ProviderInvalidStateError } from "../lib/agent/error-handling";
import {
	generateWorkflowBranchName,
	generateWorktreeBranchName,
	requestWorkflowBranchCandidate,
	requestWorktreeBranchSlug,
	workflowBranchNamingGuide,
} from "./worktree-branch-naming";

const actor = { userId: "naming-tester", isAdmin: false };

test("工作流命名给推理留出预算，普通工作树保留原请求策略", async () => {
	const summary = spyOn(agent, "summaryGenerate").mockImplementation(
		async (_text, _prompt, _track, _signal, _delta, _model, limit) => {
			if (limit === 64) throw new ProviderInvalidStateError("max_tokens", "Response truncated");
			return { text: "repair-branch-naming" };
		},
	);
	try {
		const signal = new AbortController().signal;
		const guide = { prefixes: [], examples: [] };
		await expect(
			generateWorktreeBranchName(
				(active) => requestWorktreeBranchSlug(actor, "source", "修复分支命名", active),
				signal,
				{ seed: "1234567890" },
			),
		).rejects.toMatchObject({ code: "WORKTREE_NAME_GENERATION_FAILED", reason: "truncated" });
		expect(
			await generateWorkflowBranchName(
				(active) =>
					requestWorkflowBranchCandidate(actor, "source", "修复分支命名", active, undefined, guide),
				guide,
				signal,
			),
		).toBe("repair-branch-naming");
		expect(summary.mock.calls.map((args) => args[6])).toEqual([64, 4096]);
		expect(
			await generateWorktreeBranchName(async () => "Legacy-Name", signal, { seed: "1234567890" }),
		).toBe("nf/legacy-name-1234567890");
	} finally {
		summary.mockRestore();
	}
});

test("截断的合法前缀不会被使用，超时取消模型并保留原因", async () => {
	const summary = spyOn(agent, "summaryGenerate").mockResolvedValue({
		text: "valid-prefix",
		outputTruncated: true,
	});
	try {
		const signal = new AbortController().signal;
		const guide = { prefixes: [], examples: [] };
		const result: unknown = await generateWorkflowBranchName(
			(nameSignal) =>
				requestWorkflowBranchCandidate(actor, "source", "验证截断", nameSignal, undefined, guide),
			guide,
			signal,
		).catch((error: unknown) => error);
		expect(result).toMatchObject({ reason: "truncated" });
		let namingSignal: AbortSignal | undefined;
		const timeout: unknown = await generateWorktreeBranchName(
			(active) => {
				namingSignal = active;
				return new Promise<string>(() => {});
			},
			signal,
			{ timeoutMs: 10, background: true },
		).catch((error: unknown) => error);
		expect(timeout).toMatchObject({ reason: "timeout" });
		expect(namingSignal?.aborted).toBe(true);
	} finally {
		summary.mockRestore();
	}
});

test("分支命名段落中的明确格式优先，普通正文和旧自动分支不影响规则", () => {
	const guide = workflowBranchNamingGuide({
		documents: [
			"## 使用示例\n`not-policy/<task>`\n## 分支命名规范\n- 新功能 `feature/<任务>`\n- 修复 `bugfix/*`\n## 其它\n`ignored/<task>`",
			"## Branch naming\n- `fallback/`",
		],
		examples: ["feature/history", "feat/other", "fix/bug", "nf/old-task-123", "team/old-task"],
	});
	expect(guide).toEqual({ prefixes: ["feature/", "bugfix/"], examples: ["feature/history"] });
});

test("按足够明确的已有分支推断前缀，混杂或无可信样例时用短名", () => {
	const guideFor = (examples: string[]) => workflowBranchNamingGuide({ documents: [], examples });
	expect(
		guideFor(["main", "HEAD", "nf/old-task", "team/old-task", "feat/panel", "fix/lint"]),
	).toEqual({ prefixes: ["feat/", "fix/"], examples: ["feat/panel", "fix/lint"] });
	expect(guideFor(["feature-panel", "bugfix-data"]).prefixes).toEqual(["feature-", "bugfix-"]);
	expect(guideFor(["feature-panel", "fix/data"]).prefixes).toEqual([]);
	expect(guideFor(["main", "nf/old-task", "team/old-task"]).prefixes).toEqual([]);
});

test("工作流只接受符合前缀约定及 Git 格式的单一输出", async () => {
	const signal = new AbortController().signal;
	const guide = workflowBranchNamingGuide({
		documents: [],
		examples: ["feature/panel", "fix/error"],
	});
	expect(await generateWorkflowBranchName(async () => "fix/chat-panel", guide, signal)).toBe(
		"fix/chat-panel",
	);
	for (const result of [
		"nf/chat-panel",
		"fix/../chat-panel",
		"fix/chat-panel\nfeature/another",
		"chat-panel",
	]) {
		await expect(
			generateWorkflowBranchName(async () => result, guide, signal),
		).rejects.toMatchObject({ reason: "invalid" });
	}
});
