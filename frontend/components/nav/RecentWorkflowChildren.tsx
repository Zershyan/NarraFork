import { DndContext, PointerSensor, pointerWithin, useSensor, useSensors } from "@dnd-kit/core";
import {
	arrayMove,
	SortableContext,
	useSortable,
	verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { ActionIcon, Alert, NavLink, Text } from "@mantine/core";
import type { WorkflowNavigationChild, WorkflowNavigationRoot } from "@shared/workflow";
import { IconChevronRight, IconGripVertical, IconPin, IconPinnedOff } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { type KeyboardEvent, type MouseEvent, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChangeWorkflowNavigation, useWorkflowMenuGraph } from "../../hooks/useWorkflow";
import { describeApiError } from "../../lib/api-error";
import type { RecentTabsScope } from "../../lib/recent-tabs-owner";
import { ContextMenu } from "../common/ContextMenu";
import {
	type WorkflowSessionAction,
	WorkflowSessionDialog,
	workflowSessionMenuItems,
} from "../narrator/workflow/WorkflowSessionActions";
import { NarratorStatusIcon } from "./NarratorStatusIcon";
import "./recent-workflow.css";

export function WorkflowDisclosure({
	expanded,
	toggle,
	controls,
}: {
	expanded: boolean;
	toggle: () => void;
	controls: string;
}) {
	const { t } = useTranslation("narrators");
	const label = t(expanded ? "workflow.collapse" : "workflow.expand");
	return (
		<ActionIcon
			className="nf-nav-expanded-only nf-workflow-disclosure"
			variant="subtle"
			color="gray"
			size="sm"
			aria-label={label}
			title={label}
			aria-expanded={expanded}
			aria-controls={controls}
			onPointerDown={(event) => event.stopPropagation()}
			onMouseDown={(event) => event.stopPropagation()}
			onTouchStart={(event) => event.stopPropagation()}
			onKeyDown={(event) => event.stopPropagation()}
			onClick={(event) => {
				event.stopPropagation();
				toggle();
			}}
		>
			<IconChevronRight size={14} />
		</ActionIcon>
	);
}

export function RecentWorkflowChildren({
	root,
	scope,
	expanded,
	controls,
	activeId,
	onNavigate,
	onOpenSession,
}: {
	root: WorkflowNavigationRoot;
	scope: RecentTabsScope;
	expanded: boolean;
	controls: string;
	activeId?: string;
	onNavigate?: () => void;
	onOpenSession: (id: string, title: string) => void;
}) {
	const { t } = useTranslation("narrators");
	const [menu, setMenu] = useState<{ x: number; y: number; childId: string } | null>(null);
	const [dialog, setDialog] = useState<WorkflowSessionAction | null>(null);
	const mutation = useChangeWorkflowNavigation(root.id, scope);
	const { graph, loading, error } = useWorkflowMenuGraph(
		root.id,
		scope,
		!!((menu && expanded && root.canWrite) || dialog),
	);
	const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));
	const target = expanded && root.children.find(({ id }) => id === menu?.childId);
	const revision = root.orderRevision ?? 0;
	const openMenu = (
		event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
		childId: string,
	) => {
		event.preventDefault();
		event.stopPropagation();
		const rect = event.currentTarget.getBoundingClientRect();
		setMenu({
			childId,
			x: "clientX" in event && event.clientX ? event.clientX : rect.left + 8,
			y: "clientY" in event && event.clientY ? event.clientY : rect.bottom,
		});
	};
	const reorder = (child: WorkflowNavigationChild, destination: string | number) => {
		if (mutation.isPending) return;
		const siblings = root.children.filter((item) => !!item.pinned === !!child.pinned);
		const from = siblings.indexOf(child);
		const to =
			typeof destination === "number"
				? from + destination
				: siblings.findIndex(({ id }) => id === destination);
		if (to < 0 || to >= siblings.length || from === to) return;
		const beforeId = arrayMove(siblings, from, to)[to + 1]?.id ?? null;
		mutation.mutate({ kind: "move", expectedRevision: revision, childId: child.id, beforeId });
	};
	if (root.children.length === 0 && !dialog) return null;
	return (
		<>
			<div
				id={controls}
				className="nf-workflow-children"
				data-expanded={expanded}
				aria-hidden={!expanded}
				inert={!expanded}
			>
				<div className="nf-workflow-children-inner">
					<div className="nf-workflow-children-branch">
						<DndContext
							sensors={sensors}
							onDragEnd={({ active, over }) => {
								const child = root.children.find(({ id }) => id === active.id);
								if (child && typeof over?.id === "string") reorder(child, over.id);
							}}
							collisionDetection={(args) =>
								pointerWithin({
									...args,
									droppableContainers: args.droppableContainers.filter(
										(item) => item.data.current?.pinned === args.active.data.current?.pinned,
									),
								})
							}
						>
							<SortableContext
								items={root.children.map(({ id }) => id)}
								strategy={verticalListSortingStrategy}
							>
								{root.children.map((child) => (
									<WorkflowChildRow
										key={child.id}
										child={child}
										active={activeId === child.id}
										onNavigate={onNavigate}
										onMenu={(event) => openMenu(event, child.id)}
										onMove={(step) => reorder(child, step)}
										disabled={mutation.isPending}
									/>
								))}
							</SortableContext>
						</DndContext>
						{mutation.isError && (
							<Alert role="alert" color="red" py={4}>
								{describeApiError(mutation.error, t).message}
							</Alert>
						)}
					</div>
				</div>
			</div>
			{menu && target && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					ariaLabel={target.title}
					onClose={() => setMenu(null)}
					items={[
						...workflowSessionMenuItems(graph, target.id, t, (action) => {
							setMenu(null);
							setDialog(action);
						}),
						...(root.canWrite && !graph && (loading || error)
							? [
									{
										key: "loading-workflow-menu",
										label: t(loading ? "workflow.loading" : "workflow.loadFailed"),
										disabled: true,
										onSelect: () => {},
									},
								]
							: []),
						{
							key: "pin",
							label: t(target.pinned ? "nav:unpinTab" : "nav:pinTab"),
							icon: target.pinned ? <IconPinnedOff size={14} /> : <IconPin size={14} />,
							disabled: mutation.isPending,
							onSelect: () => {
								setMenu(null);
								mutation.mutate({
									kind: "pin",
									expectedRevision: revision,
									childId: target.id,
									pinned: !target.pinned,
								});
							},
						},
					]}
				/>
			)}
			{dialog && graph && (
				<WorkflowSessionDialog
					graph={graph}
					scope={scope}
					action={dialog}
					onClose={() => setDialog(null)}
					onCreated={onOpenSession}
				/>
			)}
		</>
	);
}

function WorkflowChildRow({
	child,
	active,
	onNavigate,
	onMenu,
	onMove,
	disabled,
}: {
	child: WorkflowNavigationChild;
	active: boolean;
	onNavigate?: () => void;
	onMenu: (event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void;
	onMove: (step: number) => void;
	disabled: boolean;
}) {
	const { t } = useTranslation("narrators");
	const sortable = useSortable({ id: child.id, disabled, data: { pinned: !!child.pinned } });
	const reorderLabel = t("workflow.reorderChild", { title: child.title });
	return (
		<div
			ref={sortable.setNodeRef}
			className="nf-workflow-sort-row"
			style={{
				transform: CSS.Transform.toString(sortable.transform),
				transition: sortable.transition,
			}}
		>
			<NavLink
				renderRoot={(props) => (
					<Link {...props} to="/narrators/$narratorId" params={{ narratorId: child.id }} />
				)}
				active={active}
				aria-current={active ? "page" : undefined}
				data-workflow-child={child.id}
				data-workflow-pinned={child.pinned || undefined}
				label={
					<Text size="sm" truncate title={child.title}>
						{child.title}
					</Text>
				}
				leftSection={<NarratorStatusIcon status={child.status} size={14} />}
				rightSection={child.pinned && <IconPin size={12} aria-hidden />}
				styles={{ label: { overflow: "hidden" }, root: { paddingBlock: 4, minWidth: 0 } }}
				onClick={onNavigate}
				onContextMenu={onMenu}
				onKeyDown={(event) => {
					if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) onMenu(event);
				}}
			/>
			<ActionIcon
				{...sortable.listeners}
				ref={sortable.setActivatorNodeRef}
				type="button"
				className="nf-workflow-sort-handle"
				size="sm"
				variant="subtle"
				color="gray"
				aria-disabled={disabled}
				aria-label={reorderLabel}
				aria-keyshortcuts="ArrowUp ArrowDown"
				title={reorderLabel}
				onKeyDown={(event) => {
					if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
					event.preventDefault();
					event.stopPropagation();
					if (!disabled) onMove(event.key === "ArrowUp" ? -1 : 1);
				}}
			>
				<IconGripVertical size={14} />
			</ActionIcon>
		</div>
	);
}
