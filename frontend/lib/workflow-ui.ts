import {
	WORKFLOW_LIMITS,
	type WorkflowCreateInput,
	type WorkflowDirectoryState,
	type WorkflowEdge,
	type WorkflowEdgeInput,
	type WorkflowGraph,
	type WorkflowNode,
} from "@shared/workflow";

export type WorkflowView = "graph" | "session" | "split";
export type WorkflowSplitAxis = "columns" | "rows";
type SplitTrack = { ratio: number; swapped: boolean };
export type WorkflowSplitLayout = {
	axis: WorkflowSplitAxis;
	columns: SplitTrack;
	rows: SplitTrack;
};
export type WorkflowLayout = { view: WorkflowView; split: WorkflowSplitLayout };

const defaultTrack: Readonly<SplitTrack> = { ratio: 0.5, swapped: false };
const minRatio = 0.15;
const preferredPaneSize = { columns: 256, rows: 180 };
export const WORKFLOW_SPLIT_GUTTER = 8;

export function parseWorkflowView(value: unknown): WorkflowView | undefined {
	if (value === "graph" || value === "session" || value === "split") return value;
}

export function workflowSplitBounds(axis: WorkflowSplitAxis, span: number) {
	const min =
		span > 0 ? Math.max(minRatio, Math.min(0.4, preferredPaneSize[axis] / span)) : minRatio;
	return { min, max: 1 - min };
}

function readSplitTrack(value: unknown): SplitTrack {
	if (!value || typeof value !== "object") return { ...defaultTrack };
	const { ratio, swapped } = value as Partial<SplitTrack>;
	return {
		ratio:
			typeof ratio === "number" && ratio >= minRatio && ratio <= 1 - minRatio
				? ratio
				: defaultTrack.ratio,
		swapped: swapped === true,
	};
}

function workflowLayoutStorageKey(userId: string, rootId: string, narratorId: string) {
	return `narrafork_workflow_layout:${JSON.stringify([userId, rootId, narratorId])}`;
}

export function readWorkflowLayout(
	userId?: string,
	rootId?: string,
	narratorId?: string,
	defaultView: WorkflowView = rootId && narratorId && rootId !== narratorId ? "session" : "graph",
): WorkflowLayout {
	const fallback: WorkflowLayout = {
		view: defaultView,
		split: { axis: "columns", columns: { ...defaultTrack }, rows: { ...defaultTrack } },
	};
	if (!userId || !rootId || !narratorId) return fallback;
	try {
		const cached = localStorage.getItem(workflowLayoutStorageKey(userId, rootId, narratorId));
		if (cached === null && narratorId === rootId) {
			const legacy = localStorage.getItem(
				`narrafork_workflow_view:${JSON.stringify([userId, rootId])}`,
			);
			return { ...fallback, view: parseWorkflowView(legacy) ?? fallback.view };
		}
		const layout = cached === null ? null : (JSON.parse(cached) as Partial<WorkflowLayout> | null);
		return {
			view: parseWorkflowView(layout?.view) ?? fallback.view,
			split: {
				axis: layout?.split?.axis === "rows" ? "rows" : "columns",
				columns: readSplitTrack(layout?.split?.columns),
				rows: readSplitTrack(layout?.split?.rows),
			},
		};
	} catch {
		return fallback;
	}
}

export function rememberWorkflowLayout(
	userId: string,
	rootId: string,
	narratorId: string,
	layout: WorkflowLayout,
): void {
	try {
		localStorage.setItem(
			workflowLayoutStorageKey(userId, rootId, narratorId),
			JSON.stringify(layout),
		);
	} catch {
		// 缓存不可写时，仍更新本次打开的界面。
	}
}

export function workflowDirectoryMatches(
	state: WorkflowDirectoryState | undefined,
	gitUrl: string,
): boolean {
	return state === (gitUrl.trim() ? "empty" : "repository");
}

// 仅用于及时提示输入错误，真正的传输与仓库校验仍由服务端完成。
export function workflowGitUrlLooksValid(raw: string): boolean {
	const value = raw.trim();
	if (!value) return true;
	if (/^[a-zA-Z0-9._-]+@[a-zA-Z0-9][a-zA-Z0-9.-]*:[a-zA-Z0-9_/.~@+-]+$/u.test(value)) return true;
	try {
		const url = new URL(value);
		return (
			(url.protocol === "https:" || url.protocol === "ssh:") &&
			!!url.hostname &&
			!!url.pathname &&
			url.pathname !== "/" &&
			!url.password &&
			!url.search &&
			!url.hash &&
			(url.protocol === "ssh:" || !url.username)
		);
	} catch {
		return false;
	}
}

export function workflowCreateFields(
	input: Omit<WorkflowCreateInput, "requestId">,
): Omit<WorkflowCreateInput, "requestId"> {
	return {
		cwd: input.cwd.trim(),
		...(input.gitUrl?.trim() && { gitUrl: input.gitUrl.trim() }),
		...(input.title?.trim() && { title: input.title.trim() }),
		...(input.model && { model: input.model }),
		...(input.contextProjectId && { contextProjectId: input.contextProjectId }),
		...(input.startInPlanMode !== undefined && { startInPlanMode: input.startInPlanMode }),
	};
}

export function newWorkflowRequestId(): string {
	// 本机服务也可能从非 HTTPS 的局域网地址打开，不能依赖 crypto.randomUUID。
	return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

export function workflowRequestId(
	ref: { current: { signature: string; id: string } | null },
	input: object,
): string {
	const signature = JSON.stringify(input);
	if (ref.current?.signature !== signature) ref.current = { signature, id: newWorkflowRequestId() };
	return ref.current.id;
}

export function workflowNavigationBatches(ids: readonly string[]): string[][] {
	const unique = Array.from(new Set(ids)).sort();
	const result: string[][] = [];
	for (let i = 0; i < unique.length; i += WORKFLOW_LIMITS.navigationRoots) {
		result.push(unique.slice(i, i + WORKFLOW_LIMITS.navigationRoots));
	}
	return result;
}

export type WorkflowPosition = { x: number; y: number };

export function workflowPosition(position: WorkflowPosition): WorkflowPosition {
	const clamp = (n: number) =>
		Math.min(WORKFLOW_LIMITS.coordinate, Math.max(-WORKFLOW_LIMITS.coordinate, Math.round(n)));
	return { x: clamp(position.x), y: clamp(position.y) };
}

export function workflowPairEdges(
	edges: readonly WorkflowEdge[],
	firstId: string,
	secondId: string,
): [WorkflowEdge | undefined, WorkflowEdge | undefined] {
	return [
		edges.find((edge) => edge.fromId === firstId && edge.toId === secondId),
		edges.find((edge) => edge.fromId === secondId && edge.toId === firstId),
	];
}

export function workflowPairVersion(
	edges: readonly WorkflowEdge[],
	firstId: string,
	secondId: string,
): string {
	return JSON.stringify(
		workflowPairEdges(edges, firstId, secondId).map((edge) =>
			edge ? [edge.id, edge.revision] : null,
		),
	);
}

export type WorkflowDirectionDraft = { enabled: boolean; typeId: string | null; prompt: string };

export function workflowDirections(
	first: Pick<WorkflowNode, "id">,
	second: Pick<WorkflowNode, "id">,
	drafts: readonly [WorkflowDirectionDraft, WorkflowDirectionDraft],
): WorkflowEdgeInput[] {
	const result: WorkflowEdgeInput[] = [];
	for (const [fromId, toId, draft] of [
		[first.id, second.id, drafts[0]],
		[second.id, first.id, drafts[1]],
	] as const) {
		if (draft.enabled)
			result.push({ fromId, toId, typeId: draft.typeId, prompt: draft.prompt.trim() });
	}
	return result;
}

type WorkflowConnectionCatalog = Pick<WorkflowGraph, "nodes" | "edges" | "types">;
export type WorkflowSessionPair = readonly [firstId: string, secondId: string];

export function isWorkflowConnectionMember(node: Pick<WorkflowNode, "available" | "status">) {
	return node.available && node.status !== "archived";
}

export function workflowConnectionMembers(nodes: readonly WorkflowNode[]) {
	return nodes.filter(isWorkflowConnectionMember);
}

export function workflowConnectionLabels(nodes: readonly WorkflowNode[]): Map<string, string> {
	const titles = new Map<string, number>();
	const branches = new Map<string, number>();
	const branchKey = (node: WorkflowNode) => JSON.stringify([node.title, node.branch]);
	for (const node of nodes) {
		titles.set(node.title, (titles.get(node.title) ?? 0) + 1);
		const key = branchKey(node);
		branches.set(key, (branches.get(key) ?? 0) + 1);
	}
	return new Map(
		nodes.map((node) => {
			if (titles.get(node.title) === 1) return [node.id, node.title];
			const detail =
				node.branch && node.branch !== node.title && branches.get(branchKey(node)) === 1
					? node.branch
					: node.id;
			return [node.id, `${node.title} · ${detail}`];
		}),
	);
}

function savedWorkflowDirections(edges: readonly WorkflowEdge[], members: readonly WorkflowNode[]) {
	const ids = new Set(members.map((member) => member.id));
	return edges.filter(
		({ fromId, toId, prompt }) =>
			fromId !== toId && ids.has(fromId) && ids.has(toId) && !!prompt.trim(),
	);
}

const searchKey = (text: string) => text.normalize("NFKC").toLowerCase();

export function workflowPromptChoices(graph: WorkflowConnectionCatalog, untyped: string) {
	const members = workflowConnectionMembers(graph.nodes);
	const labels = workflowConnectionLabels(members);
	const names = new Map(graph.types.map(({ id, name }) => [id, name]));
	return savedWorkflowDirections(graph.edges, members).map((edge) => {
		const from = labels.get(edge.fromId) ?? edge.fromId;
		const to = labels.get(edge.toId) ?? edge.toId;
		const type = (edge.typeId && names.get(edge.typeId)) || untyped;
		return {
			id: edge.id,
			from,
			to,
			type,
			prompt: edge.prompt,
			search: searchKey(`${from} ${to} ${type} ${edge.prompt}`),
		};
	});
}

export function filterWorkflowPrompts(
	choices: ReturnType<typeof workflowPromptChoices>,
	query: string,
) {
	const words = searchKey(query).trim().split(/\s+/u);
	return choices.filter((choice) => words.every((word) => choice.search.includes(word)));
}

function orderedPair(a: string, b: string): WorkflowSessionPair {
	return a < b ? [a, b] : [b, a];
}

export function sameWorkflowPair(a: WorkflowSessionPair, b: WorkflowSessionPair): boolean {
	return (a[0] === b[0] && a[1] === b[1]) || (a[0] === b[1] && a[1] === b[0]);
}

export function workflowCloneSources(graph: Pick<WorkflowGraph, "nodes" | "edges">) {
	const members = workflowConnectionMembers(graph.nodes);
	const labels = workflowConnectionLabels(members);
	const pairs = new Map<string, WorkflowSessionPair>();
	for (const edge of savedWorkflowDirections(graph.edges, members)) {
		const pair = orderedPair(edge.fromId, edge.toId);
		pairs.set(JSON.stringify(pair), pair);
	}
	return Array.from(pairs, ([id, pair]) => ({
		id,
		pair,
		first: labels.get(pair[0]) ?? pair[0],
		second: labels.get(pair[1]) ?? pair[1],
	})).sort((a, b) => a.first.localeCompare(b.first) || a.second.localeCompare(b.second));
}

export type WorkflowDirectionDrafts = readonly [WorkflowDirectionDraft, WorkflowDirectionDraft];

export function workflowDirectionDraft(
	edge: WorkflowEdge | undefined,
	enabled = false,
): WorkflowDirectionDraft {
	return { enabled: !!edge || enabled, typeId: edge?.typeId ?? null, prompt: edge?.prompt ?? "" };
}

type CloneDirection = {
	kind: "add" | "overwrite" | "keep" | "empty";
	draft: WorkflowDirectionDraft;
};

export function workflowCloneDrafts(
	edges: readonly WorkflowEdge[],
	source: WorkflowSessionPair,
	target: WorkflowSessionPair,
): readonly [CloneDirection, CloneDirection] | null {
	if (source[0] === source[1] || target[0] === target[1] || sameWorkflowPair(source, target))
		return null;
	const [outgoing, incoming] = workflowPairEdges(edges, ...source);
	const [oldOutgoing, oldIncoming] = workflowPairEdges(edges, ...target);
	if (!outgoing?.prompt.trim() && !incoming?.prompt.trim()) return null;
	const copy = (edge?: WorkflowEdge, existing?: WorkflowEdge): CloneDirection => {
		if (edge?.prompt.trim()) {
			return { kind: existing ? "overwrite" : "add", draft: workflowDirectionDraft(edge) };
		}
		return { kind: existing ? "keep" : "empty", draft: workflowDirectionDraft(existing) };
	};
	return [copy(outgoing, oldOutgoing), copy(incoming, oldIncoming)];
}
