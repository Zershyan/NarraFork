import { describe, expect, test } from "bun:test";
import { WORKFLOW_LIMITS, type WorkflowEdge, type WorkflowNode } from "@shared/workflow";
import {
	filterWorkflowPrompts,
	parseWorkflowView,
	readWorkflowLayout,
	rememberWorkflowLayout,
	type WorkflowLayout,
	workflowCloneDrafts,
	workflowCloneSources,
	workflowCreateFields,
	workflowDirections,
	workflowDirectoryMatches,
	workflowGitUrlLooksValid,
	workflowNavigationBatches,
	workflowPairVersion,
	workflowPosition,
	workflowPromptChoices,
	workflowRequestId,
	workflowSplitBounds,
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

	test("分屏布局按用户、工作流和会话隔离，恢复两轴比例和顺序", () => {
		const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
		const storage = new Map<string, string>();
		Object.defineProperty(globalThis, "localStorage", {
			configurable: true,
			value: {
				getItem: (key: string) => storage.get(key) ?? null,
				setItem: (key: string, value: string) => storage.set(key, value),
			},
		});
		try {
			const graph = readWorkflowLayout("user", "root", "root");
			expect(graph).toEqual({
				view: "graph",
				split: {
					axis: "columns",
					columns: { ratio: 0.5, swapped: false },
					rows: { ratio: 0.5, swapped: false },
				},
			});
			storage.set('narrafork_workflow_view:["user","root"]', "split");
			expect(readWorkflowLayout("user", "root", "root")).toEqual({ ...graph, view: "split" });
			const child: WorkflowLayout = { ...graph, view: "session" };
			expect(readWorkflowLayout("user", "root", "child")).toEqual(child);
			expect(readWorkflowLayout("user", "root", "child", "split")).toEqual({
				...child,
				view: "split",
			});
			const layout: WorkflowLayout = {
				view: "split",
				split: {
					axis: "rows",
					columns: { ratio: 0.62, swapped: false },
					rows: { ratio: 0.33, swapped: true },
				},
			};
			rememberWorkflowLayout("user", "root", "child", layout);
			expect(readWorkflowLayout("user", "root", "child")).toEqual(layout);
			expect(readWorkflowLayout("user", "root", "other-child")).toEqual(child);
			expect(readWorkflowLayout("other", "root", "child")).toEqual(child);
			expect(readWorkflowLayout("user", "other-root", "child")).toEqual(child);
			rememberWorkflowLayout("user", "root", "root", graph);
			expect(readWorkflowLayout("user", "root", "root")).toEqual(graph);
			const childKey = 'narrafork_workflow_layout:["user","root","child"]';
			storage.set(
				childKey,
				'{"view":"invalid","split":{"axis":"bad","rows":{"ratio":-1,"swapped":"true"}}}',
			);
			expect(readWorkflowLayout("user", "root", "child")).toEqual(child);
			storage.set(childKey, "{");
			expect(readWorkflowLayout("user", "root", "child")).toEqual(child);
			expect(parseWorkflowView(["graph"])).toBeUndefined();
			for (const view of ["graph", "session", "split"] as const)
				expect(parseWorkflowView(view)).toBe(view);
		} finally {
			if (original) Object.defineProperty(globalThis, "localStorage", original);
			else Reflect.deleteProperty(globalThis, "localStorage");
		}
	});

	test("分隔线按当前轴的可用空间限位，不因窄屏将面板压到零", () => {
		expect(workflowSplitBounds("columns", 1024)).toEqual({ min: 0.25, max: 0.75 });
		expect(workflowSplitBounds("rows", 720)).toEqual({ min: 0.25, max: 0.75 });
		expect(workflowSplitBounds("columns", 300)).toEqual({ min: 0.4, max: 0.6 });
		expect(workflowSplitBounds("rows", 0)).toEqual({ min: 0.15, max: 0.85 });
	});
});

function connectionMember(id: string, override: Partial<WorkflowNode> = {}): WorkflowNode {
	return {
		id,
		title: id,
		branch: id,
		role: "worktree",
		model: "",
		status: "idle",
		available: true,
		canRename: true,
		x: 0,
		y: 0,
		...override,
	};
}

function direction(
	fromId: string,
	toId: string,
	prompt: string,
	typeId: string | null = null,
): WorkflowEdge {
	return { id: `${fromId}:${toId}`, fromId, toId, prompt, typeId, revision: 1 };
}

test("已有提示词按内容、会话和类型搜索，同名会话可区分，不包含无效来源", () => {
	const original = "完成检查后发送。\n请附上变更摘要。";
	const catalog = {
		nodes: [
			connectionMember("a", { title: "审核", branch: "stage" }),
			connectionMember("b", { title: "审核", branch: "test" }),
			connectionMember("u", { available: false }),
			connectionMember("r", { status: "archived" }),
		],
		types: [{ id: "result", name: "Result" }],
		edges: [
			direction("a", "b", original, "result"),
			direction("b", "a", " \n"),
			direction("a", "u", "hidden"),
			direction("b", "r", "hidden"),
			direction("a", "missing", "hidden"),
		],
	};
	const choices = workflowPromptChoices(catalog, "无类型");
	expect(choices).toHaveLength(1);
	expect(filterWorkflowPrompts(choices, "ＴＥＳＴ result 变更摘要")).toEqual(choices);
	expect(filterWorkflowPrompts(choices, "hidden")).toEqual([]);
	expect(choices[0]).toMatchObject({ from: "审核 · stage", to: "审核 · test", prompt: original });
	expect(workflowCloneSources(catalog)).toMatchObject([
		{ pair: ["a", "b"], first: "审核 · stage", second: "审核 · test" },
	]);
});

test("克隆将源的每个方向映射到按 A、B 顺序选择的目标，且不修改源", () => {
	const outgoing = direction("a", "b", "第一行\n第二行", "done");
	const incoming = direction("b", "a", "回复");
	const old = direction("d", "c", "已有方向", "old");
	const edges = [outgoing, incoming, old];
	const catalog = { nodes: ["a", "b", "c", "d"].map((id) => connectionMember(id)), edges };
	expect(workflowCloneSources(catalog).map(({ pair }) => pair)).toEqual([
		["a", "b"],
		["c", "d"],
	]);
	const cloned = workflowCloneDrafts(edges, ["a", "b"], ["d", "c"]);
	expect(cloned).toEqual([
		{ kind: "overwrite", draft: { enabled: true, typeId: "done", prompt: "第一行\n第二行" } },
		{ kind: "add", draft: { enabled: true, typeId: null, prompt: "回复" } },
	]);
	if (!cloned) throw new Error("缺少克隆草稿");
	expect(workflowDirections({ id: "d" }, { id: "c" }, [cloned[0].draft, cloned[1].draft])).toEqual([
		{ fromId: "d", toId: "c", typeId: "done", prompt: "第一行\n第二行" },
		{ fromId: "c", toId: "d", typeId: null, prompt: "回复" },
	]);
	expect(outgoing).toEqual(direction("a", "b", "第一行\n第二行", "done"));
});

test("仅克隆源存在的方向，保留目标反向，并拒绝原会话对及空来源", () => {
	const source = direction("b", "a", "从源 B 发给源 A", "done");
	const existing = direction("a", "c", "保留目标 A 发出的规则", "keep");
	const edges = [source, existing];
	expect(workflowCloneDrafts(edges, ["a", "b"], ["a", "c"])).toEqual([
		{ kind: "keep", draft: { enabled: true, typeId: "keep", prompt: existing.prompt } },
		{ kind: "add", draft: { enabled: true, typeId: "done", prompt: source.prompt } },
	]);
	expect(workflowCloneDrafts(edges, ["a", "b"], ["a", "d"])?.[0].kind).toBe("empty");
	expect(workflowCloneDrafts(edges, ["a", "b"], ["b", "a"])).toBeNull();
	expect(workflowCloneDrafts(edges, ["a", "b"], ["c", "c"])).toBeNull();
	expect(workflowCloneDrafts(edges, ["b", "c"], ["a", "b"])).toBeNull();
});
