import "@xyflow/react/dist/style.css";
import "./workflow-canvas.css";
import { ActionIcon, Alert, Box, Button, Group, Text, useComputedColorScheme } from "@mantine/core";
import { useReducedMotion } from "@mantine/hooks";
import { WORKFLOW_LIMITS, type WorkflowGraph, type WorkflowNode } from "@shared/workflow";
import { IconArchive, IconGitBranch, IconHistory, IconRefresh } from "@tabler/icons-react";
import {
	type AriaLabelConfig,
	Background,
	Controls,
	MarkerType,
	type NodeChange,
	type NodeDimensionChange,
	ReactFlow,
	ReactFlowProvider,
	useKeyPress,
	useReactFlow,
	type Viewport,
	ViewportPortal,
} from "@xyflow/react";
import { type ReactNode, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { isWorkflowConnectionMember, workflowNewWorktreePosition } from "../../../lib/workflow-ui";
import { ContextMenu } from "../../common/ContextMenu";
import { useWorkflowDragAlignment } from "./useWorkflowDragAlignment";
import { useWorkflowPositions } from "./useWorkflowPositions";
import {
	type CanvasCard,
	type CanvasDirection,
	workflowEdgeTypes,
	workflowNodeTypes,
} from "./WorkflowCanvasElements";
import { WorkflowRecords } from "./WorkflowRecords";
import {
	canCreateWorkflowWorktree,
	type WorkflowSessionAction,
	WorkflowSessionDialog,
	workflowSessionMenuItems,
} from "./WorkflowSessionActions";
import { WorkflowWorktreeTasksButton } from "./WorkflowWorktreeTasks";
import { workflowCardRect, workflowLinkPorts } from "./workflow-geometry";

type CanvasProps = {
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	activeId: string;
	initialViewport?: Viewport;
	onOpenSession: (id: string, title: string) => void;
	onViewportChanged: (viewport: Viewport) => void;
	refreshError: unknown;
	splitControls?: ReactNode;
};

const primaryPanButtons = [0];
const coordinateLimit = WORKFLOW_LIMITS.coordinate;
const nodeExtent: [[number, number], [number, number]] = [
	[-coordinateLimit, -coordinateLimit],
	[coordinateLimit, coordinateLimit],
];

export default function WorkflowCanvas(props: CanvasProps) {
	return (
		<ReactFlowProvider>
			<WorkflowCanvasBody key={props.graph.rootId} {...props} />
		</ReactFlowProvider>
	);
}

function WorkflowCanvasBody({
	graph,
	scope,
	activeId,
	initialViewport,
	onOpenSession,
	onViewportChanged,
	refreshError,
	splitControls,
}: CanvasProps) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(graph.rootId, scope);
	const xy = useReactFlow<CanvasCard, CanvasDirection>();
	const scheme = useComputedColorScheme("dark");
	const reducedMotion = useReducedMotion();
	const altPressed = useKeyPress("Alt", { preventDefault: false });
	const [dialog, setDialog] = useState<WorkflowSessionAction | null>(null);
	const [records, setRecords] = useState<"archive" | "checks" | null>(null);
	const [nodeMenu, setNodeMenu] = useState<{ id: string; x: number; y: number } | null>(null);
	const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
	const [measured, setMeasured] = useState<ReadonlyMap<string, CanvasCard["measured"]>>(
		() => new Map(),
	);
	const positions = useWorkflowPositions(graph.rootId, scope);
	const drag = useWorkflowDragAlignment(graph.canWrite, (changes) => {
		positions.onPositionChanges(changes);
		void positions.flush();
	});
	const root = graph.nodes.find((member) => member.id === graph.rootId);
	const canCreate = canCreateWorkflowWorktree(graph);
	const canConnect = graph.canWrite && graph.nodes.filter(isWorkflowConnectionMember).length > 1;
	const members = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);

	const showRename = (id: string) => {
		setNodeMenu(null);
		setDialog({ kind: "rename", id });
	};

	const showWorktree = useCallback(
		(source?: WorkflowNode) => {
			const anchor = source ?? root;
			const position = anchor ? (xy.getNode(anchor.id)?.position ?? anchor) : { x: 0, y: 0 };
			setDialog({
				kind: "worktree",
				sourceId: source?.id,
				position: workflowNewWorktreePosition(
					position,
					xy.getNodes().map((node) => node.position),
				),
			});
		},
		[root, xy],
	);

	const showConnection = useCallback(
		(firstId: string, secondId?: string, startOutgoing?: boolean) => {
			if (firstId !== secondId)
				setDialog({ kind: "connection", selection: { firstId, secondId, startOutgoing } });
		},
		[],
	);
	const previewPositions = drag.preview?.positions;
	const { cards, rects } = useMemo(() => {
		const cards = graph.nodes.map((member) => ({
			id: member.id,
			member,
			position: previewPositions?.get(member.id) ??
				positions.local.get(member.id) ?? { x: member.x, y: member.y },
			measured: measured.get(member.id),
		}));
		return { cards, rects: new Map(cards.map((card) => [card.id, workflowCardRect(card)])) };
	}, [graph.nodes, measured, positions.local, previewPositions]);
	const nodes = cards.map(({ member, ...geometry }): CanvasCard => {
		const canUse = isWorkflowConnectionMember(member);
		return {
			...geometry,
			type: "workflowCard",
			dragging: previewPositions?.has(member.id) ?? false,
			selected: selected.has(member.id),
			draggable: graph.canWrite && canUse,
			connectable: canConnect && canUse,
			ariaLabel: member.title,
			data: {
				member,
				active: member.id === activeId,
				writable: graph.canWrite,
				canCreate: canCreate && canUse,
				canConnect: canConnect && canUse,
				canArchive:
					graph.canWrite && graph.gitState === "ready" && canUse && member.role === "worktree",
				open: () => onOpenSession(member.id, member.title),
				create: () => showWorktree(member),
				connect: () => showConnection(member.id),
				rename: graph.canWrite && member.canRename ? () => showRename(member.id) : undefined,
				archive: () => setDialog({ kind: "archive", id: member.id }),
			},
		};
	});
	const typeNames = useMemo(
		() => new Map(graph.types.map((type) => [type.id, type.name])),
		[graph.types],
	);
	const targetsBySource = useMemo(() => {
		const targets = new Map<string, Set<string>>();
		for (const { fromId, toId } of graph.edges) {
			const existing = targets.get(fromId);
			if (existing) existing.add(toId);
			else targets.set(fromId, new Set([toId]));
		}
		return targets;
	}, [graph.edges]);
	const edges = graph.edges.flatMap((edge): CanvasDirection[] => {
		const source = members.get(edge.fromId);
		const target = members.get(edge.toId);
		const sourceRect = rects.get(edge.fromId);
		const targetRect = rects.get(edge.toId);
		if (!source || !target || !sourceRect || !targetRect) return [];
		const { from, to, forward, stepPosition } = workflowLinkPorts(sourceRect, targetRect);
		const paired = targetsBySource.get(edge.toId)?.has(edge.fromId);
		const name = edge.rule
			? t(`workflow.send.${edge.rule.content.kind}`)
			: (edge.typeId && typeNames.get(edge.typeId)) || t("workflow.untyped");
		const label = `${t("workflow.direction", { from: source.title, to: target.title })} · ${name}`;
		const color = forward ? "var(--nf-workflow-accent)" : "var(--nf-workflow-edge-return)";
		return [
			{
				id: edge.id,
				type: "workflowDirection",
				source: source.id,
				target: target.id,
				sourceHandle: `out-${from}`,
				targetHandle: `in-${to}`,
				markerEnd: { type: MarkerType.Arrow, color, width: 14, height: 14, strokeWidth: 1.4 },
				style: { stroke: color, strokeWidth: 1.6, strokeDasharray: forward ? undefined : "5 4" },
				ariaLabel: label,
				data: {
					name,
					label,
					lane: paired ? (forward ? -1 : 1) : 0,
					stepPosition: paired ? stepPosition : 0.5,
					cardRects: rects,
					open: () => showConnection(source.id, target.id, false),
				},
			},
		];
	});
	const onNodesChange = (changes: NodeChange<CanvasCard>[]) => {
		const selections = changes.filter((change) => change.type === "select");
		if (selections.length)
			setSelected((current) => {
				const next = new Set(current);
				for (const change of selections) {
					if (change.selected) next.add(change.id);
					else next.delete(change.id);
				}
				return next;
			});
		const dimensions = changes.filter(
			(change): change is NodeDimensionChange =>
				change.type === "dimensions" && !!change.dimensions,
		);
		if (dimensions.length)
			setMeasured((current) => {
				const next = new Map(current);
				for (const change of dimensions) next.set(change.id, change.dimensions);
				return next;
			});
		if (graph.canWrite) positions.onPositionChanges(drag.onChanges(changes));
	};
	const menuMember = nodeMenu && members.get(nodeMenu.id);
	const menuItems = menuMember
		? workflowSessionMenuItems(graph, menuMember.id, t, (selectedAction) => {
				setNodeMenu(null);
				if (selectedAction.kind === "worktree") showWorktree(menuMember);
				else setDialog(selectedAction);
			})
		: [];
	const ariaLabels = useMemo<Partial<AriaLabelConfig>>(
		() => ({
			"controls.ariaLabel": t("workflow.view.graph"),
			"controls.zoomIn.ariaLabel": t("workflow.zoomIn"),
			"controls.zoomOut.ariaLabel": t("workflow.zoomOut"),
			"controls.fitView.ariaLabel": t("workflow.fit"),
			"node.a11yDescription.default": t("workflow.keyboardNode"),
			"node.a11yDescription.keyboardDisabled": t("workflow.keyboardSelect"),
			"node.a11yDescription.ariaLiveMessage": ({ x, y }) => t("workflow.nodeMoved", { x, y }),
			"edge.a11yDescription.default": t("workflow.keyboardSelect"),
			"handle.ariaLabel": t("workflow.connect"),
		}),
		[t],
	);
	const error = action.error ?? positions.error ?? refreshError;
	return (
		<Box className="nf-workflow-canvas">
			<div className="nf-workflow-toolbar" data-nf-titlebar-candidate>
				<Group
					className="nf-workflow-toolbar-actions"
					data-nf-titlebar-shrink="24"
					gap={4}
					wrap="nowrap"
				>
					{graph.canWrite && (
						<Button
							size="compact-xs"
							leftSection={<IconGitBranch size={14} />}
							aria-label={t("workflow.createWorktree")}
							title={t("workflow.createWorktree")}
							onClick={() => showWorktree()}
							disabled={!canCreate}
						>
							{t("workflow.createWorktree")}
						</Button>
					)}
					<WorkflowWorktreeTasksButton
						rootId={graph.rootId}
						scope={scope}
						onOpenSession={onOpenSession}
					/>
					<ActionIcon
						size="sm"
						variant="subtle"
						aria-label={t("workflow.refresh")}
						title={t("workflow.refresh")}
						loading={action.isPending}
						onClick={() => action.mutate({ kind: "refresh" })}
					>
						<IconRefresh size={15} />
					</ActionIcon>
					<ActionIcon
						size="sm"
						variant="subtle"
						aria-label={t("workflow.archived")}
						title={t("workflow.archived")}
						onClick={() => setRecords("archive")}
					>
						<IconArchive size={15} />
					</ActionIcon>
					<ActionIcon
						size="sm"
						variant="subtle"
						aria-label={t("workflow.checks")}
						title={t("workflow.checks")}
						onClick={() => setRecords("checks")}
					>
						<IconHistory size={15} />
					</ActionIcon>
				</Group>
				<Text
					size="xs"
					c="dimmed"
					className="nf-workflow-canvas-hint"
					title={t("workflow.canvasHelp")}
					data-nf-titlebar-shrink="0"
					truncate
				>
					{t("workflow.canvasHelp")}
				</Text>
				{splitControls}
			</div>
			{graph.gitState === "unavailable" && (
				<Alert color="yellow" px="xs" py={4} role="status">
					{t("workflow.unavailable")}
				</Alert>
			)}
			{!graph.canWrite && (
				<Text size="xs" c="dimmed" px="xs">
					{t("workflow.readOnly")}
				</Text>
			)}
			{error != null && (
				<Alert color="red" px="xs" py={4} role="alert" title={t("workflow.actionFailed")}>
					{describeApiError(error, t).message}
				</Alert>
			)}
			<Box className="nf-workflow-flow" onContextMenu={(event) => event.preventDefault()}>
				<ReactFlow<CanvasCard, CanvasDirection>
					nodes={nodes}
					edges={edges}
					nodeTypes={workflowNodeTypes}
					edgeTypes={workflowEdgeTypes}
					colorMode={scheme}
					ariaLabelConfig={ariaLabels}
					fitView={!initialViewport}
					fitViewOptions={{ padding: 0.22, maxZoom: 1 }}
					defaultViewport={initialViewport}
					minZoom={0.15}
					maxZoom={2.5}
					panOnDrag={altPressed && primaryPanButtons}
					zoomOnScroll={false}
					zoomOnPinch
					zoomOnDoubleClick={false}
					zoomActivationKeyCode="Control"
					selectionKeyCode={null}
					multiSelectionKeyCode={null}
					deleteKeyCode={null}
					panActivationKeyCode="Space"
					nodeExtent={nodeExtent}
					nodesDraggable={graph.canWrite}
					nodesConnectable={canConnect}
					onNodesChange={onNodesChange}
					onNodeDragStart={drag.start}
					onNodeDrag={drag.trackModifier}
					onNodeDragStop={drag.stop}
					onMoveEnd={(_event, viewport) => onViewportChanged(viewport)}
					isValidConnection={({ source, target }) =>
						canConnect &&
						source !== target &&
						!!members.get(source)?.available &&
						!!members.get(target)?.available
					}
					onConnect={({ source, target }) => showConnection(source, target, true)}
					onEdgeClick={(_event, edge) => showConnection(edge.source, edge.target, false)}
					onNodeContextMenu={(event, node) => {
						event.preventDefault();
						if (node.data.writable)
							setNodeMenu({ id: node.id, x: event.clientX, y: event.clientY });
					}}
					onPaneContextMenu={(event) => event.preventDefault()}
					proOptions={{ hideAttribution: true }}
				>
					<Background gap={20} size={1} />
					{drag.preview?.guides.length ? (
						<ViewportPortal>
							<svg className="nf-workflow-guides" aria-hidden="true">
								{drag.preview.guides.map(({ axis, at, from, to }) => (
									<line
										key={axis}
										data-workflow-guide={axis}
										x1={axis === "x" ? at : from}
										x2={axis === "x" ? at : to}
										y1={axis === "y" ? at : from}
										y2={axis === "y" ? at : to}
										vectorEffect="non-scaling-stroke"
									/>
								))}
							</svg>
						</ViewportPortal>
					) : null}
					<Controls
						showInteractive={false}
						fitViewOptions={{ padding: 0.22, maxZoom: 1, duration: reducedMotion ? 0 : 180 }}
					/>
				</ReactFlow>
			</Box>
			{nodeMenu && menuMember && menuItems.length > 0 && (
				<ContextMenu
					x={nodeMenu.x}
					y={nodeMenu.y}
					ariaLabel={t("workflow.cardMenu", { title: menuMember.title })}
					onClose={() => setNodeMenu(null)}
					items={menuItems}
				/>
			)}
			{records && (
				<WorkflowRecords
					graph={graph}
					kind={records}
					onClose={() => setRecords(null)}
					onRemove={(member) => setDialog({ kind: "remove", id: member.id })}
				/>
			)}
			{dialog && (
				<WorkflowSessionDialog
					graph={graph}
					scope={scope}
					action={dialog}
					onClose={() => setDialog(null)}
					onCreated={onOpenSession}
				/>
			)}
		</Box>
	);
}
