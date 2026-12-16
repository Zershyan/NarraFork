import { WORKFLOW_LIMITS, type WorkflowGraph, type WorkflowNode } from "@shared/workflow";
import {
	IconArchive,
	IconChecklist,
	IconGitBranch,
	IconLink,
	IconListDetails,
	IconPencil,
} from "@tabler/icons-react";
import type { TFunction } from "i18next";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import {
	isWorkflowConnectionMember,
	type WorkflowPosition,
	workflowNewWorktreePosition,
} from "../../../lib/workflow-ui";
import type { ContextMenuItem } from "../../common/ContextMenu";
import {
	WorkflowConnectionDialog,
	type WorkflowConnectionSelection,
} from "./WorkflowConnectionDialog";
import { WorkflowDutyDialog } from "./WorkflowDuties";
import { WorkflowLifecycleDialog } from "./WorkflowLifecycleDialog";
import { WorkflowRenameDialog } from "./WorkflowRenameDialog";
import { WorkflowWorktreeDialog } from "./WorkflowWorktreeDialog";
import { WorkflowWorktreeTasksDialog } from "./WorkflowWorktreeTasks";

export type WorkflowSessionAction =
	| { kind: "worktree"; sourceId?: string; position?: WorkflowPosition }
	| { kind: "worktreeTasks" }
	| { kind: "connection"; selection: WorkflowConnectionSelection }
	| { kind: "rename" | "duties" | "archive" | "remove"; id: string };

export function canCreateWorkflowWorktree(graph: WorkflowGraph) {
	return (
		graph.canWrite &&
		graph.gitState === "ready" &&
		graph.nodes.some(
			(member) => member.id === graph.rootId && isWorkflowConnectionMember(member),
		) &&
		graph.nodes.length + graph.archived.length < WORKFLOW_LIMITS.members
	);
}

export function workflowSessionMenuItems(
	graph: WorkflowGraph | undefined,
	id: string,
	t: TFunction<"narrators">,
	onAction: (action: WorkflowSessionAction) => void,
): ContextMenuItem[] {
	const member = graph?.nodes.find((node) => node.id === id);
	if (!graph || !member) return [];
	const tasks: ContextMenuItem = {
		key: "worktreeTasks",
		label: t("workflow.worktreeTasks.title"),
		icon: <IconListDetails size={14} />,
		onSelect: () => onAction({ kind: "worktreeTasks" }),
	};
	if (!graph.canWrite || !isWorkflowConnectionMember(member)) return [tasks];
	const items: ContextMenuItem[] = [];
	if (canCreateWorkflowWorktree(graph))
		items.push({
			key: "worktree",
			label: t("workflow.deriveWorktree"),
			icon: <IconGitBranch size={14} />,
			onSelect: () => onAction({ kind: "worktree", sourceId: id }),
		});
	items.push(tasks);
	if (graph.nodes.some((node) => node.id !== id && isWorkflowConnectionMember(node)))
		items.push({
			key: "connect",
			label: t("workflow.connect"),
			icon: <IconLink size={14} />,
			onSelect: () => onAction({ kind: "connection", selection: { firstId: id } }),
		});
	if (member.canRename)
		items.push({
			key: "rename",
			label: t("workflow.renameSession"),
			icon: <IconPencil size={14} />,
			onSelect: () => onAction({ kind: "rename", id }),
		});
	items.push({
		key: "duties",
		label: t("workflow.duties.settings"),
		icon: <IconChecklist size={14} />,
		onSelect: () => onAction({ kind: "duties", id }),
	});
	if (graph.gitState === "ready" && member.role === "worktree")
		items.push({
			key: "archive",
			label: t("workflow.archive"),
			icon: <IconArchive size={14} />,
			onSelect: () => onAction({ kind: "archive", id }),
		});
	return items;
}

export function WorkflowSessionDialog({
	graph,
	scope,
	action,
	onClose,
	onCreated,
}: {
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	action: WorkflowSessionAction;
	onClose: () => void;
	onCreated: (id: string, title: string) => void;
}) {
	if (action.kind === "worktreeTasks") {
		return (
			<WorkflowWorktreeTasksDialog
				rootId={graph.rootId}
				scope={scope}
				onClose={onClose}
				onOpenSession={onCreated}
			/>
		);
	}
	if (!graph.canWrite) return null;
	const getNode = (id: string): WorkflowNode | undefined =>
		graph.nodes.find((node) => node.id === id);
	if (action.kind === "worktree") {
		const source = getNode(action.sourceId ?? graph.rootId);
		if (!source || !isWorkflowConnectionMember(source)) return null;
		return (
			<WorkflowWorktreeDialog
				rootId={graph.rootId}
				scope={scope}
				source={source}
				derived={!!action.sourceId}
				position={action.position ?? workflowNewWorktreePosition(source, graph.nodes)}
				onCreated={onCreated}
				onClose={onClose}
			/>
		);
	}
	if (action.kind === "connection")
		return (
			<WorkflowConnectionDialog
				graph={graph}
				scope={scope}
				selection={action.selection}
				onClose={onClose}
			/>
		);
	const member =
		action.kind === "remove"
			? graph.archived.find((node) => node.id === action.id)
			: getNode(action.id);
	if (!member || (action.kind !== "remove" && !isWorkflowConnectionMember(member))) return null;
	if (action.kind === "rename" && member.canRename)
		return (
			<WorkflowRenameDialog
				key={member.id}
				rootId={graph.rootId}
				member={member}
				scope={scope}
				onClose={onClose}
			/>
		);
	if (action.kind === "duties")
		return (
			<WorkflowDutyDialog
				key={member.id}
				rootId={graph.rootId}
				memberId={member.id}
				scope={scope}
				onClose={onClose}
			/>
		);
	if (action.kind === "archive" || action.kind === "remove")
		return (
			<WorkflowLifecycleDialog
				rootId={graph.rootId}
				scope={scope}
				kind={action.kind}
				target={member}
				onClose={onClose}
			/>
		);
	return null;
}
