import type {
	WorkflowBranchNamingInput,
	WorkflowBranchOptions,
	WorkflowCreateInput,
	WorkflowCreateResult,
	WorkflowDirectoryState,
	WorkflowDuty,
	WorkflowDutySettings,
	WorkflowGraph,
	WorkflowGraphMutation,
	WorkflowNavigationMutation,
	WorkflowNavigationRoot,
	WorkflowPreset,
	WorkflowPresetInput,
	WorkflowSummaryState,
	WorkflowWorktreeInput,
	WorkflowWorktreeResult,
} from "@shared/workflow";
import { request } from "./client";

const rootPath = (rootId: string) => `/workflows/${encodeURIComponent(rootId)}`;
const summaryPath = (rootId: string, childId: string) =>
	`${rootPath(rootId)}/worktrees/${encodeURIComponent(childId)}/summary`;
const graphMaxBytes = 4 * 1024 * 1024;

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
	suggestBranch: (rootId: string, input: WorkflowBranchNamingInput, signal: AbortSignal) =>
		request<{ branch: string }>(`${rootPath(rootId)}/worktrees/branch-name`, {
			method: "POST",
			body: JSON.stringify(input),
			signal,
			maxResponseBytes: 4096,
		}),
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
	presets: (rootId: string, signal: AbortSignal) =>
		request<{ presets: WorkflowPreset[] }>(`${rootPath(rootId)}/presets`, {
			signal,
			maxResponseBytes: 2 * 1024 * 1024,
		}),
	savePreset: (rootId: string, input: WorkflowPresetInput) =>
		request<WorkflowPreset>(`${rootPath(rootId)}/presets`, {
			method: "POST",
			body: JSON.stringify(input),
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
