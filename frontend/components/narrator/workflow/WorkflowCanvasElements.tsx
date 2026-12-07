import { ActionIcon, Badge, Group, Menu, Text } from "@mantine/core";
import type { WorkflowNode } from "@shared/workflow";
import {
	IconArchive,
	IconArrowBarToRight,
	IconDots,
	IconGitBranch,
	IconLink,
} from "@tabler/icons-react";
import {
	BaseEdge,
	type Edge,
	EdgeLabelRenderer,
	type EdgeProps,
	getBezierPath,
	Handle,
	type Node,
	type NodeProps,
	Position,
} from "@xyflow/react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { NarratorStatusIcon } from "../../nav/NarratorStatusIcon";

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
		archive: () => void;
	},
	"workflowCard"
>;

export type CanvasDirection = Edge<
	{
		name: string;
		label: string;
		open: () => void;
	},
	"workflowDirection"
>;

const HandlePairs = memo(function HandlePairs({ connectable }: { connectable: boolean }) {
	return (
		<>
			<Handle
				type="source"
				id="out-left"
				position={Position.Left}
				isConnectable={connectable}
				style={{ top: "68%" }}
			/>
			<Handle
				type="target"
				id="in-left"
				position={Position.Left}
				isConnectable={connectable}
				style={{ top: "32%" }}
			/>
			<Handle
				type="source"
				id="out-right"
				position={Position.Right}
				isConnectable={connectable}
				style={{ top: "32%" }}
			/>
			<Handle
				type="target"
				id="in-right"
				position={Position.Right}
				isConnectable={connectable}
				style={{ top: "68%" }}
			/>
		</>
	);
});

const WorkflowCard = memo(function WorkflowCard({ data, selected }: NodeProps<CanvasCard>) {
	const { t } = useTranslation("narrators");
	const { member, active, writable, canCreate, canConnect, canArchive } = data;
	const roleLabel = t(member.role === "root" ? "workflow.mainSession" : "workflow.worktreeSession");
	return (
		<div
			className="nf-workflow-card"
			data-current={active}
			data-selected={selected}
			data-workflow-card={member.id}
		>
			<HandlePairs connectable={canConnect} />
			<Group gap={4} align="center" wrap="nowrap" className="nf-workflow-card-title">
				<NarratorStatusIcon status={member.status} size={15} />
				<Text size="sm" fw={600} truncate title={member.title} style={{ flex: 1, minWidth: 0 }}>
					{member.title}
				</Text>
				<ActionIcon
					className="nodrag nopan"
					variant="subtle"
					size="sm"
					aria-label={`${t("workflow.openSession")}: ${member.title}`}
					title={t("workflow.openSession")}
					onClick={data.open}
					onKeyDown={(event) => event.stopPropagation()}
				>
					<IconArrowBarToRight size={16} />
				</ActionIcon>
				{writable && (canConnect || canCreate || canArchive) && (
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
							{canArchive && (
								<Menu.Item leftSection={<IconArchive size={14} />} onClick={data.archive}>
									{t("workflow.archive")}
								</Menu.Item>
							)}
						</Menu.Dropdown>
					</Menu>
				)}
			</Group>
			<Group gap={4} wrap="nowrap" px={8} pb={8}>
				<Badge
					size="xs"
					variant="light"
					color={member.role === "root" ? "indigo" : "gray"}
					title={roleLabel}
					style={{ flexShrink: 0 }}
				>
					{roleLabel}
				</Badge>
				{member.branch && (
					<Text size="xs" c="dimmed" truncate title={member.branch} style={{ minWidth: 0 }}>
						{member.branch}
					</Text>
				)}
				{!member.available && (
					<Text size="xs" c="red" truncate title={t("workflow.unavailableNode")}>
						{t("workflow.unavailableNode")}
					</Text>
				)}
			</Group>
		</div>
	);
});

const WorkflowDirection = memo(function WorkflowDirection(props: EdgeProps<CanvasDirection>) {
	const [path, x, y] = getBezierPath(props);
	return (
		<>
			<BaseEdge id={props.id} path={path} markerEnd={props.markerEnd} style={props.style} />
			{props.data && (
				<EdgeLabelRenderer>
					<button
						type="button"
						className="nodrag nopan nf-workflow-direction-label"
						style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
						aria-label={props.data.label}
						title={props.data.label}
						onClick={props.data.open}
						data-workflow-direction={props.id}
					>
						{props.data.name}
					</button>
				</EdgeLabelRenderer>
			)}
		</>
	);
});

export const workflowNodeTypes = { workflowCard: WorkflowCard };
export const workflowEdgeTypes = { workflowDirection: WorkflowDirection };
