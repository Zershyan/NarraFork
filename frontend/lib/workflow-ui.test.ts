import { describe, expect, test } from "bun:test";
import { WORKFLOW_LIMITS, type WorkflowEdge } from "@shared/workflow";
import {
	readWorkflowView,
	workflowCreateFields,
	workflowDirections,
	workflowDirectoryMatches,
	workflowGitUrlLooksValid,
	workflowNavigationBatches,
	workflowPairVersion,
	workflowPosition,
	workflowRequestId,
	workflowViewSearchValue,
} from "./workflow-ui";

describe("workflow UI contract", () => {
	test("accepts an empty directory only to clone and requires an existing Git root otherwise", () => {
		for (const state of [
			"empty",
			"repository",
			"not_repository",
			"not_directory",
			"unsupported",
			undefined,
		] as const) {
			expect(workflowDirectoryMatches(state, "  ")).toBe(state === "repository");
			expect(workflowDirectoryMatches(state, "https://git.example/branch.git")).toBe(
				state === "empty",
			);
		}
		expect(workflowCreateFields({ cwd: " /work ", gitUrl: "  ", startInPlanMode: false })).toEqual({
			cwd: "/work",
			startInPlanMode: false,
		});
	});

	test("gives immediate feedback for Git addresses the service does not accept", () => {
		for (const value of [
			"",
			"https://git.example/project.git",
			"ssh://git@git.example/project.git",
			"git@git.example:org/project.git",
		])
			expect(workflowGitUrlLooksValid(value)).toBe(true);
		for (const value of [
			"C:/repo",
			"https://git.example",
			"http://git.example/project.git",
			"https://user:password@git.example/project.git",
		])
			expect(workflowGitUrlLooksValid(value)).toBe(false);
	});

	test("reuses a request id for the same submission, but not after the payload changes", () => {
		const ref = { current: null };
		const first = workflowRequestId(ref, { cwd: "C:/work" });
		expect(first).toMatch(/^[a-f0-9]{32}$/);
		expect(workflowRequestId(ref, { cwd: "C:/work" })).toBe(first);
		expect(workflowRequestId(ref, { cwd: "C:/work/other" })).not.toBe(first);
	});

	test("keeps the two edge directions independent and sends only enabled drafts", () => {
		const edge: WorkflowEdge = {
			id: "b-to-a",
			fromId: "b",
			toId: "a",
			typeId: null,
			prompt: "reply",
			revision: 3,
		};
		const before = workflowPairVersion([edge], "a", "b");
		expect(workflowPairVersion([{ ...edge, revision: 4 }], "a", "b")).not.toBe(before);
		expect(workflowPairVersion([edge, { ...edge, fromId: "c" }], "a", "b")).toBe(before);
		expect(
			workflowDirections({ id: "a" }, { id: "b" }, [
				{ enabled: false, typeId: "finished", prompt: "ignored" },
				{ enabled: true, typeId: null, prompt: " reply " },
			]),
		).toEqual([{ fromId: "b", toId: "a", typeId: null, prompt: "reply" }]);
	});

	test("bounds navigation batches and clamps persisted positions", () => {
		const ids = Array.from({ length: WORKFLOW_LIMITS.navigationRoots * 2 + 1 }, (_, i) =>
			String(i),
		);
		const batches = workflowNavigationBatches([ids[0], ...ids.reverse()]);
		expect(batches.map((batch) => batch.length)).toEqual([64, 64, 1]);
		expect(new Set(batches.flat()).size).toBe(ids.length);
		expect(workflowPosition({ x: -2_000_000, y: 4.7 })).toEqual({
			x: -WORKFLOW_LIMITS.coordinate,
			y: 5,
		});
	});

	test("默认打开流图，显式选择的视图可以恢复", () => {
		expect(readWorkflowView(undefined)).toBe("graph");
		expect(readWorkflowView(["session"])).toBe("graph");
		for (const view of ["graph", "session", "split"] as const) {
			expect(readWorkflowView(view)).toBe(view);
			expect(readWorkflowView(workflowViewSearchValue(view))).toBe(view);
		}
	});
});
