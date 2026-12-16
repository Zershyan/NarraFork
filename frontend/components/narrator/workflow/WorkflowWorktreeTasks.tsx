import {
	ActionIcon,
	Alert,
	Badge,
	Button,
	Group,
	Indicator,
	Loader,
	Modal,
	Paper,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import { GIT_BRANCH_NAME_MAX, isValidGitBranchName } from "@shared/git-branches";
import { isWorkflowWorktreeTaskRunning, type WorkflowWorktreeTask } from "@shared/workflow";
import { IconListDetails } from "@tabler/icons-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	useWorkflowWorktreeTaskAction,
	useWorkflowWorktreeTasks,
} from "../../../hooks/useWorkflow";
import { describeApiError } from "../../../lib/api-error";
import { formatFullLocaleDateTime } from "../../../lib/format";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";

type TaskPanelScope = {
	rootId: string;
	scope: RecentTabsScope;
	onOpenSession: (id: string, title: string) => void;
};
type TaskQuery = ReturnType<typeof useWorkflowWorktreeTasks>;
const statusColor = {
	queued: "gray",
	naming: "blue",
	creating: "blue",
	succeeded: "green",
	failed: "red",
	unknown: "orange",
} as const;

export function WorkflowWorktreeTasksButton(props: TaskPanelScope) {
	const { t } = useTranslation("narrators");
	const [opened, setOpened] = useState(false);
	const query = useWorkflowWorktreeTasks(props.rootId, props.scope);
	const running =
		query.data?.filter(({ status }) => isWorkflowWorktreeTaskRunning(status)).length ?? 0;
	const title = t("workflow.worktreeTasks.title");
	return (
		<>
			<Indicator inline size={7} processing={running > 0} disabled={!running}>
				<ActionIcon
					size="sm"
					variant="subtle"
					aria-label={title}
					title={title}
					onClick={() => setOpened(true)}
				>
					<IconListDetails size={15} />
				</ActionIcon>
			</Indicator>
			{opened && <TaskPanel {...props} query={query} onClose={() => setOpened(false)} />}
		</>
	);
}

export function WorkflowWorktreeTasksDialog(props: TaskPanelScope & { onClose: () => void }) {
	const query = useWorkflowWorktreeTasks(props.rootId, props.scope);
	return <TaskPanel {...props} query={query} />;
}

function TaskPanel({
	rootId,
	scope,
	onOpenSession,
	onClose,
	query,
}: TaskPanelScope & { query: TaskQuery; onClose: () => void }) {
	const { t } = useTranslation("narrators");
	return (
		<Modal
			opened
			onClose={onClose}
			title={t("workflow.worktreeTasks.title")}
			size="md"
			yOffset="4dvh"
		>
			<Stack gap="xs">
				{query.isError ? (
					<Alert color="red" title={t("workflow.worktreeTasks.loadFailed")}>
						<Stack gap="xs" align="flex-start">
							{describeApiError(query.error, t).message}
							<Button size="compact-xs" onClick={() => void query.refetch()}>
								{t("workflow.retry")}
							</Button>
						</Stack>
					</Alert>
				) : query.isPending ? (
					<Loader size="sm" aria-label={t("workflow.loading")} />
				) : query.data.length ? (
					query.data.map((task) => (
						<TaskRow
							key={task.id}
							task={task}
							rootId={rootId}
							scope={scope}
							onOpenSession={(id, title) => {
								onClose();
								onOpenSession(id, title);
							}}
						/>
					))
				) : (
					<Text c="dimmed" size="sm">
						{t("workflow.worktreeTasks.empty")}
					</Text>
				)}
			</Stack>
		</Modal>
	);
}

function TaskRow({
	task,
	rootId,
	scope,
	onOpenSession,
}: TaskPanelScope & { task: WorkflowWorktreeTask }) {
	const { t, i18n } = useTranslation("narrators");
	const action = useWorkflowWorktreeTaskAction(rootId, scope);
	const [manual, setManual] = useState(false);
	const [draft, setDraft] = useState("");
	const branch = draft.trim();
	const title = task.title ?? task.branch ?? t("workflow.worktreeTasks.untitled");
	const failure = task.failure?.startsWith("WORKFLOW_")
		? t(`errors:${task.failure}`)
		: task.failure
			? t(`workflow.worktreeTasks.failure.${task.failure}`)
			: null;
	const retry = (branch?: string) => {
		action.mutate(
			{ kind: "retry", taskId: task.id, branch },
			{ onSuccess: () => setManual(false) },
		);
	};
	return (
		<Paper withBorder p="sm" data-worktree-task={task.id}>
			<Stack gap="xs">
				<Group justify="space-between" gap="xs" align="flex-start">
					<Text fw={600} size="sm" style={{ overflowWrap: "anywhere" }}>
						{title}
					</Text>
					<Badge variant="light" color={statusColor[task.status]}>
						{t(`workflow.worktreeTasks.status.${task.status}`)}
					</Badge>
				</Group>
				{task.branch && task.branch !== title && (
					<Text component="code" size="xs" style={{ overflowWrap: "anywhere" }}>
						{task.branch}
					</Text>
				)}
				<Text c="dimmed" size="xs">
					{formatFullLocaleDateTime(task.updatedAt, i18n.resolvedLanguage)}
				</Text>
				{failure && (
					<Text size="sm" c="red">
						{failure}
					</Text>
				)}
				{task.status === "unknown" && (
					<Text size="sm">{t("workflow.worktreeTasks.unknownHint")}</Text>
				)}
				{action.isError && (
					<Text size="sm" c="red" role="alert">
						{describeApiError(action.error, t).message}
					</Text>
				)}
				<Group gap="xs">
					{task.createdId && (
						<Button
							size="compact-xs"
							onClick={() => {
								if (task.createdId) onOpenSession(task.createdId, title);
							}}
						>
							{t("workflow.openSession")}
						</Button>
					)}
					{task.canRetry && (
						<Button
							size="compact-xs"
							variant="light"
							loading={action.isPending}
							onClick={() => void retry()}
						>
							{t(
								task.branch
									? "workflow.retryWorktreeCreation"
									: "workflow.worktreeTasks.retryNaming",
							)}
						</Button>
					)}
					{task.canSetBranch && !manual && (
						<Button
							size="compact-xs"
							variant="default"
							disabled={action.isPending}
							onClick={() => setManual(true)}
						>
							{t("workflow.worktreeTasks.manual")}
						</Button>
					)}
				</Group>
				{manual && task.canSetBranch && (
					<Stack
						gap="xs"
						component="form"
						onSubmit={(event) => {
							event.preventDefault();
							if (isValidGitBranchName(branch) && branch !== "HEAD" && !action.isPending)
								void retry(branch);
						}}
					>
						<TextInput
							label={t("workflow.branch")}
							value={draft}
							onChange={(event) => setDraft(event.currentTarget.value)}
							maxLength={GIT_BRANCH_NAME_MAX}
						/>
						<Button
							type="submit"
							size="compact-xs"
							disabled={!isValidGitBranchName(branch) || branch === "HEAD"}
							loading={action.isPending}
						>
							{t("workflow.worktreeTasks.createWithBranch")}
						</Button>
					</Stack>
				)}
			</Stack>
		</Paper>
	);
}
