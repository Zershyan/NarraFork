import type {
	WorkflowCreateInput,
	WorkflowCreateResult,
	WorkflowDirectoryState,
	WorkflowGraph,
	WorkflowGraphMutation,
	WorkflowNavigationRoot,
	WorkflowWorktreeInput,
} from "@shared/workflow";
import { request } from "./client";

const rootPath = (rootId: string) => `/workflows/${encodeURIComponent(rootId)}`;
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
				return request<WorkflowGraph>(`${root}/worktrees`, {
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
