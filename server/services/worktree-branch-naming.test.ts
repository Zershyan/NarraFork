import { expect, spyOn, test } from "bun:test";
import * as agent from "../lib/agent";
import { ProviderInvalidStateError } from "../lib/agent/error-handling";
import { generateWorktreeBranchName, requestWorktreeBranchSlug } from "./worktree-branch-naming";

const actor = { userId: "naming-tester", isAdmin: false };

test("工作流命名给推理留出预算，普通工作树保留原请求策略", async () => {
	const summary = spyOn(agent, "summaryGenerate").mockImplementation(
		async (_text, _prompt, _track, _signal, _delta, _model, limit) => {
			if (limit === 64) throw new ProviderInvalidStateError("max_tokens", "Response truncated");
			return { text: "repair-branch-naming" };
		},
	);
	try {
		const name = (workflow: boolean) =>
			generateWorktreeBranchName(
				(signal) =>
					requestWorktreeBranchSlug(actor, "source", "修复分支命名", signal, { workflow }),
				new AbortController().signal,
				{ seed: "1234567890" },
			);
		const truncated: unknown = await name(false).catch((error: unknown) => error);
		expect(truncated).toMatchObject({
			code: "WORKTREE_NAME_GENERATION_FAILED",
			reason: "truncated",
		});
		expect(await name(true)).toBe("nf/repair-branch-naming-1234567890");
		expect(summary.mock.calls.map((args) => args[6])).toEqual([64, 4096]);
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
		const result: unknown = await generateWorktreeBranchName(
			(nameSignal) =>
				requestWorktreeBranchSlug(actor, "source", "验证截断", nameSignal, { workflow: true }),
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
