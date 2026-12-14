import {
	Alert,
	Button,
	Checkbox,
	Collapse,
	type ComboboxItem,
	Group,
	Input,
	Loader,
	Modal,
	SegmentedControl,
	Select,
	Stack,
	Text,
	TextInput,
} from "@mantine/core";
import { GIT_BRANCH_NAME_MAX, isValidGitBranchName } from "@shared/git-branches";
import {
	isValidWorkflowWorktreeName,
	isWorkflowBranchRef,
	WORKFLOW_LIMITS,
	type WorkflowBranchRef,
	type WorkflowNode,
	type WorkflowWorktreeBranchMode,
	type WorkflowWorktreeInput,
} from "@shared/workflow";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAllModels } from "../../../hooks/useModels";
import { useWorkflowAction, useWorkflowBranches } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import { FOLLOW_DEFAULT_MODEL } from "../../../lib/constants";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { type WorkflowPosition, workflowRequestId } from "../../../lib/workflow-ui";
import {
	validWorkflowDuties,
	type WorkflowDutyDraft,
	WorkflowDutyFields,
	workflowDutiesInput,
} from "./WorkflowDuties";

type Context = NonNullable<WorkflowWorktreeInput["inheritContext"]>;
const contextValues: Context[] = ["fresh", "compressed", "full"];
const localRefPrefix = "refs/heads/";
const remoteRefPrefix = "refs/remotes/";
const sourceCommit = "HEAD";
const branchSelectionErrors = [
	"WORKFLOW_BRANCH_CHECKED_OUT",
	"WORKFLOW_BRANCH_MISSING",
	"WORKFLOW_INVALID_BASE_BRANCH",
];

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
	const branches = useWorkflowBranches(rootId, scope);
	const request = useRef<{ signature: string; id: string } | null>(null);
	const [branchMode, setBranchMode] = useState<WorkflowWorktreeBranchMode>("new");
	const [branch, setBranch] = useState("");
	const [existingRef, setExistingRef] = useState<string | null>(null);
	const [baseRef, setBaseRef] = useState<WorkflowBranchRef | typeof sourceCommit>(sourceCommit);
	const [worktreeName, setWorktreeName] = useState("");
	const [title, setTitle] = useState("");
	const [advanced, setAdvanced] = useState(false);
	const [duties, setDuties] = useState<WorkflowDutyDraft[]>([]);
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
	const local: ComboboxItem[] = [];
	const remote: ComboboxItem[] = [];
	const existing: ComboboxItem[] = [];
	for (const entry of branches.data?.branches ?? []) {
		const isLocal = entry.ref.startsWith(localRefPrefix);
		const name = entry.ref.slice(isLocal ? localRefPrefix.length : remoteRefPrefix.length);
		const option = { value: entry.ref, label: name };
		if (isLocal) {
			local.push(option);
			existing.push(
				entry.checkedOut
					? { ...option, label: t("workflow.branchCheckedOut", { branch: name }), disabled: true }
					: option,
			);
		} else remote.push(option);
	}
	const attaching = branchMode === "existing";
	const cleanBranch = attaching ? (existingRef?.slice(localRefPrefix.length) ?? "") : branch.trim();
	const cleanTitle = title.trim();
	const branchValid = cleanBranch !== "HEAD" && isValidGitBranchName(cleanBranch);
	const listingReady = !branches.isFetching && !branches.isError;
	const selectionValid = attaching
		? listingReady && existing.some((item) => item.value === existingRef && !item.disabled)
		: baseRef === sourceCommit ||
			(listingReady && branches.data?.branches.some((item) => item.ref === baseRef));
	const nameError =
		worktreeName && !isValidWorkflowWorktreeName(worktreeName)
			? t("workflow.invalidWorktreeName", { max: WORKFLOW_LIMITS.worktreeNameBytes })
			: undefined;
	const fields = {
		branch: cleanBranch,
		...(attaching ? { branchMode } : baseRef !== sourceCommit ? { baseRef } : {}),
		...(worktreeName && { worktreeName }),
		...(cleanTitle && { title: cleanTitle }),
		position,
		sourceId: source.id,
		inheritContext,
		inheritModel,
		inheritPrompt,
		...(duties.length ? { duties: workflowDutiesInput(duties) } : {}),
		...(!inheritModel && { model }),
	};
	const retryingRequest = action.isError && request.current?.signature === JSON.stringify(fields);
	const valid =
		branchValid &&
		(selectionValid || retryingRequest) &&
		validWorkflowDuties(duties) &&
		!nameError &&
		cleanTitle.length <= WORKFLOW_LIMITS.title;
	const branchPicker = {
		searchable: true,
		allowDeselect: false,
		limit: 100,
		nothingFoundMessage: t("workflow.branchesNotFound"),
		comboboxProps: { withinPortal: false },
	};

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
								if (!(error instanceof ApiError)) return;
								const code = error.data?.code;
								if (code === "WORKFLOW_REQUEST_FAILED") request.current = null;
								if (code === "WORKFLOW_OPERATION_UNKNOWN") void branches.refetch();
								if (typeof code === "string" && branchSelectionErrors.includes(code)) {
									request.current = null;
									void branches.refetch();
								}
							},
						},
					);
				}}
			>
				<Input.Wrapper label={t("workflow.branchMode")}>
					<SegmentedControl
						aria-label={t("workflow.branchMode")}
						fullWidth
						data={[
							{ value: "new", label: t("workflow.newBranch") },
							{ value: "existing", label: t("workflow.existingBranch") },
						]}
						value={branchMode}
						onChange={(value) => {
							if (value === "new" || value === "existing") setBranchMode(value);
						}}
						disabled={action.isPending}
					/>
				</Input.Wrapper>
				{attaching ? (
					<Select
						{...branchPicker}
						label={t("workflow.chooseLocalBranch")}
						data={existing}
						value={existingRef}
						onChange={setExistingRef}
						disabled={action.isPending || branches.isError}
						required
					/>
				) : (
					<>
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
						<Select
							{...branchPicker}
							label={t("workflow.baseBranch")}
							description={t("workflow.baseBranchHint")}
							data={[
								{ value: sourceCommit, label: t("workflow.sourceCommit") },
								...(local.length ? [{ group: t("workflow.localBranches"), items: local }] : []),
								...(remote.length ? [{ group: t("workflow.remoteBranches"), items: remote }] : []),
							]}
							value={baseRef}
							onChange={(value) => {
								if (value === sourceCommit || (value && isWorkflowBranchRef(value)))
									setBaseRef(value);
							}}
							disabled={action.isPending}
						/>
					</>
				)}
				{branches.isFetching && (
					<Group gap="xs" role="status">
						<Loader size="xs" />
						<Text size="xs">{t("workflow.branchesLoading")}</Text>
					</Group>
				)}
				{branches.isError && (
					<Group gap="xs" role="alert">
						<Text size="xs" c="red">
							{t("workflow.branchesLoadFailed")}
						</Text>
						<Button
							type="button"
							variant="subtle"
							size="compact-xs"
							onClick={() => void branches.refetch()}
						>
							{t("workflow.retry")}
						</Button>
					</Group>
				)}
				{branches.data?.truncated && (
					<Text size="xs" c="dimmed">
						{t("workflow.branchesTruncated")}
					</Text>
				)}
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
						<WorkflowDutyFields
							rootId={rootId}
							scope={scope}
							duties={duties}
							onChange={setDuties}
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
