import {
	ActionIcon,
	Alert,
	Button,
	Fieldset,
	Group,
	Loader,
	Modal,
	type ModalProps,
	Paper,
	Select,
	Stack,
	Text,
} from "@mantine/core";
import { WORKFLOW_LIMITS, type WorkflowDuty, type WorkflowDutySettings } from "@shared/workflow";
import { IconPencil, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { workflowsApi } from "../../../lib/api/workflows";
import { describeApiError } from "../../../lib/api-error";
import { type RecentTabsScope, requireRecentTabsScope } from "../../../lib/recent-tabs-owner";
import { newWorkflowRequestId } from "../../../lib/workflow-ui";
import { WorkflowGlobalPresetButton } from "./WorkflowGlobalPresets";
import { WorkflowPresetForm } from "./WorkflowPresetForm";
import {
	useWorkflowPresets,
	validWorkflowName,
	validWorkflowText,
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

export function WorkflowDutyListModal(props: ModalProps) {
	return (
		<Modal.Stack>
			<Modal {...props} stackId="workflow-duty-list" />
		</Modal.Stack>
	);
}

export function WorkflowDutyList({
	rootId,
	scope,
	duties,
	onChange,
	disabled,
	showGlobalPresetsEditor = false,
}: {
	rootId: string;
	scope: RecentTabsScope;
	duties: WorkflowDutyDraft[];
	onChange: (duties: WorkflowDutyDraft[]) => void;
	disabled: boolean;
	showGlobalPresetsEditor?: boolean;
}) {
	const { t } = useTranslation("narrators");
	const library = useWorkflowPresets(rootId, scope);
	const presets = library.presets.filter((preset) => preset.kind === "duty");
	const full = duties.length >= WORKFLOW_LIMITS.duties;
	const [editor, setEditor] = useState<{ initial?: WorkflowDutyDraft } | null>(null);
	const closeEditor = () => setEditor(null);
	const saveDuty = (duty: WorkflowDuty) => {
		if (!editor || disabled) return;
		const key = editor.initial?.key;
		if (key) onChange(duties.map((item) => (item.key === key ? { ...duty, key } : item)));
		else if (!full) onChange([...duties, toDraft(duty)]);
		closeEditor();
	};
	return (
		<>
			<Fieldset legend={t("workflow.duties.title")} disabled={disabled}>
				<Stack gap="xs">
					<Group align="flex-end" gap="xs">
						<Select
							style={{ flex: "1 1 12rem" }}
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
						{showGlobalPresetsEditor && (
							<WorkflowGlobalPresetButton
								group="duty"
								scope={scope}
								library={library}
								disabled={disabled}
							/>
						)}
					</Group>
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
					{duties.length > 0 && (
						<Stack component="ul" gap="xs" m={0} p={0} style={{ listStyle: "none" }}>
							{duties.map((duty) => (
								<Paper component="li" key={duty.key} p="xs" withBorder>
									<Group gap="xs" align="flex-start" wrap="nowrap">
										<Stack gap={2} miw={0} flex={1}>
											<Text size="sm" fw={500} title={duty.name} truncate>
												{duty.name}
											</Text>
											<Text
												size="xs"
												c="dimmed"
												lineClamp={2}
												style={{ overflowWrap: "anywhere", whiteSpace: "pre-line" }}
											>
												{duty.text}
											</Text>
										</Stack>
										<Group gap={4} wrap="nowrap">
											<ActionIcon
												type="button"
												variant="subtle"
												color="gray"
												aria-label={t("workflow.duties.editItem", { name: duty.name })}
												title={t("common:edit")}
												onClick={() => setEditor({ initial: duty })}
											>
												<IconPencil size={16} />
											</ActionIcon>
											<ActionIcon
												type="button"
												variant="subtle"
												color="red"
												aria-label={t("workflow.duties.remove", { name: duty.name })}
												title={t("common:delete")}
												onClick={() => onChange(duties.filter(({ key }) => key !== duty.key))}
											>
												<IconTrash size={16} />
											</ActionIcon>
										</Group>
									</Group>
								</Paper>
							))}
						</Stack>
					)}
					<Group>
						<Button
							type="button"
							variant="light"
							size="compact-sm"
							disabled={full}
							onClick={() => setEditor({})}
						>
							{t("workflow.duties.add")}
						</Button>
					</Group>
				</Stack>
			</Fieldset>
			<Modal
				opened={editor !== null}
				stackId="workflow-duty-entry"
				title={t(editor?.initial ? "workflow.duties.edit" : "workflow.duties.add")}
				onClose={closeEditor}
				centered
			>
				{editor && (
					<WorkflowPresetForm
						initial={editor.initial}
						library={library}
						disabled={disabled}
						onSave={saveDuty}
						onClose={closeEditor}
					/>
				)}
			</Modal>
		</>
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
		<WorkflowDutyListModal
			key={query.isError ? "error" : query.data?.revision}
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
		</WorkflowDutyListModal>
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
			<WorkflowDutyList
				rootId={rootId}
				scope={scope}
				duties={duties}
				onChange={setDuties}
				disabled={disabled}
				showGlobalPresetsEditor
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
