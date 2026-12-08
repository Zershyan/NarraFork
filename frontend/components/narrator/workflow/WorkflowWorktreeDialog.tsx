import {
	Alert,
	Button,
	Checkbox,
	Collapse,
	Group,
	Modal,
	Select,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import { GIT_BRANCH_NAME_MAX, isValidGitBranchName } from "@shared/git-branches";
import {
	isValidWorkflowWorktreeName,
	WORKFLOW_LIMITS,
	type WorkflowNode,
	type WorkflowWorktreeInput,
} from "@shared/workflow";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAllModels } from "../../../hooks/useModels";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import { FOLLOW_DEFAULT_MODEL } from "../../../lib/constants";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { type WorkflowPosition, workflowRequestId } from "../../../lib/workflow-ui";

type Context = NonNullable<WorkflowWorktreeInput["inheritContext"]>;
const contextValues: Context[] = ["fresh", "compressed", "full"];

export function WorkflowWorktreeDialog({
	rootId,
	scope,
	source,
	derived,
	position,
	onCreated,
	onClose,
}: {
	rootId: string;
	scope: RecentTabsScope;
	source: WorkflowNode;
	derived: boolean;
	position: WorkflowPosition;
	onCreated: (id: string, title: string) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const { groupedModels, modelOptionsFilter, allModels } = useAllModels();
	const action = useWorkflowAction(rootId, scope);
	const request = useRef<{ signature: string; id: string } | null>(null);
	const [branch, setBranch] = useState("");
	const [worktreeName, setWorktreeName] = useState("");
	const [title, setTitle] = useState("");
	const [advanced, setAdvanced] = useState(false);
	const advancedId = useId();
	const [inheritContext, setInheritContext] = useState<Context>("fresh");
	const [inheritModel, setInheritModel] = useState(false);
	const [inheritPrompt, setInheritPrompt] = useState(false);
	const [model, setModel] = useState(FOLLOW_DEFAULT_MODEL);
	const inherited = source.model || FOLLOW_DEFAULT_MODEL;
	const inheritedOutsideOptions =
		inheritModel &&
		!groupedModels.some((group) => group.items.some((item) => item.value === inherited));
	const modelOptions = inheritedOutsideOptions
		? [
				...groupedModels,
				{
					value: inherited,
					label: allModels.find((option) => option.value === inherited)?.label ?? inherited,
				},
			]
		: groupedModels;
	const cleanBranch = branch.trim();
	const cleanTitle = title.trim();
	const branchValid = isValidGitBranchName(cleanBranch);
	const nameError =
		worktreeName && !isValidWorkflowWorktreeName(worktreeName)
			? t("workflow.invalidWorktreeName", { max: WORKFLOW_LIMITS.worktreeNameBytes })
			: undefined;
	const valid = branchValid && !nameError && cleanTitle.length <= WORKFLOW_LIMITS.title;

	return (
		<Modal
			opened
			onClose={() => !action.isPending && onClose()}
			title={
				derived ? t("workflow.deriveTitle", { title: source.title }) : t("workflow.createWorktree")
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
						...(worktreeName && { worktreeName }),
						...(cleanTitle && { title: cleanTitle }),
						position,
						sourceId: source.id,
						inheritContext,
						inheritModel,
						inheritPrompt,
						...(!inheritModel && { model }),
					};
					action.mutate(
						{
							kind: "worktree",
							input: { ...fields, requestId: workflowRequestId(request, fields) },
						},
						{
							onSuccess: (result) => {
								onClose();
								if (
									inheritContext === "compressed" &&
									"createdId" in result &&
									typeof result.createdId === "string"
								) {
									const id = result.createdId;
									onCreated(
										id,
										result.nodes.find((node) => node.id === id)?.title ??
											(cleanTitle || cleanBranch),
									);
								}
							},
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
					error={cleanBranch && !branchValid ? t("workflow.invalidBranch") : undefined}
					maxLength={GIT_BRANCH_NAME_MAX}
					disabled={action.isPending}
					required
				/>
				<Group gap="xs">
					<Button
						type="button"
						variant="subtle"
						size="compact-sm"
						aria-expanded={advanced}
						aria-controls={advancedId}
						onClick={() => setAdvanced(!advanced)}
					>
						{t("workflow.advancedNaming")}
					</Button>
					{!advanced && nameError && (
						<Text size="xs" c="red">
							{nameError}
						</Text>
					)}
				</Group>
				<Collapse expanded={advanced} keepMounted={false} id={advancedId}>
					<Stack gap="sm">
						<TextInput
							label={t("workflow.worktreeName")}
							description={t("workflow.worktreeNameHint")}
							placeholder={t("workflow.worktreeNameAuto")}
							value={worktreeName}
							onChange={(event) => setWorktreeName(event.currentTarget.value)}
							error={nameError}
							maxLength={WORKFLOW_LIMITS.worktreeNameBytes}
							disabled={action.isPending}
						/>
						<TextInput
							label={t("workflow.sessionTitle")}
							description={t("workflow.sessionTitleHint")}
							placeholder={cleanBranch || undefined}
							value={title}
							onChange={(event) => setTitle(event.currentTarget.value)}
							maxLength={WORKFLOW_LIMITS.title}
							disabled={action.isPending}
						/>
					</Stack>
				</Collapse>
				<Select
					label={t("workflow.inheritContext")}
					data={contextValues.map((value) => ({ value, label: t(`workflow.${value}`) }))}
					value={inheritContext}
					onChange={(value) => {
						if (value === "fresh" || value === "compressed" || value === "full")
							setInheritContext(value);
					}}
					description={inheritContext === "compressed" ? t("workflow.summary.hint") : undefined}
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
				<Select
					key={inheritModel ? `inherited:${inherited}` : "manual"}
					label={t("model")}
					data={modelOptions}
					value={inheritModel ? inherited : model}
					onChange={(value) => setModel(value ?? FOLLOW_DEFAULT_MODEL)}
					disabled={inheritModel || action.isPending}
					allowDeselect={false}
					searchable
					filter={modelOptionsFilter}
					limit={100}
					maxDropdownHeight={280}
					comboboxProps={{ withinPortal: false }}
				/>
				<Checkbox
					label={t("workflow.inheritPrompt")}
					checked={inheritPrompt}
					disabled={action.isPending}
					onChange={(event) => setInheritPrompt(event.currentTarget.checked)}
				/>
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
