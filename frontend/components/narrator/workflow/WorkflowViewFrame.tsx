import { ActionIcon, Alert, Box, Button, Center, Loader, Stack } from "@mantine/core";
import { IconArrowLeft } from "@tabler/icons-react";
import { type ReactNode, type Ref, Suspense, useCallback, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowGraph } from "../../../hooks/useWorkflow";
import { describeApiError } from "../../../lib/api-error";
import { lazyWithRetry } from "../../../lib/lazy-with-retry";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { APP_SHELL_FULL_BLEED_HEIGHT } from "../../../lib/safe-area";
import type { WorkflowSplitLayout, WorkflowView } from "../../../lib/workflow-ui";
import { MobileNavButton } from "../../nav/MobileNavButton";
import { HEADER_LEADING_GAP_PX, headerTitleLayoutWidth } from "../header/header-title-width";
import { NarratorHeaderLayout } from "../header/NarratorHeaderLayout";
import { NarratorPanelHeaderTitle } from "../header/NarratorPanelHeaderTitle";
import { WorkflowPaneGrid } from "./WorkflowPaneGrid";
import { WorkflowSplitControls } from "./WorkflowSplitControls";
import {
	WORKFLOW_VIEW_WIDTHS,
	WorkflowViewControl,
	workflowTitleBadge,
} from "./WorkflowViewControl";

const WorkflowCanvas = lazyWithRetry(() => import("./WorkflowCanvas"));

type Viewport = { x: number; y: number; zoom: number };

export function WorkflowGraphHeader({
	narratorId,
	title,
	view,
	onView,
	onBack,
	mobile,
}: {
	narratorId: string;
	title?: string | null;
	view: WorkflowView;
	onView: (view: WorkflowView) => void;
	onBack: () => void;
	mobile: boolean;
}) {
	const { t } = useTranslation("narrator");
	const displayTitle = title || t("untitled");
	const titleFullWidth = useMemo(() => headerTitleLayoutWidth(displayTitle), [displayTitle]);
	return (
		<NarratorHeaderLayout
			titleFullWidth={titleFullWidth}
			showBack
			showMenu={mobile}
			showTitleActions
			fixedTitleExtraWidth={workflowTitleBadge.width}
			titleControl={WORKFLOW_VIEW_WIDTHS}
			surfacedToolCount={0}
			showToolbar={false}
		>
			{({ titleWidth, compactTitleControl }) => (
				<div
					style={{ display: "flex", gap: HEADER_LEADING_GAP_PX, alignItems: "center", minWidth: 0 }}
				>
					{mobile && <MobileNavButton />}
					<ActionIcon
						size="sm"
						variant="subtle"
						color="gray"
						aria-label={t("common:back")}
						onClick={onBack}
					>
						<IconArrowLeft size={16} />
					</ActionIcon>
					<NarratorPanelHeaderTitle
						key={narratorId}
						narratorId={narratorId}
						narrator={{ title }}
						hostOwnsTitle={false}
						isWorkspacePreview={false}
						titleFullWidth={titleWidth}
						badge={workflowTitleBadge.element}
					/>
					<WorkflowViewControl view={view} onView={onView} compact={compactTitleControl} />
				</div>
			)}
		</NarratorHeaderLayout>
	);
}

export function WorkflowViewFrame({
	rootId,
	scope,
	narratorId,
	view,
	split,
	onSplitChange,
	onOpenSession,
	titlebarRef,
	graphHeader,
	children,
}: {
	rootId: string;
	scope: RecentTabsScope;
	narratorId: string;
	view: WorkflowView;
	split: WorkflowSplitLayout;
	onSplitChange: (layout: WorkflowSplitLayout) => void;
	onOpenSession: (id: string, title: string) => void;
	titlebarRef: Ref<HTMLDivElement>;
	graphHeader: ReactNode;
	children: ReactNode;
}) {
	const { t } = useTranslation("narrators");
	const graphVisible = view !== "session";
	const graph = useWorkflowGraph(rootId, scope, graphVisible);
	const denied =
		graph.error && "status" in graph.error && [401, 403, 404].includes(Number(graph.error.status));
	const viewport = useRef<Viewport | undefined>(undefined);
	const saveViewport = useCallback((value: Viewport) => {
		viewport.current = value;
	}, []);
	const loading = (
		<Center h="100%" role="status" aria-label={t("workflow.loading")}>
			<Loader size="sm" />
		</Center>
	);
	const splitActive = view === "split";
	const { axis } = split;
	const track = split[axis];
	return (
		<Box
			ref={titlebarRef}
			data-nf-wco-titlebar
			data-nf-wco-titlebar-fit={splitActive || undefined}
			data-workflow-view={view}
			h={APP_SHELL_FULL_BLEED_HEIGHT}
			mx="calc(var(--mantine-spacing-md) * -1)"
			my="calc(var(--mantine-spacing-md) * -1)"
			style={{ display: "flex", flexDirection: "column", isolation: "isolate", overflow: "hidden" }}
		>
			{view === "graph" && graphHeader}
			<WorkflowPaneGrid
				split={
					splitActive
						? {
								axis,
								...track,
								gestureKey: JSON.stringify([scope.userId, narratorId, axis, track.swapped]),
								onRatio: (ratio) => onSplitChange({ ...split, [axis]: { ...track, ratio } }),
							}
						: undefined
				}
				graph={
					graphVisible ? (
						graph.data && !denied ? (
							<Suspense fallback={loading}>
								<WorkflowCanvas
									graph={graph.data}
									scope={scope}
									activeId={narratorId}
									onOpenSession={onOpenSession}
									initialViewport={viewport.current}
									onViewportChanged={saveViewport}
									refreshError={graph.error}
									splitControls={
										splitActive ? (
											<WorkflowSplitControls layout={split} onChange={onSplitChange} />
										) : undefined
									}
								/>
							</Suspense>
						) : graph.isError ? (
							<Alert m="xs" color="red" title={t("workflow.loadFailed")} role="alert">
								<Stack align="flex-start" gap="xs">
									{describeApiError(graph.error, t).message}
									<Button variant="light" size="compact-xs" onClick={() => void graph.refetch()}>
										{t("workflow.retry")}
									</Button>
								</Stack>
							</Alert>
						) : (
							loading
						)
					) : null
				}
				session={view !== "graph" ? children : null}
			/>
		</Box>
	);
}
