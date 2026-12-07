export const WORKFLOW_WORKTREE_DIR = ".worktree";
export const WORKFLOW_ARCHIVE_DIR = ".archive";

export const WORKFLOW_LIMITS = {
	members: 64,
	edges: 128,
	types: 32,
	typeName: 48,
	prompt: 4000,
	coordinate: 1_000_000,
	message: 4000,
	hops: 12,
	navigationRoots: 64,
} as const;

export interface WorkflowMembership {
	rootId: string;
	role: "root" | "worktree";
}

export interface WorkflowNode {
	id: string;
	title: string;
	branch: string | null;
	status: string;
	model: string;
	role: WorkflowMembership["role"];
	available: boolean;
	x: number;
	y: number;
}

export interface WorkflowEdgeType {
	id: string;
	name: string;
}

export interface WorkflowEdge {
	id: string;
	fromId: string;
	toId: string;
	typeId: string | null;
	prompt: string;
	revision: number;
}

export interface WorkflowCheck {
	id: string;
	narratorId: string;
	status: "pending" | "running" | "skipped" | "sent" | "failed";
	sent: number;
	error: string | null;
	createdAt: string;
}

export interface WorkflowGraph {
	rootId: string;
	revision: number;
	canWrite: boolean;
	gitState: "ready" | "unavailable";
	nodes: WorkflowNode[];
	archived: WorkflowNode[];
	types: WorkflowEdgeType[];
	edges: WorkflowEdge[];
	checks: WorkflowCheck[];
	deliveries?: Array<{
		checkId: string;
		edgeId: string;
		recipientId: string;
		state: "pending" | "queued" | "delivered" | "cancelled" | "failed";
	}>;
}

export type WorkflowNavigationChild = Pick<WorkflowNode, "id" | "title" | "status">;

export interface WorkflowNavigationRoot {
	id: string;
	canWrite: boolean;
	children: WorkflowNavigationChild[];
}

export type WorkflowDirectoryState =
	| "empty"
	| "repository"
	| "not_repository"
	| "not_directory"
	| "unsupported";

export interface WorkflowCreateInput {
	cwd: string;
	gitUrl?: string;
	title?: string;
	model?: string;
	startInPlanMode?: boolean;
	deviceId?: string;
	contextProjectId?: string;
	requestId: string;
}

export interface WorkflowCreateResult {
	id: string;
	title: string;
	cwd: string;
	status: string;
	workflow: WorkflowMembership;
}

export interface WorkflowWorktreeInput {
	requestId: string;
	branch: string;
	sourceId?: string;
	inheritContext?: "fresh" | "compressed" | "full";
	model?: string;
	inheritModel?: boolean;
	inheritPrompt?: boolean;
	position?: { x: number; y: number };
}

export type WorkflowWorktreeResult = WorkflowGraph & { createdId: string };

export interface WorkflowSummaryState {
	status: "pending" | "running" | "succeeded" | "failed" | "skipped";
	failure:
		| "timeout"
		| "generation_failed"
		| "source_changed"
		| "target_changed"
		| "unavailable"
		| "interrupted"
		| null;
	canRetry: boolean;
	canSkip: boolean;
}

export interface WorkflowEdgeInput {
	fromId: string;
	toId: string;
	typeId: string | null;
	prompt: string;
}

export type WorkflowGraphMutation =
	| { kind: "positions"; positions: Array<{ id: string; x: number; y: number }> }
	| { kind: "addType"; name: string }
	| {
			kind: "edges";
			expectedRevision: number;
			firstId: string;
			secondId: string;
			directions: WorkflowEdgeInput[];
	  };

export interface WorkflowChain {
	id: string;
	edgeIds: string[];
}
