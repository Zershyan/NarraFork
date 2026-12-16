import {
	Alert,
	Button,
	Checkbox,
	Collapse,
	type ComboboxItem,
	Group,
	Loader,
	MultiSelect,
	Select,
	Stack,
	Text,
	Textarea,
	TextInput,
} from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { GIT_BRANCH_NAME_MAX, isValidGitBranchName } from "@shared/git-branches";
import { WORKTREE_REQUIREMENT_MAX } from "@shared/narrator-worktrees";
import {
	isValidWorkflowWorktreeName,
	isWorkflowBranchRef,
	WORKFLOW_LIMITS,
	type WorkflowBranchOptions,
	type WorkflowBranchRef,
	type WorkflowNode,
	type WorkflowWorktreeInput,
	type WorkflowWorktreeTaskInput,
	workflowDefaultInheritedConfig,
	workflowSessionConfigParts,
} from "@shared/workflow";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useAllModels } from "../../../hooks/useModels";
import {
	useWorkflowAction,
	useWorkflowBranches,
	useWorkflowWorktreeTaskAction,
} from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import { FOLLOW_DEFAULT_MODEL } from "../../../lib/constants";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { newWorkflowRequestId, type WorkflowPosition } from "../../../lib/workflow-ui";
import {
	validWorkflowDuties,
	type WorkflowDutyDraft,
	WorkflowDutyList,
	WorkflowDutyListModal,
	workflowDutiesInput,
} from "./WorkflowDuties";
import "./workflow-worktree-dialog.css";

type WorktreeSubmission =
	| { kind: "worktree"; input: WorkflowWorktreeInput }
	| { kind: "enqueue"; input: WorkflowWorktreeTaskInput };
type Context = NonNullable<WorkflowWorktreeInput["inheritContext"]>;
const contextValues = ["fresh", "compressed", "full"] as const;
const localRefPrefix = "refs/heads/";
const remoteRefPrefix = "refs/remotes/";
const sourceCommit = "HEAD";
const inheritSourceModel = "$workflow-source-model";
const branchSelectionErrors = [
	"WORKFLOW_BRANCH_CHECKED_OUT",
	"WORKFLOW_BRANCH_MISSING",
	"WORKFLOW_INVALID_BASE_BRANCH",
];
const aligned = {
	root: "nf-workflow-create-field",
	label: "nf-workflow-create-label",
	wrapper: "nf-workflow-create-input",
	description: "nf-workflow-create-description",
};
const dropdown = { withinPortal: true };

function branchChoices(
	branches: WorkflowBranchOptions["branches"],
	occupiedLabel: (branch: string) => string,
) {
	const local: ComboboxItem[] = [];
	const remote: ComboboxItem[] = [];
	const existing: ComboboxItem[] = [];
	for (const { ref, checkedOut } of branches) {
		const isLocal = ref.startsWith(localRefPrefix);
		const name = ref.slice(isLocal ? localRefPrefix.length : remoteRefPrefix.length);
		const option = { value: ref, label: name };
		if (isLocal) {
			local.push(option);
			existing.push(
				checkedOut ? { ...option, label: occupiedLabel(name), disabled: true } : option,
			);
		} else remote.push(option);
	}
	return { local, remote, existing };
}

function validBranch(branch: string) {
	return branch !== sourceCommit && isValidGitBranchName(branch);
}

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
	const enqueue = useWorkflowWorktreeTaskAction(rootId, scope);
	const attempt = useRef<(WorktreeSubmission & { signature: string }) | null>(null);
	const pending = useRef<AbortController | null>(null);
	const [busy, setBusy] = useState(false);
	const [creationPosition] = useState(position);
	const [failure, setFailure] = useState<unknown>();
	const [naming, setNaming] = useState<"requirement" | "manual">("requirement");
	const [requirement, setRequirement] = useState("");
	const [branch, setBranch] = useState("");
	const [attaching, setAttaching] = useState(false);
	const [existingRef, setExistingRef] = useState<string | null>(null);
	const [baseRef, setBaseRef] = useState<WorkflowBranchRef | typeof sourceCommit>(sourceCommit);
	const [worktreeName, setWorktreeName] = useState("");
	const [title, setTitle] = useState("");
	const [advanced, setAdvanced] = useState(false);
	const [duties, setDuties] = useState<WorkflowDutyDraft[]>([]);
	const advancedId = useId();
	const [inheritContext, setInheritContext] = useState<Context>("fresh");
	const [inheritPrompt, setInheritPrompt] = useState(false);
	const [inheritConfig, setInheritConfig] = useState<string[]>([...workflowDefaultInheritedConfig]);
	const [model, setModel] = useState(FOLLOW_DEFAULT_MODEL);
	useEffect(() => () => pending.current?.abort(), []);

	const inherited = source.model || FOLLOW_DEFAULT_MODEL;
	const inheritedLabel =
		allModels.find(({ value }) => value === inherited)?.label ??
		(inherited === FOLLOW_DEFAULT_MODEL ? t("workflow.defaultModel") : inherited);
	const { local, remote, existing } = branchChoices(branches.data?.branches ?? [], (branch) =>
		t("workflow.branchCheckedOut", { branch }),
	);
	const autoName = !attaching && naming === "requirement";
	const directBranch = attaching
		? (existingRef?.slice(localRefPrefix.length) ?? "")
		: branch.trim();
	const description = requirement.trim();
	const cleanTitle = title.trim();
	const nameError =
		worktreeName && !isValidWorkflowWorktreeName(worktreeName)
			? t("workflow.invalidWorktreeName", { max: WORKFLOW_LIMITS.worktreeNameBytes })
			: undefined;
	const fields = {
		...(!attaching && baseRef !== sourceCommit ? { baseRef } : {}),
		...(worktreeName && { worktreeName }),
		...(cleanTitle && { title: cleanTitle }),
		position: creationPosition,
		sourceId: source.id,
		inheritContext,
		inheritPrompt,
		inheritConfig: workflowSessionConfigParts.filter((part) => inheritConfig.includes(part)),
		...(model === inheritSourceModel ? { inheritModel: true } : { model }),
		...(duties.length ? { duties: workflowDutiesInput(duties) } : {}),
	} satisfies Omit<WorkflowWorktreeInput, "branch" | "requestId">;
	const signature = JSON.stringify([
		fields,
		attaching,
		autoName ? { description } : { directBranch },
	]);
	const previous = attempt.current?.signature === signature ? attempt.current : undefined;
	const listingReady = !branches.isFetching && !branches.isError;
	const selectionValid = attaching
		? listingReady && existing.some((item) => item.value === existingRef && !item.disabled)
		: baseRef === sourceCommit ||
			(listingReady && branches.data?.branches.some((item) => item.ref === baseRef));
	const valid =
		(autoName
			? !!description && description.length <= WORKTREE_REQUIREMENT_MAX
			: validBranch(directBranch)) &&
		(selectionValid || !!previous) &&
		validWorkflowDuties(duties) &&
		!nameError;
	const failureCode = failure instanceof ApiError ? failure.data?.code : undefined;
	const uncertain =
		!!previous &&
		(failureCode === "WORKFLOW_OPERATION_UNKNOWN" ||
			(!!failure && !(failure instanceof ApiError && failure.status > 0 && failure.status < 500)));
	const locked = busy || uncertain;
	const branchPicker = {
		searchable: true,
		allowDeselect: false,
		limit: 100,
		nothingFoundMessage: t("workflow.branchesNotFound"),
		comboboxProps: dropdown,
		classNames: aligned,
	};

	const submit = async () => {
		if (!valid || pending.current) return;
		const controller = new AbortController();
		pending.current = controller;
		setFailure(undefined);
		setBusy(true);
		const submission: WorktreeSubmission =
			previous ??
			(autoName
				? {
						kind: "enqueue",
						input: { ...fields, requirement: description, requestId: newWorkflowRequestId() },
					}
				: {
						kind: "worktree",
						input: {
							...fields,
							...(attaching ? { branchMode: "existing" } : {}),
							branch: directBranch,
							requestId: newWorkflowRequestId(),
						},
					});
		attempt.current = { ...submission, signature };
		try {
			if (submission.kind === "enqueue") {
				await enqueue.mutateAsync(submission);
				if (controller.signal.aborted) return;
				notifications.show({ message: t("workflow.worktreeTasks.accepted") });
				onClose();
				return;
			}
			const result = await action.mutateAsync(submission);
			if (controller.signal.aborted) return;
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
						(cleanTitle || submission.input.branch),
				);
			}
		} catch (error) {
			if (controller.signal.aborted) return;
			setFailure(error);
			if (!(error instanceof ApiError) || typeof error.data?.code !== "string") return;
			const code = error.data.code;
			if (
				branchSelectionErrors.includes(code) ||
				(submission.kind === "worktree" && code === "WORKFLOW_OPERATION_UNKNOWN")
			)
				void branches.refetch();
			if (
				branchSelectionErrors.includes(code) ||
				[
					"WORKFLOW_REQUEST_CONFLICT",
					"WORKFLOW_REQUEST_FAILED",
					"WORKFLOW_WORKTREE_EXISTS",
					"WORKFLOW_INHERIT_LIMIT",
					"WORKFLOW_SOURCE_CONFIG_CHANGED",
				].includes(code)
			)
				attempt.current = null;
		} finally {
			pending.current = null;
			if (!controller.signal.aborted) setBusy(false);
		}
	};
	const close = () => {
		if (pending.current) return;
		onClose();
	};

	return (
		<WorkflowDutyListModal
			opened
			onClose={close}
			title={
				derived ? t("workflow.deriveTitle", { title: source.title }) : t("workflow.createWorktree")
			}
			yOffset="4dvh"
		>
			<Stack
				className="nf-workflow-create"
				component="form"
				gap="sm"
				onSubmit={(event) => {
					event.preventDefault();
					void submit();
				}}
			>
				<Group justify="space-between" gap="xs">
					<Text size="sm" fw={600}>
						{t("workflow.basicInfo")}
					</Text>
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
				</Group>
				{attaching ? (
					<Select
						{...branchPicker}
						label={t("workflow.chooseLocalBranch")}
						data={existing}
						value={existingRef}
						onChange={setExistingRef}
						disabled={locked || branches.isError}
						required
					/>
				) : (
					<>
						<Select
							aria-label={t("workflow.branchNaming")}
							data={[
								{ value: "requirement", label: t("workflow.autoBranchName") },
								{ value: "manual", label: t("workflow.manualBranchName") },
							]}
							value={naming}
							onChange={(value) => {
								if (value === "requirement" || value === "manual") setNaming(value);
							}}
							allowDeselect={false}
							disabled={locked}
							comboboxProps={dropdown}
						/>
						{autoName ? (
							<Textarea
								aria-label={t("workflow.branchRequirement")}
								placeholder={t("workflow.branchRequirement")}
								value={requirement}
								onChange={(event) => setRequirement(event.currentTarget.value)}
								autosize
								minRows={3}
								maxRows={7}
								maxLength={WORKTREE_REQUIREMENT_MAX}
								disabled={locked}
								required
							/>
						) : (
							<TextInput
								aria-label={t("workflow.branch")}
								placeholder={t("workflow.branch")}
								value={branch}
								onChange={(event) => setBranch(event.currentTarget.value)}
								error={
									directBranch && !validBranch(directBranch)
										? t("workflow.invalidBranch")
										: undefined
								}
								maxLength={GIT_BRANCH_NAME_MAX}
								disabled={locked}
								required
							/>
						)}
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
							disabled={locked}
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
				<Select
					classNames={aligned}
					label={t("workflow.presetModel")}
					data={[
						{
							value: inheritSourceModel,
							label: t("workflow.inheritModel", { model: inheritedLabel }),
						},
						...groupedModels,
					]}
					value={model}
					onChange={(value) => setModel(value ?? FOLLOW_DEFAULT_MODEL)}
					disabled={locked}
					allowDeselect={false}
					searchable
					filter={modelOptionsFilter}
					limit={100}
					maxDropdownHeight={280}
					comboboxProps={dropdown}
				/>
				<Select
					classNames={aligned}
					label={t("workflow.inheritContext")}
					data={contextValues.map((value) => ({ value, label: t(`workflow.${value}`) }))}
					value={inheritContext}
					onChange={(value) => {
						if (value === "fresh" || value === "compressed" || value === "full")
							setInheritContext(value);
					}}
					description={inheritContext === "compressed" ? t("workflow.summary.hint") : undefined}
					disabled={locked}
					allowDeselect={false}
					comboboxProps={dropdown}
				/>
				<MultiSelect
					classNames={aligned}
					label={t("workflow.inheritConfig.label")}
					placeholder={inheritConfig.length ? undefined : t("workflow.inheritConfig.none")}
					data={workflowSessionConfigParts.map((value) => ({
						value,
						label: t(`workflow.inheritConfig.${value}`),
					}))}
					value={inheritConfig}
					onChange={setInheritConfig}
					disabled={locked}
					comboboxProps={dropdown}
				/>
				{!advanced && nameError && (
					<Text size="xs" c="red">
						{nameError}
					</Text>
				)}
				<Collapse expanded={advanced} keepMounted={false} id={advancedId}>
					<Stack gap="sm">
						<Checkbox
							label={t("workflow.existingBranch")}
							checked={attaching}
							onChange={(event) => setAttaching(event.currentTarget.checked)}
							disabled={locked}
						/>
						<TextInput
							label={t("workflow.worktreeName")}
							description={t("workflow.worktreeNameHint")}
							placeholder={t("workflow.worktreeNameAuto")}
							value={worktreeName}
							onChange={(event) => setWorktreeName(event.currentTarget.value)}
							error={nameError}
							maxLength={WORKFLOW_LIMITS.worktreeNameBytes}
							disabled={locked}
						/>
						<TextInput
							label={t("workflow.sessionTitle")}
							description={t("workflow.sessionTitleHint")}
							placeholder={autoName ? undefined : directBranch || undefined}
							value={title}
							onChange={(event) => setTitle(event.currentTarget.value)}
							maxLength={WORKFLOW_LIMITS.title}
							disabled={locked}
						/>
						<Checkbox
							label={t("workflow.inheritPrompt")}
							checked={inheritPrompt}
							onChange={(event) => setInheritPrompt(event.currentTarget.checked)}
							disabled={locked}
						/>
						<WorkflowDutyList
							rootId={rootId}
							scope={scope}
							duties={duties}
							onChange={setDuties}
							disabled={locked}
						/>
					</Stack>
				</Collapse>
				{failure != null && (
					<Alert color="red" role="alert" title={t("workflow.actionFailed")}>
						{uncertain
							? t(
									autoName
										? "workflow.worktreeTasks.submissionUncertain"
										: "workflow.worktreeCreationUncertain",
								)
							: describeApiError(failure, t).message}
					</Alert>
				)}
				<Group justify="flex-end">
					<Button type="button" variant="default" onClick={close} disabled={busy}>
						{t("common:cancel")}
					</Button>
					<Button type="submit" disabled={!valid} loading={busy}>
						{t(
							busy && autoName
								? "workflow.worktreeTasks.submitting"
								: uncertain
									? "workflow.retryWorktreeCreation"
									: "workflow.createWorktree",
						)}
					</Button>
				</Group>
			</Stack>
		</WorkflowDutyListModal>
	);
}
