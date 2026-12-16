import { useDebouncedValue } from "@mantine/hooks";
import {
	isWorkflowWorktreeTaskRunning,
	type WorkflowGraph,
	type WorkflowNavigationMutation,
	type WorkflowNavigationRoot,
	type WorkflowWorktreeTask,
	type WorkflowWorktreeTaskInput,
} from "@shared/workflow";
import {
	type QueryClient,
	useMutation,
	useQueries,
	useQuery,
	useQueryClient,
} from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { ApiError, getAuthSnapshot, subscribeAuth } from "../lib/api/client";
import { narratorsApi } from "../lib/api/narrators";
import { type WorkflowAction, workflowsApi } from "../lib/api/workflows";
import { narratorWSManager } from "../lib/narrator-ws-manager";
import {
	isRecentTabsScopeCurrent,
	type RecentTabsScope,
	requireRecentTabsScope,
} from "../lib/recent-tabs-owner";
import { workflowNavigationBatches } from "../lib/workflow-ui";

export const workflowNavigationKey = ["workflow-navigation"] as const;
const refreshInterval = 20_000;
const graphKey = (scope: RecentTabsScope | null, rootId: string | undefined) =>
	["workflow-graph", scope, rootId] as const;

function refreshWorkflowTitles(qc: QueryClient, rootId: string, scope: RecentTabsScope) {
	return Promise.all([
		qc.invalidateQueries({ queryKey: graphKey(scope, rootId), exact: true }),
		qc.invalidateQueries({
			queryKey: [...workflowNavigationKey, scope],
			predicate: ({ queryKey }) => Array.isArray(queryKey[2]) && queryKey[2].includes(rootId),
		}),
	]);
}

export function useWorkflowDirectory(cwd: string, enabled: boolean) {
	const path = cwd.trim();
	const [debouncedPath] = useDebouncedValue(path, 220);
	const { generation, hasToken } = useSyncExternalStore(
		subscribeAuth,
		getAuthSnapshot,
		getAuthSnapshot,
	);
	const current = enabled && hasToken && !!path && path === debouncedPath;
	const query = useQuery({
		queryKey: ["workflow-directory", generation, debouncedPath],
		queryFn: ({ signal }) => workflowsApi.directory(debouncedPath, signal),
		enabled: current,
		staleTime: 0,
		gcTime: 30_000,
		retry: false,
	});
	return {
		state: current && !query.isFetching && !query.isError ? query.data?.state : undefined,
		checking: enabled && !!path && (!current || query.isFetching),
		error: current && !query.isFetching ? query.error : null,
		recheck: query.refetch,
	};
}

export function useCreateWorkflow() {
	const qc = useQueryClient();
	return useMutation({
		mutationFn: async (input: Parameters<typeof workflowsApi.create>[0]) => {
			const { generation } = getAuthSnapshot();
			const result = await workflowsApi.create(input);
			if (getAuthSnapshot().generation !== generation)
				throw new DOMException("Session changed", "AbortError");
			return result;
		},
		meta: { suppressErrorToast: true },
		onSuccess: () => {
			void qc.invalidateQueries({ queryKey: ["narrators"] });
			void qc.invalidateQueries({ queryKey: workflowNavigationKey });
		},
	});
}

export function useWorkflowNavigation(ids: readonly string[], scope: RecentTabsScope) {
	const batches = useMemo(() => workflowNavigationBatches(ids), [ids]);
	return useQueries({
		queries: batches.map((batch) => ({
			queryKey: [...workflowNavigationKey, scope, batch],
			queryFn: async ({ signal }: { signal: AbortSignal }) => {
				requireRecentTabsScope(scope);
				try {
					const result = await workflowsApi.navigation(batch, signal);
					requireRecentTabsScope(scope);
					return result;
				} catch (error) {
					if (error instanceof ApiError && error.data?.code === "WORKFLOW_UNSUPPORTED")
						return { roots: [] };
					throw error;
				}
			},
			staleTime: 10_000,
			gcTime: 30_000,
			retry: false,
			refetchInterval: refreshInterval,
		})),
		combine: combineNavigation,
	});
}

function combineNavigation(
	queries: Array<{
		data?: { roots: WorkflowNavigationRoot[] };
		isError: boolean;
		error: Error | null;
	}>,
) {
	const roots = new Map<string, WorkflowNavigationRoot>();
	for (const query of queries) {
		if (query.error instanceof ApiError && [401, 403, 404].includes(query.error.status)) continue;
		for (const root of query.data?.roots ?? []) roots.set(root.id, root);
	}
	return { roots, failed: queries.some((query) => query.isError) };
}

export function useWorkflowMenuGraph(
	rootId: string | undefined,
	scope: RecentTabsScope,
	enabled: boolean,
) {
	const query = useQuery({
		queryKey: graphKey(scope, rootId),
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			if (!rootId) throw new DOMException("No workflow selected", "AbortError");
			const graph = await workflowsApi.graph(rootId, signal, true);
			requireRecentTabsScope(scope);
			return graph;
		},
		enabled: !!rootId && enabled,
		retry: false,
		staleTime: 0,
	});
	return {
		graph: query.isError ? undefined : query.data,
		error: query.error,
		loading: query.isFetching,
	};
}

export function useChangeWorkflowNavigation(rootId: string, scope: RecentTabsScope) {
	const qc = useQueryClient();
	const queryKey = [...workflowNavigationKey, scope];
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: async (input: WorkflowNavigationMutation) => {
			requireRecentTabsScope(scope);
			const next = await workflowsApi.changeNavigation(rootId, input);
			requireRecentTabsScope(scope);
			await qc.cancelQueries({ queryKey });
			requireRecentTabsScope(scope);
			qc.setQueriesData<{ roots: WorkflowNavigationRoot[] }>(
				{ queryKey },
				(data) =>
					data && {
						roots: data.roots.map((root) =>
							root.id === rootId && (root.orderRevision ?? 0) <= (next.orderRevision ?? 0)
								? next
								: root,
						),
					},
			);
			void qc.invalidateQueries({ queryKey });
		},
		onError: () => {
			if (isRecentTabsScopeCurrent(scope)) void qc.invalidateQueries({ queryKey });
		},
	});
}
export function useWorkflowGraph(
	rootId: string | undefined,
	scope: RecentTabsScope | null,
	visible: boolean,
) {
	const qc = useQueryClient();
	const lastOpened = useRef<{ rootId: string; scope: RecentTabsScope } | null>(null);
	const query = useQuery({
		queryKey: graphKey(scope, rootId),
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			if (!rootId) throw new DOMException("No workflow selected", "AbortError");
			const snapshot = lastOpened.current?.rootId === rootId && lastOpened.current.scope === scope;
			// 打开时对账；轮询只读上次快照，不能反复扫描磁盘。
			const graph = await workflowsApi.graph(rootId, signal, snapshot);
			requireRecentTabsScope(scope);
			lastOpened.current = { rootId, scope };
			return graph;
		},
		enabled: !!rootId && !!scope,
		refetchOnMount: "always",
		staleTime: 5_000,
		gcTime: 60_000,
		retry: false,
		refetchInterval: visible ? refreshInterval : false,
	});
	const membersKey =
		query.isFetchedAfterMount && query.isSuccess
			? [...query.data.nodes, ...query.data.archived]
					.map(({ id }) => id)
					.sort()
					.join(",")
			: "";
	useEffect(() => {
		if (!rootId || !membersKey || !isRecentTabsScopeCurrent(scope)) return;
		const ids = membersKey.split(",");
		const refresh = (narratorId?: unknown) => {
			if (
				!isRecentTabsScopeCurrent(scope) ||
				narratorWSManager.getConnectionAuthGeneration() !== scope.authGeneration
			)
				return;
			void refreshWorkflowTitles(qc, rootId, scope);
			if (typeof narratorId === "string") {
				void qc.invalidateQueries({ queryKey: ["narrators", narratorId], exact: true });
			}
		};
		const listener = narratorWSManager.addListener(
			{ narratorIds: ids, types: ["title_updated"] },
			(data) => refresh(data.narratorId),
		);
		const subscription = narratorWSManager.subscribe(ids, { kind: "activity" });
		const unsubscribeConnection = narratorWSManager.onConnectionChange((connected, reconnected) => {
			if (connected && reconnected) refresh();
		});
		return () => {
			unsubscribeConnection();
			narratorWSManager.removeListener(listener);
			narratorWSManager.unsubscribe(subscription);
		};
	}, [membersKey, qc, rootId, scope]);
	return query;
}

export function useRenameWorkflowSession(rootId: string, memberId: string, scope: RecentTabsScope) {
	const qc = useQueryClient();
	return useMutation({
		scope: { id: `workflow:${rootId}` },
		meta: { suppressErrorToast: true },
		mutationFn: async (title: string) => {
			requireRecentTabsScope(scope);
			const result = await narratorsApi.updateNarratorTitle(memberId, title);
			if (!result.ok) throw new Error("The session title was not saved");
			requireRecentTabsScope(scope);
			const key = graphKey(scope, rootId);
			await qc.cancelQueries({ queryKey: key, exact: true });
			requireRecentTabsScope(scope);
			qc.setQueryData<WorkflowGraph>(
				key,
				(graph) =>
					graph && {
						...graph,
						nodes: graph.nodes.map((node) =>
							node.id === memberId ? { ...node, title: result.title } : node,
						),
					},
			);
			void refreshWorkflowTitles(qc, rootId, scope);
			void qc.invalidateQueries({ queryKey: ["narrators", memberId], exact: true });
		},
	});
}

export function useWorkflowAction(rootId: string, scope: RecentTabsScope | null) {
	const qc = useQueryClient();
	return useMutation({
		scope: { id: `workflow:${rootId}` },
		meta: { suppressErrorToast: true },
		mutationFn: async (action: WorkflowAction) => {
			requireRecentTabsScope(scope);
			const key = graphKey(scope, rootId);
			const graph = await workflowsApi.action(rootId, action);
			requireRecentTabsScope(scope);
			await qc.cancelQueries({ queryKey: key });
			requireRecentTabsScope(scope);
			qc.setQueryData<WorkflowGraph>(key, (current) =>
				current && current.revision > graph.revision ? current : graph,
			);
			if (action.kind !== "patch") void qc.invalidateQueries({ queryKey: workflowNavigationKey });
			if (action.kind === "archive" || action.kind === "remove") {
				void qc.invalidateQueries({ queryKey: ["narrators", action.childId] });
			}
			return graph;
		},
		onError: (error) => {
			if (
				isRecentTabsScopeCurrent(scope) &&
				typeof error === "object" &&
				error &&
				"status" in error
			) {
				if (error.status === 403 || error.status === 404 || error.status === 409) {
					void qc.invalidateQueries({ queryKey: graphKey(scope, rootId) });
					void qc.invalidateQueries({ queryKey: workflowNavigationKey });
				}
			}
		},
	});
}

export function useWorkflowBranches(rootId: string, scope: RecentTabsScope) {
	return useQuery({
		queryKey: ["workflow-branches", scope, rootId],
		enabled: isRecentTabsScopeCurrent(scope),
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			const data = await workflowsApi.branches(rootId, signal);
			requireRecentTabsScope(scope);
			return data;
		},
		gcTime: 30_000,
		refetchOnMount: "always",
		refetchOnWindowFocus: false,
		retry: false,
	});
}

const worktreeTasksKey = (scope: RecentTabsScope, rootId: string) =>
	["workflow-worktree-tasks", scope, rootId] as const;

export function useWorkflowWorktreeTasks(rootId: string, scope: RecentTabsScope) {
	const qc = useQueryClient();
	const query = useQuery({
		queryKey: worktreeTasksKey(scope, rootId),
		enabled: isRecentTabsScopeCurrent(scope),
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			const { tasks } = await workflowsApi.worktreeTasks(rootId, signal);
			requireRecentTabsScope(scope);
			return tasks;
		},
		staleTime: 2_000,
		retry: false,
		refetchInterval: ({ state }) => {
			if (state.error instanceof ApiError && [401, 403, 404].includes(state.error.status))
				return false;
			return state.data?.some(({ status }) => isWorkflowWorktreeTaskRunning(status))
				? 1_500
				: false;
		},
	});
	const completed = query.data?.find(
		({ status, createdId }) => status === "succeeded" && createdId,
	)?.id;
	const stamp = completed ? JSON.stringify([scope, rootId, completed]) : undefined;
	const seen = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!stamp || seen.current === stamp || !isRecentTabsScopeCurrent(scope)) return;
		seen.current = stamp;
		void refreshWorkflowTitles(qc, rootId, scope);
	}, [stamp, qc, rootId, scope]);
	return query;
}

export function useWorkflowWorktreeTaskAction(rootId: string, scope: RecentTabsScope) {
	const qc = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: async (
			action:
				| { kind: "enqueue"; input: WorkflowWorktreeTaskInput }
				| { kind: "retry"; taskId: string; branch?: string },
		) => {
			requireRecentTabsScope(scope);
			const { task } =
				action.kind === "enqueue"
					? await workflowsApi.enqueueWorktree(rootId, action.input)
					: await workflowsApi.retryWorktreeTask(rootId, action.taskId, action.branch);
			const queryKey = worktreeTasksKey(scope, rootId);
			await qc.cancelQueries({ queryKey, exact: true });
			requireRecentTabsScope(scope);
			qc.setQueryData<WorkflowWorktreeTask[]>(queryKey, (rows) => [
				task,
				...(rows ?? []).filter(({ id }) => id !== task.id),
			]);
			void qc.invalidateQueries({ queryKey, exact: true });
			return task;
		},
	});
}
export function useWorkflowSummary(
	rootId: string,
	childId: string,
	scope: RecentTabsScope,
	visible: boolean,
) {
	const qc = useQueryClient();
	const queryKey = ["workflow-summary", scope, rootId, childId] as const;
	const query = useQuery({
		queryKey,
		enabled: visible,
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			const result = await workflowsApi.summary(rootId, childId, signal);
			requireRecentTabsScope(scope);
			return result.summary;
		},
		retry: false,
		refetchInterval: ({ state }) => {
			if (state.error instanceof ApiError && [401, 403, 404].includes(state.error.status))
				return false;
			return state.data?.status === "pending" || state.data?.status === "running" ? 1_500 : false;
		},
	});
	const change = useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: async (action: "retry" | "skip") => {
			requireRecentTabsScope(scope);
			const { summary } = await workflowsApi.changeSummary(rootId, childId, action);
			await qc.cancelQueries({ queryKey, exact: true });
			requireRecentTabsScope(scope);
			qc.setQueryData(queryKey, summary);
		},
	});
	return { query, change };
}
