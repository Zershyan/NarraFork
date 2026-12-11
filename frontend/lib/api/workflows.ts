import type {
	WorkflowBranchOptions,
	WorkflowCreateInput,
	WorkflowCreateResult,
	WorkflowDirectoryState,
	WorkflowGraph,
	WorkflowGraphMutation,
	WorkflowNavigationRoot,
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
