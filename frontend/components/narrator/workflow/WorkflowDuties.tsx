import {
	ActionIcon,
	Alert,
	Button,
	Fieldset,
	Group,
	Loader,
	Modal,
	Select,
	Stack,
	Textarea,
	TextInput,
} from "@mantine/core";
import { WORKFLOW_LIMITS, type WorkflowDuty, type WorkflowDutySettings } from "@shared/workflow";
import { IconX } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { workflowsApi } from "../../../lib/api/workflows";
import { describeApiError } from "../../../lib/api-error";
import { type RecentTabsScope, requireRecentTabsScope } from "../../../lib/recent-tabs-owner";
import { newWorkflowRequestId } from "../../../lib/workflow-ui";
import {
	useWorkflowPresets,
	validWorkflowName,
	validWorkflowText,
	WorkflowPresetSave,
	workflowPresetGroups,
} from "./WorkflowPresets";

export type WorkflowDutyDraft = WorkflowDuty & { key: string };
const toDraft = (duty: WorkflowDuty): WorkflowDutyDraft => ({
	...duty,
	key: newWorkflowRequestId(),
});
export const validWorkflowDuties = (duties: WorkflowDutyDraft[]) =>
	duties.every(({ name, text }) => validWorkflowName(name) && validWorkflowText(text));
export const workflowDutiesInput = (duties: WorkflowDutyDraft[]) =>
	duties.map(({ name, text }) => ({ name: name.trim(), text: text.trim() }));

export function WorkflowDutyFields({
	rootId,
	scope,
	duties,
	onChange,
	disabled,
}: {
	rootId: string;
	scope: RecentTabsScope;
	duties: WorkflowDutyDraft[];
	onChange: (duties: WorkflowDutyDraft[]) => void;
	disabled: boolean;
}) {
	const { t } = useTranslation("narrators");
	const library = useWorkflowPresets(rootId, scope);
	const presets = library.presets.filter((preset) => preset.kind === "duty");
	const full = duties.length >= WORKFLOW_LIMITS.duties;
	const update = (key: string, patch: Partial<WorkflowDuty>) =>
		onChange(duties.map((duty) => (duty.key === key ? { ...duty, ...patch } : duty)));
	return (
		<Fieldset legend={t("workflow.duties.title")} disabled={disabled}>
			<Stack gap="xs">
				<Select
					label={t("workflow.duties.selectPreset")}
					placeholder={t("workflow.presets.choose")}
					data={workflowPresetGroups(presets, t)}
					value={null}
					searchable
					comboboxProps={{ withinPortal: false }}
					disabled={full || library.isFetching || !presets.length}
					onChange={(id) => {
						const preset = presets.find((item) => `preset:${item.id}` === id);
						if (
							preset &&
							!full &&
							!duties.some(({ name, text }) => name === preset.name && text === preset.value)
						) {
							onChange([...duties, toDraft({ name: preset.name, text: preset.value })]);
						}
					}}
				/>
				{library.isError && (
					<Button
						type="button"
						variant="subtle"
						size="compact-xs"
						onClick={() => void library.refetch()}
					>
						{t("workflow.presets.retry")}
					</Button>
				)}
				{duties.map(({ key, name, text }) => (
					<Stack key={key} gap={4}>
						<Group gap="xs" align="end" wrap="nowrap">
							<TextInput
								flex={1}
								label={t("workflow.duties.name")}
								value={name}
								maxLength={WORKFLOW_LIMITS.typeName}
								onChange={(event) => update(key, { name: event.currentTarget.value })}
							/>
							<ActionIcon
								type="button"
								variant="subtle"
								color="gray"
								aria-label={t("workflow.duties.remove")}
								title={t("workflow.duties.remove")}
								onClick={() => onChange(duties.filter((duty) => duty.key !== key))}
							>
								<IconX size={16} />
							</ActionIcon>
						</Group>
						<Textarea
							label={t("workflow.duties.text")}
							value={text}
							maxLength={WORKFLOW_LIMITS.ruleTextBytes}
							autosize
							minRows={2}
							maxRows={5}
							error={
								text.trim() && !validWorkflowText(text)
									? t("workflow.presets.textLimit")
									: undefined
							}
							onChange={(event) => update(key, { text: event.currentTarget.value })}
						/>
						<WorkflowPresetSave
							library={library}
							nameHint={name}
							disabled={disabled}
							draft={validWorkflowText(text) ? { kind: "duty", value: text.trim() } : undefined}
						/>
					</Stack>
				))}
				<Group>
					<Button
						type="button"
						variant="light"
						size="compact-sm"
						disabled={full}
						onClick={() => onChange([...duties, toDraft({ name: "", text: "" })])}
					>
						{t("workflow.duties.add")}
					</Button>
				</Group>
			</Stack>
		</Fieldset>
	);
}

export function WorkflowDutyDialog({
	rootId,
	memberId,
	scope,
	onClose,
}: {
	rootId: string;
	memberId: string;
	scope: RecentTabsScope;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const query = useQuery({
		queryKey: ["workflow-duties", scope, rootId, memberId],
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			const settings = await workflowsApi.duties(rootId, memberId, signal);
			requireRecentTabsScope(scope);
			return settings;
		},
		refetchOnMount: "always",
		retry: false,
	});
	const save = useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: async ({ revision, duties }: WorkflowDutySettings) => {
			requireRecentTabsScope(scope);
			const settings = await workflowsApi.changeDuties(rootId, memberId, revision, duties);
			requireRecentTabsScope(scope);
			return settings;
		},
		onSuccess: onClose,
	});
	return (
		<Modal
			opened
			title={t("workflow.duties.settings")}
			onClose={() => !save.isPending && onClose()}
		>
			<Stack gap="sm">
				{query.isError ? (
					<Alert color="red" role="alert">
						{describeApiError(query.error, t).message}
						<Button type="button" variant="subtle" onClick={() => void query.refetch()}>
							{t("workflow.reloadRules")}
						</Button>
					</Alert>
				) : query.data ? (
					<DutyEditor
						key={query.data.revision}
						initial={query.data}
						rootId={rootId}
						scope={scope}
						disabled={save.isPending}
						onSave={save.mutate}
						onClose={onClose}
					/>
				) : (
					<Loader size="sm" />
				)}
				{save.isError && (
					<Alert color="red" role="alert">
						{describeApiError(save.error, t).message}
						<Button
							type="button"
							variant="subtle"
							onClick={() => {
								save.reset();
								void query.refetch();
							}}
						>
							{t("workflow.reloadRules")}
						</Button>
					</Alert>
				)}
			</Stack>
		</Modal>
	);
}

function DutyEditor({
	initial,
	rootId,
	scope,
	disabled,
	onSave,
	onClose,
}: {
	initial: WorkflowDutySettings;
	rootId: string;
	scope: RecentTabsScope;
	disabled: boolean;
	onSave: (value: WorkflowDutySettings) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const [duties, setDuties] = useState(() => initial.duties.map(toDraft));
	return (
		<>
			<WorkflowDutyFields
				rootId={rootId}
				scope={scope}
				duties={duties}
				onChange={setDuties}
				disabled={disabled}
			/>
			<Group justify="flex-end">
				<Button variant="default" onClick={onClose} disabled={disabled}>
					{t("common:cancel")}
				</Button>
				<Button
					onClick={() =>
						onSave({ revision: initial.revision, duties: workflowDutiesInput(duties) })
					}
					loading={disabled}
					disabled={!validWorkflowDuties(duties)}
				>
					{t("common:save")}
				</Button>
			</Group>
		</>
	);
}
