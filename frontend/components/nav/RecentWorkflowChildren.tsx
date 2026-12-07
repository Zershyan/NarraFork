import { ActionIcon, NavLink, Text } from "@mantine/core";
import type { WorkflowNavigationChild, WorkflowNavigationRoot } from "@shared/workflow";
import { IconArchive, IconChevronRight } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import type { KeyboardEvent, MouseEvent } from "react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ContextMenu } from "../common/ContextMenu";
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
	expanded,
	controls,
	activeId,
	onNavigate,
	onArchive,
}: {
	root: WorkflowNavigationRoot;
	expanded: boolean;
	controls: string;
	activeId?: string;
	onNavigate?: () => void;
	onArchive: (rootId: string, child: WorkflowNavigationChild) => void;
}) {
	const { t } = useTranslation("narrators");
	const [menu, setMenu] = useState<{ x: number; y: number; childId: string } | null>(null);
	const target =
		expanded && root.canWrite && menu
			? root.children.find((child) => child.id === menu.childId)
			: undefined;
	const openMenu = (
		event: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>,
		childId: string,
	) => {
		if (!root.canWrite) return;
		event.preventDefault();
		event.stopPropagation();
		const rect = event.currentTarget.getBoundingClientRect();
		setMenu({
			childId,
			x: "clientX" in event && event.clientX ? event.clientX : rect.left + 8,
			y: "clientY" in event && event.clientY ? event.clientY : rect.bottom,
		});
	};
	if (root.children.length === 0) return null;
	return (
		<div
			id={controls}
			className="nf-workflow-children"
			data-expanded={expanded}
			aria-hidden={!expanded}
			inert={!expanded}
		>
			<div className="nf-workflow-children-inner">
				<div className="nf-workflow-children-branch">
					{root.children.map((child) => (
						<NavLink
							key={child.id}
							renderRoot={(props) => (
								<Link
									{...props}
									to="/narrators/$narratorId"
									params={{ narratorId: child.id }}
									search={{ workflowView: "session" }}
								/>
							)}
							active={child.id === activeId}
							aria-current={child.id === activeId ? "page" : undefined}
							data-workflow-child={child.id}
							label={
								<Text size="sm" truncate title={child.title}>
									{child.title}
								</Text>
							}
							leftSection={<NarratorStatusIcon status={child.status} size={14} />}
							styles={{ label: { overflow: "hidden" }, root: { paddingBlock: 4 } }}
							onClick={onNavigate}
							onContextMenu={(event) => openMenu(event, child.id)}
							onKeyDown={(event) => {
								if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))
									openMenu(event, child.id);
							}}
						/>
					))}
				</div>
			</div>
			{menu && target && (
				<ContextMenu
					x={menu.x}
					y={menu.y}
					ariaLabel={target.title}
					onClose={() => setMenu(null)}
					items={[
						{
							key: "archive-workflow-child",
							label: t("workflow.archive"),
							icon: <IconArchive size={14} />,
							onSelect: () => {
								setMenu(null);
								onArchive(root.id, target);
							},
						},
					]}
				/>
			)}
		</div>
	);
}
