import { ActionIcon, Group, Menu, Text } from "@mantine/core";
import type { WorkflowNode } from "@shared/workflow";
import {
	IconArchive,
	IconArrowUpRight,
	IconDots,
	IconGitBranch,
	IconLink,
	IconPencil,
} from "@tabler/icons-react";
import {
	BaseEdge,
	type Edge,
	EdgeLabelRenderer,
	type EdgeProps,
	getSmoothStepPath,
	Handle,
	type Node,
	type NodeProps,
	Position,
} from "@xyflow/react";
import { memo, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { NarratorStatusIcon } from "../../nav/NarratorStatusIcon";
import {
	WORKFLOW_CARD_HEIGHT,
	WORKFLOW_CARD_WIDTH,
	WORKFLOW_LINK_RADIUS,
	type WorkflowCardRect,
	workflowLinkDetour,
} from "./workflow-geometry";

export type CanvasCard = Node<
	{
		member: WorkflowNode;
		active: boolean;
		writable: boolean;
		canCreate: boolean;
		canConnect: boolean;
		canArchive: boolean;
		open: () => void;
		create: () => void;
		connect: () => void;
		rename?: () => void;
		archive: () => void;
	},
	"workflowCard"
>;

export type CanvasDirection = Edge<
	{
		name: string;
		label: string;
		lane: -1 | 0 | 1;
		stepPosition: number;
		cardRects: ReadonlyMap<string, WorkflowCardRect>;
		open: () => void;
	},
	"workflowDirection"
>;

const handleLayout = {
	[Position.Left]: ["y", 1],
	[Position.Right]: ["y", -1],
	[Position.Top]: ["x", 1],
	[Position.Bottom]: ["x", -1],
} as const;

const HandlePairs = memo(function HandlePairs({ connectable }: { connectable: boolean }) {
	return (
		<>
			{Object.values(Position).flatMap((position) => {
				const [axis, lane] = handleLayout[position];
				const offset = (sign: number) => ({
					[axis === "x" ? "left" : "top"]: `calc(50% + ${sign * lane * 14}px)`,
				});
				return [
					<Handle
						key={`out-${position}`}
						type="source"
						id={`out-${position}`}
						position={position}
						isConnectable={connectable}
						style={offset(1)}
					/>,
					<Handle
						key={`in-${position}`}
						type="target"
						id={`in-${position}`}
						position={position}
						isConnectable={connectable}
						style={offset(-1)}
					/>,
				];
			})}
		</>
	);
});

const WorkflowCard = memo(function WorkflowCard({ data, selected }: NodeProps<CanvasCard>) {
	const { t } = useTranslation("narrators");
	const { member, active, writable, canCreate, canConnect, canArchive, rename } = data;
	const roleLabel = t(member.role === "root" ? "workflow.mainSession" : "workflow.worktreeSession");
	const branch = member.branch !== member.title ? member.branch : undefined;
	return (
		<div
			className="nf-workflow-card"
			data-role={member.role}
			data-current={active}
			data-selected={selected}
			data-workflow-card={member.id}
			style={{ width: WORKFLOW_CARD_WIDTH, minHeight: WORKFLOW_CARD_HEIGHT }}
		>
			<HandlePairs connectable={canConnect} />
			<div className="nf-workflow-card-title">
				<NarratorStatusIcon status={member.status} size={16} />
				<Text className="nf-workflow-card-name" size="sm" fw={650} truncate title={member.title}>
					{member.title}
				</Text>
				<Group className="nf-workflow-card-actions" gap={2} wrap="nowrap">
					<ActionIcon
						className="nodrag nopan"
						variant="subtle"
						size="sm"
						aria-label={`${t("workflow.openSession")}: ${member.title}`}
						title={t("workflow.openSession")}
						onClick={data.open}
						onKeyDown={(event) => event.stopPropagation()}
					>
						<IconArrowUpRight size={16} />
					</ActionIcon>
					{writable && (canConnect || canCreate || canArchive || rename) && (
						<Menu shadow="md" withinPortal>
							<Menu.Target>
								<ActionIcon
									className="nodrag nopan"
									variant="subtle"
									color="gray"
									size="sm"
									aria-label={t("workflow.cardMenu", { title: member.title })}
									title={t("workflow.cardMenu", { title: member.title })}
									onKeyDown={(event) => event.stopPropagation()}
								>
									<IconDots size={16} />
								</ActionIcon>
							</Menu.Target>
							<Menu.Dropdown>
								{canCreate && (
									<Menu.Item leftSection={<IconGitBranch size={14} />} onClick={data.create}>
										{t("workflow.deriveWorktree")}
									</Menu.Item>
								)}
								{canConnect && (
									<Menu.Item leftSection={<IconLink size={14} />} onClick={data.connect}>
										{t("workflow.connect")}
									</Menu.Item>
								)}
								{rename && (
									<Menu.Item leftSection={<IconPencil size={14} />} onClick={rename}>
										{t("workflow.renameSession")}
									</Menu.Item>
								)}
								{canArchive && (
									<Menu.Item leftSection={<IconArchive size={14} />} onClick={data.archive}>
										{t("workflow.archive")}
									</Menu.Item>
								)}
							</Menu.Dropdown>
						</Menu>
					)}
				</Group>
			</div>
			<div className="nf-workflow-card-meta">
				<span className="nf-workflow-card-role">{roleLabel}</span>
				{branch && (
					<span className="nf-workflow-card-branch" title={branch}>
						<IconGitBranch size={13} aria-hidden="true" />
						<Text component="span" size="xs" truncate>
							{branch}
						</Text>
					</span>
				)}
				{!member.available && (
					<Text size="xs" c="red" truncate title={t("workflow.unavailableNode")}>
						{t("workflow.unavailableNode")}
					</Text>
				)}
			</div>
		</div>
	);
});

const WorkflowDirection = memo(function WorkflowDirection(props: EdgeProps<CanvasDirection>) {
	const { data, source, target, sourcePosition, targetX, sourceX, targetY, sourceY } = props;
	const { lane = 0, cardRects, stepPosition = 0.5 } = data ?? {};
	const vertical = sourcePosition === Position.Top || sourcePosition === Position.Bottom;
	const gap = vertical ? targetY - sourceY : targetX - sourceX;
	const facing = sourcePosition === Position.Top || sourcePosition === Position.Left ? -1 : 1;
	const offset = Math.min(14, Math.max(0, (gap * facing) / 4));
	const detour = useMemo(
		() =>
			cardRects &&
			workflowLinkDetour(
				{
					source: { x: sourceX, y: sourceY },
					target: { x: targetX, y: targetY },
					from: sourcePosition,
					sourceId: source,
					targetId: target,
					offset,
					stepPosition,
					lane,
				},
				cardRects,
			),
		[
			cardRects,
			sourceX,
			sourceY,
			targetX,
			targetY,
			sourcePosition,
			source,
			target,
			offset,
			stepPosition,
			lane,
		],
	);
	const [path, x, y] = getSmoothStepPath({
		...props,
		borderRadius: WORKFLOW_LINK_RADIUS,
		offset,
		stepPosition,
	});
	const horizontalPlacement = lane === 0 ? "-50%" : lane > 0 ? "0%" : "-100%";
	const placement =
		vertical && lane !== 0 ? `${lane < 0 ? "-100%" : "0%"}, -50%` : `-50%, ${horizontalPlacement}`;
	const labelX =
		(detour?.label.x ?? (vertical ? x : (sourceX + targetX) / 2)) + (vertical ? lane * 5 : 0);
	const labelY =
		(detour?.label.y ?? (vertical ? (sourceY + targetY) / 2 : y)) + (vertical ? 0 : lane * 5);
	const labelSpan = detour?.labelSpan ?? gap * facing;
	return (
		<>
			<BaseEdge
				id={props.id}
				path={detour?.path ?? path}
				markerEnd={props.markerEnd}
				style={props.style}
			/>
			{data && (
				<EdgeLabelRenderer>
					<button
						type="button"
						className="nodrag nopan nf-workflow-direction-label"
						style={{
							transform: `translate(${labelX}px, ${labelY}px) translate(${placement})`,
							maxWidth: vertical ? undefined : `min(8rem, ${Math.max(24, labelSpan + 4)}px)`,
						}}
						aria-label={data.label}
						title={data.label}
						onClick={data.open}
						data-workflow-direction={props.id}
					>
						{data.name}
					</button>
				</EdgeLabelRenderer>
			)}
		</>
	);
});

export const workflowNodeTypes = { workflowCard: WorkflowCard };
export const workflowEdgeTypes = { workflowDirection: WorkflowDirection };
