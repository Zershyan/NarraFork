import type {
	WorkflowBranchOptions,
	WorkflowCreateInput,
	WorkflowCreateResult,
	WorkflowDirectoryState,
	WorkflowDuty,
	WorkflowDutySettings,
	WorkflowGlobalPresetUpdate,
	WorkflowGraph,
	WorkflowGraphMutation,
	WorkflowNavigationMutation,
	WorkflowNavigationRoot,
	WorkflowPreset,
	WorkflowPresetInput,
	WorkflowSummaryState,
	WorkflowWorktreeInput,
	WorkflowWorktreeResult,
	WorkflowWorktreeTask,
	WorkflowWorktreeTaskInput,
} from "@shared/workflow";
import { request } from "./client";

const rootPath = (rootId: string) => `/workflows/${encodeURIComponent(rootId)}`;
const globalPresetsPath = "/workflows/presets/global";
const presetTimeoutMs = 15_000;
const summaryPath = (rootId: string, childId: string) =>
	`${rootPath(rootId)}/worktrees/${encodeURIComponent(childId)}/summary`;
const taskPath = (rootId: string) => `${rootPath(rootId)}/worktree-tasks`;
const graphMaxBytes = 4 * 1024 * 1024;
const worktreeTaskAckTimeoutMs = 10_000;

export type WorkflowAction =
	| { kind: "refresh" }
	| { kind: "patch"; input: WorkflowGraphMutation }
	| { kind: "worktree"; input: WorkflowWorktreeInput }
	| { kind: "archive" | "remove"; childId: string; requestId: string };

export const workflowsApi = {
	directory: (cwd: string, signal: AbortSignal) =>
		request<{ state: WorkflowDirectoryState }>("/workflows/directory", {
			method: "POST",
			body: JSON.stringify({ cwd }),
			signal,
			maxResponseBytes: 4096,
		}),
	create: (input: WorkflowCreateInput) =>
		request<WorkflowCreateResult>("/workflows", { method: "POST", body: JSON.stringify(input) }),
	navigation: (ids: readonly string[], signal: AbortSignal) =>
		request<{ roots: WorkflowNavigationRoot[] }>("/workflows/navigation", {
			method: "POST",
			body: JSON.stringify({ ids }),
			signal,
			maxResponseBytes: graphMaxBytes,
		}),
	graph: (rootId: string, signal: AbortSignal, snapshot: boolean) =>
		request<WorkflowGraph>(`${rootPath(rootId)}${snapshot ? "?snapshot=1" : ""}`, {
			signal,
			maxResponseBytes: graphMaxBytes,
		}),
	branches: (rootId: string, signal: AbortSignal) =>
		request<WorkflowBranchOptions>(`${rootPath(rootId)}/branches`, {
			signal,
			maxResponseBytes: 1024 * 1024,
		}),
	enqueueWorktree: (rootId: string, input: WorkflowWorktreeTaskInput) =>
		request<{ task: WorkflowWorktreeTask }>(taskPath(rootId), {
			method: "POST",
			body: JSON.stringify(input),
			signal: AbortSignal.timeout(worktreeTaskAckTimeoutMs),
			maxResponseBytes: 4096,
		}),
	worktreeTasks: (rootId: string, signal: AbortSignal) =>
		request<{ tasks: WorkflowWorktreeTask[] }>(taskPath(rootId), {
			signal,
			maxResponseBytes: 64 * 1024,
		}),
	retryWorktreeTask: (rootId: string, taskId: string, branch?: string) =>
		request<{ task: WorkflowWorktreeTask }>(
			`${taskPath(rootId)}/${encodeURIComponent(taskId)}/retry`,
			{
				method: "POST",
				body: JSON.stringify({ branch }),
				signal: AbortSignal.timeout(worktreeTaskAckTimeoutMs),
				maxResponseBytes: 4096,
			},
		),
	summary: (rootId: string, childId: string, signal: AbortSignal) =>
		request<{ summary: WorkflowSummaryState | null }>(summaryPath(rootId, childId), {
			signal,
			maxResponseBytes: 4096,
		}),
	changeSummary: (rootId: string, childId: string, action: "retry" | "skip") =>
		request<{ summary: WorkflowSummaryState }>(`${summaryPath(rootId, childId)}/${action}`, {
			method: "POST",
			maxResponseBytes: 4096,
		}),
	changeNavigation: (rootId: string, input: WorkflowNavigationMutation) =>
		request<WorkflowNavigationRoot>(`${rootPath(rootId)}/navigation`, {
			method: "PATCH",
			body: JSON.stringify(input),
		}),
	presets: (rootId: string | null, signal: AbortSignal) =>
		request<{ presets: WorkflowPreset[] }>(
			rootId === null ? globalPresetsPath : `${rootPath(rootId)}/presets`,
			{
				signal: AbortSignal.any([signal, AbortSignal.timeout(presetTimeoutMs)]),
				maxResponseBytes: 2 * 1024 * 1024,
			},
		),
	savePreset: (rootId: string, input: WorkflowPresetInput) =>
		request<WorkflowPreset>(`${rootPath(rootId)}/presets`, {
			method: "POST",
			body: JSON.stringify(input),
		}),
	updateGlobalPreset: (presetId: string, input: WorkflowGlobalPresetUpdate) =>
		request<WorkflowPreset>(`${globalPresetsPath}/${encodeURIComponent(presetId)}`, {
			method: "PATCH",
			body: JSON.stringify(input),
			signal: AbortSignal.timeout(presetTimeoutMs),
			maxResponseBytes: 16 * 1024,
		}),
	duties: (rootId: string, memberId: string, signal: AbortSignal) =>
		request<WorkflowDutySettings>(
			`${rootPath(rootId)}/members/${encodeURIComponent(memberId)}/duties`,
			{ signal },
		),
	changeDuties: (
		rootId: string,
		memberId: string,
		expectedRevision: number,
		duties: WorkflowDuty[],
	) =>
		request<WorkflowDutySettings>(
			`${rootPath(rootId)}/members/${encodeURIComponent(memberId)}/duties`,
			{
				method: "PATCH",
				body: JSON.stringify({ expectedRevision, duties }),
			},
		),
	action: (rootId: string, action: WorkflowAction) => {
		const root = rootPath(rootId);
		switch (action.kind) {
			case "refresh":
				return request<WorkflowGraph>(`${root}/refresh`, {
					method: "POST",
					maxResponseBytes: graphMaxBytes,
				});
			case "patch":
				return request<WorkflowGraph>(root, {
					method: "PATCH",
					body: JSON.stringify(action.input),
					maxResponseBytes: graphMaxBytes,
				});
			case "worktree":
				return request<WorkflowWorktreeResult>(`${root}/worktrees`, {
					method: "POST",
					body: JSON.stringify(action.input),
					maxResponseBytes: graphMaxBytes,
				});
			case "archive":
			case "remove":
				return request<WorkflowGraph>(
					`${root}/worktrees/${encodeURIComponent(action.childId)}/${action.kind}`,
					{
						method: "POST",
						body: JSON.stringify({ requestId: action.requestId }),
						maxResponseBytes: graphMaxBytes,
					},
				);
		}
	},
};
