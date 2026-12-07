import "@xyflow/react/dist/style.css";
import "./workflow-canvas.css";
import { ActionIcon, Alert, Box, Button, Group, Text, useComputedColorScheme } from "@mantine/core";
import { useReducedMotion } from "@mantine/hooks";
import { WORKFLOW_LIMITS, type WorkflowGraph, type WorkflowNode } from "@shared/workflow";
import {
	IconArchive,
	IconGitBranch,
	IconHistory,
	IconLink,
	IconRefresh,
} from "@tabler/icons-react";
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
} from "@xyflow/react";
import { useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { type WorkflowPosition, workflowPosition } from "../../../lib/workflow-ui";
import { ContextMenu } from "../../common/ContextMenu";
import { useWorkflowPositions } from "./useWorkflowPositions";
import {
	type CanvasCard,
	type CanvasDirection,
	workflowEdgeTypes,
	workflowNodeTypes,
} from "./WorkflowCanvasElements";
import {
	WorkflowConnectionDialog,
	type WorkflowConnectionSelection,
} from "./WorkflowConnectionDialog";
import { WorkflowLifecycleDialog } from "./WorkflowLifecycleDialog";
import { WorkflowRecords } from "./WorkflowRecords";
import { WorkflowWorktreeDialog } from "./WorkflowWorktreeDialog";

type CanvasProps = {
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	activeId: string;
	initialViewport?: Viewport;
	onOpenSession: (id: string, title: string, options?: { rememberLayout?: boolean }) => void;
	onViewportChanged: (viewport: Viewport) => void;
	refreshError: unknown;
};

type Dialog =
	| { kind: "worktree"; source?: WorkflowNode; position: WorkflowPosition }
	| { kind: "connection"; selection: WorkflowConnectionSelection }
	| { kind: "archive" | "remove"; member: WorkflowNode };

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
}: CanvasProps) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(graph.rootId, scope);
	const xy = useReactFlow<CanvasCard, CanvasDirection>();
	const scheme = useComputedColorScheme("dark");
	const reducedMotion = useReducedMotion();
	const altPressed = useKeyPress("Alt", { preventDefault: false });
	const [dialog, setDialog] = useState<Dialog | null>(null);
	const [records, setRecords] = useState<"archive" | "checks" | null>(null);
	const [nodeMenu, setNodeMenu] = useState<{ id: string; x: number; y: number } | null>(null);
	const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
	const [measured, setMeasured] = useState<ReadonlyMap<string, CanvasCard["measured"]>>(
		() => new Map(),
	);
	const [, renderPositions] = useState(0);
	const positions = useWorkflowPositions<CanvasCard>(graph.rootId, scope);
	const root = graph.nodes.find((member) => member.id === graph.rootId);
	const worktreeSource =
		dialog?.kind === "worktree"
			? graph.nodes.find((member) => member.id === (dialog.source?.id ?? graph.rootId))
			: undefined;
	const canCreate =
		graph.canWrite &&
		graph.gitState === "ready" &&
		!!root?.available &&
		graph.nodes.length + graph.archived.length < WORKFLOW_LIMITS.members;
	const canConnect = graph.canWrite && graph.nodes.filter((node) => node.available).length > 1;
	const members = useMemo(() => new Map(graph.nodes.map((node) => [node.id, node])), [graph.nodes]);

	const showWorktree = useCallback(
		(source?: WorkflowNode) => {
			const anchor = source ?? root;
			const position = anchor ? (xy.getNode(anchor.id)?.position ?? anchor) : { x: 0, y: 0 };
			const used = xy.getNodes();
			const step = 130;
			let x = position.x + 290;
			let y = position.y;
			for (
				let i = 0;
				i < WORKFLOW_LIMITS.members &&
				used.some(
					(node) => Math.abs(node.position.x - x) < 250 && Math.abs(node.position.y - y) < 105,
				);
				i++
			) {
				y += step;
				if (y > coordinateLimit) {
					y = position.y;
					x -= 290;
				}
			}
			setDialog({ kind: "worktree", source, position: workflowPosition({ x, y }) });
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
	const nodes = graph.nodes.map((member): CanvasCard => {
		const canUse = member.available && member.status !== "archived";
		return {
			id: member.id,
			type: "workflowCard",
			position: positions.local.current.get(member.id) ?? { x: member.x, y: member.y },
			selected: selected.has(member.id),
			measured: measured.get(member.id),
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
				archive: () => setDialog({ kind: "archive", member }),
			},
		};
	});
	const displayedPositions = new Map(nodes.map((node) => [node.id, node.position]));
	const typeNames = new Map(graph.types.map((type) => [type.id, type.name]));
	const edges = graph.edges.flatMap((edge): CanvasDirection[] => {
		const source = members.get(edge.fromId);
		const target = members.get(edge.toId);
		if (!source || !target) return [];
		const x = displayedPositions.get(source.id)?.x ?? source.x;
		const targetX = displayedPositions.get(target.id)?.x ?? target.x;
		const right = x < targetX || (x === targetX && source.id < target.id);
		const name = (edge.typeId && typeNames.get(edge.typeId)) || t("workflow.untyped");
		const label = `${t("workflow.direction", { from: source.title, to: target.title })} · ${name}`;
		const color = right ? "var(--mantine-color-indigo-5)" : "var(--mantine-color-teal-6)";
		return [
			{
				id: edge.id,
				type: "workflowDirection",
				source: source.id,
				target: target.id,
				sourceHandle: right ? "out-right" : "out-left",
				targetHandle: right ? "in-left" : "in-right",
				markerEnd: { type: MarkerType.ArrowClosed, color, width: 20, height: 20 },
				style: { stroke: color, strokeWidth: 2, strokeDasharray: right ? undefined : "6 3" },
				ariaLabel: label,
				data: {
					name,
					label,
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
		if (graph.canWrite && changes.some((change) => change.type === "position")) {
			positions.onPositionChanges(changes);
			renderPositions((version) => version + 1);
		}
	};
	const menuMember = nodeMenu && members.get(nodeMenu.id);
	const archiveAvailable = graph.gitState === "ready" && graph.canWrite;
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
	const error = action.error ?? positions.save.error ?? refreshError;
	return (
		<Box className="nf-workflow-canvas">
			<Group gap={4} p={4} style={{ flexShrink: 0 }}>
				{graph.canWrite && (
					<Button
						size="compact-xs"
						leftSection={<IconGitBranch size={14} />}
						onClick={() => showWorktree()}
						disabled={!canCreate}
					>
						{t("workflow.createWorktree")}
					</Button>
				)}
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
				<Text size="xs" c="dimmed">
					{t("workflow.canvasHelp")}
				</Text>
			</Group>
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
					onNodeDragStop={() => void positions.flush()}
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
					<Background size={1} />
					<Controls
						showInteractive={false}
						fitViewOptions={{ padding: 0.22, maxZoom: 1, duration: reducedMotion ? 0 : 180 }}
					/>
				</ReactFlow>
			</Box>
			{nodeMenu && menuMember && graph.canWrite && menuMember.available && (
				<ContextMenu
					x={nodeMenu.x}
					y={nodeMenu.y}
					ariaLabel={t("workflow.cardMenu", { title: menuMember.title })}
					onClose={() => setNodeMenu(null)}
					items={[
						...(canCreate
							? [
									{
										key: "worktree",
										label: t("workflow.deriveWorktree"),
										icon: <IconGitBranch size={14} />,
										onSelect: () => {
											setNodeMenu(null);
											showWorktree(menuMember);
										},
									},
								]
							: []),
						...(canConnect
							? [
									{
										key: "connect",
										label: t("workflow.connect"),
										icon: <IconLink size={14} />,
										onSelect: () => {
											setNodeMenu(null);
											showConnection(menuMember.id);
										},
									},
								]
							: []),
						...(archiveAvailable && menuMember.role === "worktree"
							? [
									{
										key: "archive",
										label: t("workflow.archive"),
										icon: <IconArchive size={14} />,
										onSelect: () => {
											setNodeMenu(null);
											setDialog({ kind: "archive", member: menuMember });
										},
									},
								]
							: []),
					]}
				/>
			)}
			{records && (
				<WorkflowRecords
					graph={graph}
					kind={records}
					onClose={() => setRecords(null)}
					onRemove={(member) => setDialog({ kind: "remove", member })}
				/>
			)}
			{dialog?.kind === "worktree" && worktreeSource && (
				<WorkflowWorktreeDialog
					rootId={graph.rootId}
					scope={scope}
					source={worktreeSource}
					derived={!!dialog.source}
					position={dialog.position}
					onCreated={(id, title) => onOpenSession(id, title, { rememberLayout: false })}
					onClose={() => setDialog(null)}
				/>
			)}
			{dialog?.kind === "connection" && (
				<WorkflowConnectionDialog
					graph={graph}
					scope={scope}
					selection={dialog.selection}
					onClose={() => setDialog(null)}
				/>
			)}
			{(dialog?.kind === "archive" || dialog?.kind === "remove") && (
				<WorkflowLifecycleDialog
					rootId={graph.rootId}
					scope={scope}
					target={dialog.member}
					kind={dialog.kind}
					onClose={() => setDialog(null)}
				/>
			)}
		</Box>
	);
}
