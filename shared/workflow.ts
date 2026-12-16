import { GIT_START_POINT_MAX, isValidGitBranchName } from "./git-branches";

export const WORKFLOW_WORKTREE_DIR = ".worktree";
export const WORKFLOW_ARCHIVE_DIR = ".archive";

export const WORKFLOW_LIMITS = {
	members: 64,
	edges: 128,
	types: 32,
	typeName: 48,
	title: 200,
	worktreeNameBytes: 200,
	prompt: 4000,
	coordinate: 1_000_000,
	message: 4000,
	hops: 12,
	navigationRoots: 64,
	duties: 8,
	ruleTextBytes: 2000,
	presetsPerKind: 24,
} as const;

const reservedWorktreeDevice = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])$/iu;

export function isValidWorkflowWorktreeName(name: string): boolean {
	if (!name || name.length > WORKFLOW_LIMITS.worktreeNameBytes || name !== name.trim())
		return false;
	if (name.endsWith(".") || /[<>:"/\\|?*\p{Cc}\p{Cs}]/u.test(name)) return false;
	const lower = name.toLowerCase();
	return (
		lower !== WORKFLOW_ARCHIVE_DIR &&
		lower !== ".git" &&
		!reservedWorktreeDevice.test(name.split(".", 1)[0].trimEnd()) &&
		new TextEncoder().encode(name).byteLength <= WORKFLOW_LIMITS.worktreeNameBytes
	);
}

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
	canRename: boolean;
	canEdit?: boolean;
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
	rule?: WorkflowSendRule;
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

export type WorkflowNavigationChild = Pick<WorkflowNode, "id" | "title" | "status"> & {
	pinned?: boolean;
};

export interface WorkflowNavigationRoot {
	id: string;
	canWrite: boolean;
	orderRevision?: number;
	children: WorkflowNavigationChild[];
}

export type WorkflowNavigationMutation = { expectedRevision: number; childId: string } & (
	| { kind: "move"; beforeId: string | null }
	| { kind: "pin"; pinned: boolean }
);

export const workflowConditionPresets = [
	"beforeContinuation",
	"sessionEnded",
	"userRequested",
	"gitPushed",
] as const;
export const workflowContentPresets = [
	"conclusion",
	"conclusionToTrigger",
	"mergeRequest",
] as const;

type WorkflowCustomText = { kind: "custom"; text: string };
export type WorkflowSendCondition =
	| { kind: (typeof workflowConditionPresets)[number] }
	| WorkflowCustomText;
export type WorkflowSendContent =
	| { kind: (typeof workflowContentPresets)[number] }
	| WorkflowCustomText;
export interface WorkflowSendRule {
	condition: WorkflowSendCondition;
	content: WorkflowSendContent;
}

export type WorkflowDuty = { name: string; text: string };
export type WorkflowDutySettings = { revision: number; duties: WorkflowDuty[] };
export type WorkflowDutyPresetUpdate = WorkflowDuty & { expected: WorkflowDuty };
export type WorkflowPresetScope = "workflow" | "global";
export type WorkflowPresetValue =
	| { kind: "condition"; value: WorkflowSendCondition }
	| { kind: "content"; value: WorkflowSendContent }
	| { kind: "duty"; value: string };
export type WorkflowPresetInput = WorkflowPresetValue & {
	name: string;
	scope: WorkflowPresetScope;
};
export type WorkflowPreset = WorkflowPresetInput & { id: string };
export type WorkflowGlobalPresetUpdate = {
	[K in WorkflowPreset["kind"]]: Extract<WorkflowPresetValue, { kind: K }> & {
		name: string;
		expected: Pick<Extract<WorkflowPreset, { kind: K }>, "name" | "value">;
	};
}[WorkflowPreset["kind"]];

export function sameWorkflowPresetValue(a: WorkflowPreset["value"], b: WorkflowPreset["value"]) {
	if (typeof a === "string" || typeof b === "string") return a === b;
	return a.kind === b.kind && (a.kind !== "custom" || (b.kind === "custom" && a.text === b.text));
}

export type WorkflowDispatchEvent = "reply" | "beforeContinuation" | "sessionEnded" | "gitPushed";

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

export type WorkflowBranchRef = `refs/heads/${string}` | `refs/remotes/${string}`;
export type WorkflowWorktreeBranchMode = "new" | "existing";

export function isWorkflowBranchRef(ref: string): ref is WorkflowBranchRef {
	if (ref.startsWith("refs/heads/")) return isValidGitBranchName(ref.slice("refs/heads/".length));
	if (!ref.startsWith("refs/remotes/")) return false;
	const name = ref.slice("refs/remotes/".length);
	return name.includes("/") && isValidGitBranchName(name, GIT_START_POINT_MAX);
}

export interface WorkflowBranchOption {
	ref: WorkflowBranchRef;
	checkedOut: boolean;
}

export interface WorkflowBranchOptions {
	branches: WorkflowBranchOption[];
	truncated: boolean;
}

export const workflowSessionConfigParts = [
	"behaviorFence",
	"tools",
	"tasks",
	"index",
	"permissionMode",
] as const;
export type WorkflowSessionConfigPart = (typeof workflowSessionConfigParts)[number];
export const workflowDefaultInheritedConfig = [
	"tools",
	"permissionMode",
] as const satisfies readonly WorkflowSessionConfigPart[];

export interface WorkflowBranchNamingInput {
	sourceId: string;
	requirement: string;
	model?: string;
	inheritModel?: boolean;
}

export interface WorkflowWorktreeInput {
	requestId: string;
	branch: string;
	branchMode?: WorkflowWorktreeBranchMode;
	baseRef?: WorkflowBranchRef;
	worktreeName?: string;
	title?: string;
	sourceId?: string;
	inheritContext?: "fresh" | "compressed" | "full";
	model?: string;
	inheritModel?: boolean;
	inheritPrompt?: boolean;
	inheritConfig?: WorkflowSessionConfigPart[];
	position?: { x: number; y: number };
	duties?: WorkflowDuty[];
}

export type WorkflowWorktreeResult = WorkflowGraph & { createdId: string };

export type WorkflowWorktreeTaskOptions = Omit<
	WorkflowWorktreeInput,
	"requestId" | "branch" | "branchMode" | "sourceId"
>;

export type WorkflowWorktreeTaskInput = WorkflowWorktreeTaskOptions &
	WorkflowBranchNamingInput & { requestId: string };

export const workflowWorktreeTaskRunningStatuses = ["queued", "naming", "creating"] as const;
export type WorkflowWorktreeTaskStatus =
	| (typeof workflowWorktreeTaskRunningStatuses)[number]
	| "succeeded"
	| "failed"
	| "unknown";

export type WorkflowWorktreeTaskFailure =
	| "naming_timeout"
	| "naming_truncated"
	| "naming_unavailable"
	| "naming_invalid"
	| "naming_generation_failed"
	| "interrupted"
	| "source_unavailable"
	| "creation_timeout"
	| "creation_failed"
	| "WORKFLOW_WORKTREE_EXISTS"
	| "WORKFLOW_BUSY"
	| "WORKFLOW_LIMIT"
	| "WORKFLOW_INVALID_BASE_BRANCH"
	| "WORKFLOW_INHERIT_LIMIT"
	| "WORKFLOW_SOURCE_CONFIG_CHANGED";

export interface WorkflowWorktreeTask {
	id: string;
	status: WorkflowWorktreeTaskStatus;
	sourceId: string;
	title: string | null;
	branch: string | null;
	createdId: string | null;
	failure: WorkflowWorktreeTaskFailure | null;
	updatedAt: string;
	canRetry: boolean;
	canSetBranch: boolean;
}

export function isWorkflowWorktreeTaskRunning(status: WorkflowWorktreeTaskStatus): boolean {
	return status === "queued" || status === "naming" || status === "creating";
}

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
	rule?: WorkflowSendRule;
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

/** 直接发送会话及本次工作采用的收件消息，不是链路根节点。 */
export interface WorkflowTriggerSource {
	id: string;
	messageId: string;
}

export interface WorkflowChain {
	id: string;
	edgeIds: string[];
}
