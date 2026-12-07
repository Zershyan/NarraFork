import { Alert, Button, Checkbox, Group, Modal, Select, Stack, TextInput } from "@mantine/core";
import { GIT_BRANCH_NAME_MAX, isValidGitBranchName } from "@shared/git-branches";
import type { WorkflowNode, WorkflowWorktreeInput } from "@shared/workflow";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { type WorkflowPosition, workflowRequestId } from "../../../lib/workflow-ui";

type Context = NonNullable<WorkflowWorktreeInput["inheritContext"]>;
const contextValues: Context[] = ["fresh", "compressed", "full"];

export function WorkflowWorktreeDialog({
	rootId,
	scope,
	source,
	position,
	onClose,
}: {
	rootId: string;
	scope: RecentTabsScope;
	source?: WorkflowNode;
	position: WorkflowPosition;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(rootId, scope);
	const request = useRef<{ signature: string; id: string } | null>(null);
	const [branch, setBranch] = useState("");
	const [inheritContext, setInheritContext] = useState<Context>("fresh");
	const [inheritModel, setInheritModel] = useState(false);
	const [inheritPrompt, setInheritPrompt] = useState(false);
	const cleanBranch = branch.trim();
	const valid = isValidGitBranchName(cleanBranch);

	return (
		<Modal
			opened
			onClose={() => !action.isPending && onClose()}
			title={
				source ? t("workflow.deriveTitle", { title: source.title }) : t("workflow.createWorktree")
			}
		>
			<Stack
				component="form"
				gap="sm"
				onSubmit={(event) => {
					event.preventDefault();
					if (!valid || action.isPending) return;
					const fields = {
						branch: cleanBranch,
						position,
						...(source && { sourceId: source.id, inheritContext, inheritModel, inheritPrompt }),
					};
					action.mutate(
						{
							kind: "worktree",
							input: { ...fields, requestId: workflowRequestId(request, fields) },
						},
						{
							onSuccess: onClose,
							onError: (error) => {
								if (error instanceof ApiError && error.data?.code === "WORKFLOW_REQUEST_FAILED")
									request.current = null;
							},
						},
					);
				}}
			>
				<TextInput
					label={t("workflow.branch")}
					description={t("workflow.branchHint")}
					value={branch}
					onChange={(event) => setBranch(event.currentTarget.value)}
					error={cleanBranch && !valid ? t("workflow.invalidBranch") : undefined}
					maxLength={GIT_BRANCH_NAME_MAX}
					disabled={action.isPending}
					required
				/>
				{source && (
					<>
						<Select
							label={t("workflow.inheritContext")}
							data={contextValues.map((value) => ({ value, label: t(`workflow.${value}`) }))}
							value={inheritContext}
							onChange={(value) => {
								if (value === "fresh" || value === "compressed" || value === "full")
									setInheritContext(value);
							}}
							disabled={action.isPending}
							allowDeselect={false}
							comboboxProps={{ withinPortal: false }}
						/>
						<Checkbox
							label={t("workflow.inheritModel")}
							checked={inheritModel}
							disabled={action.isPending}
							onChange={(event) => setInheritModel(event.currentTarget.checked)}
						/>
						<Checkbox
							label={t("workflow.inheritPrompt")}
							checked={inheritPrompt}
							disabled={action.isPending}
							onChange={(event) => setInheritPrompt(event.currentTarget.checked)}
						/>
					</>
				)}
				{action.error && (
					<Alert color="red" role="alert" title={t("workflow.actionFailed")}>
						{describeApiError(action.error, t).message}
					</Alert>
				)}
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose} disabled={action.isPending}>
						{t("common:cancel")}
					</Button>
					<Button type="submit" disabled={!valid} loading={action.isPending}>
						{t("workflow.createWorktree")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
