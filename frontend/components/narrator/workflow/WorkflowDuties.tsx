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
	Textarea,
	TextInput,
} from "@mantine/core";
import {
	WORKFLOW_LIMITS,
	type WorkflowDuty,
	type WorkflowDutySettings,
	type WorkflowPreset,
} from "@shared/workflow";
import { IconPencil, IconTrash } from "@tabler/icons-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { workflowsApi } from "../../../lib/api/workflows";
import { describeApiError } from "../../../lib/api-error";
import { type RecentTabsScope, requireRecentTabsScope } from "../../../lib/recent-tabs-owner";
import { newWorkflowRequestId } from "../../../lib/workflow-ui";
import {
	useUpdateGlobalDutyPreset,
	useWorkflowPresets,
	validWorkflowName,
	validWorkflowText,
	type WorkflowPresetLibrary,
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
	const [editingGlobalPresets, setEditingGlobalPresets] = useState(false);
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
							<Button
								type="button"
								variant="default"
								disabled={disabled}
								onClick={() => setEditingGlobalPresets(true)}
							>
								{t("workflow.duties.editGlobalPresets")}
							</Button>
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
					<DutyEntryForm
						initial={editor.initial}
						library={library}
						disabled={disabled}
						onSave={saveDuty}
						onClose={closeEditor}
					/>
				)}
			</Modal>
			{showGlobalPresetsEditor && (
				<GlobalDutyPresetDialog
					opened={editingGlobalPresets}
					rootId={rootId}
					scope={scope}
					library={library}
					onClose={() => setEditingGlobalPresets(false)}
				/>
			)}
		</>
	);
}

function DutyEntryForm({
	initial,
	library,
	disabled,
	feedback,
	onSave,
	onClose,
}: {
	initial?: WorkflowDuty;
	library?: WorkflowPresetLibrary;
	disabled: boolean;
	feedback?: ReactNode;
	onSave: (duty: WorkflowDuty) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const [name, setName] = useState(initial?.name ?? "");
	const [text, setText] = useState(initial?.text ?? "");
	const validText = validWorkflowText(text);
	return (
		<Stack gap="sm">
			<TextInput
				label={t("workflow.duties.name")}
				value={name}
				maxLength={WORKFLOW_LIMITS.typeName}
				onChange={(event) => setName(event.currentTarget.value)}
				disabled={disabled}
				data-autofocus
				required
			/>
			<Textarea
				label={t("workflow.duties.text")}
				value={text}
				maxLength={WORKFLOW_LIMITS.ruleTextBytes}
				autosize
				minRows={3}
				maxRows={8}
				error={text.trim() && !validText ? t("workflow.presets.textLimit") : undefined}
				onChange={(event) => setText(event.currentTarget.value)}
				disabled={disabled}
				required
			/>
			{library && (
				<WorkflowPresetSave
					library={library}
					nameHint={name}
					disabled={disabled}
					draft={validText ? { kind: "duty", value: text.trim() } : undefined}
				/>
			)}
			{feedback}
			<Group justify="flex-end">
				<Button type="button" variant="default" onClick={onClose} disabled={disabled}>
					{t("common:cancel")}
				</Button>
				<Button
					type="button"
					disabled={disabled || !validWorkflowName(name) || !validText}
					onClick={() => onSave({ name: name.trim(), text: text.trim() })}
				>
					{initial ? t("common:save") : t("workflow.duties.confirmAdd")}
				</Button>
			</Group>
		</Stack>
	);
}

type GlobalDutyOption = { id: string; original: WorkflowDuty };

const globalDutyOptions = (presets: readonly WorkflowPreset[]): GlobalDutyOption[] =>
	presets.flatMap((preset) =>
		preset.scope === "global" && preset.kind === "duty"
			? [{ id: preset.id, original: { name: preset.name, text: preset.value } }]
			: [],
	);

function GlobalDutyPresetDialog({
	opened,
	rootId,
	scope,
	library,
	onClose,
}: {
	opened: boolean;
	rootId: string;
	scope: RecentTabsScope;
	library: WorkflowPresetLibrary;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const update = useUpdateGlobalDutyPreset(rootId, scope);
	const [editing, setEditing] = useState<(GlobalDutyOption & { version: number }) | null>(null);
	const options = globalDutyOptions(library.presets);
	const error = update.isError ? describeApiError(update.error, t) : null;
	const disabled = update.isPending || library.isFetching;
	const select = (option: GlobalDutyOption | undefined) => {
		update.reset();
		setEditing((current) => (option ? { ...option, version: (current?.version ?? 0) + 1 } : null));
	};
	const close = () => {
		select(undefined);
		onClose();
	};
	const reload = async () => {
		update.reset();
		const result = await library.refetch();
		if (!result.isSuccess || !editing) return;
		const option = globalDutyOptions(result.data.presets).find(({ id }) => id === editing.id);
		setEditing((current) => {
			if (current !== editing) return current;
			return option ? { ...option, version: editing.version + 1 } : null;
		});
	};

	return (
		<Modal
			opened={opened}
			stackId="workflow-global-duty-presets"
			title={t("workflow.duties.editGlobalPresets")}
			onClose={() => !update.isPending && close()}
			centered
		>
			<Stack gap="sm">
				<Text size="sm" c="dimmed">
					{t("workflow.duties.globalPresetHint")}
				</Text>
				{library.isPending && <Loader size="sm" />}
				{library.isError && (
					<Alert color="red" role="alert">
						{describeApiError(library.error, t).message}
						<Button
							variant="subtle"
							size="compact-xs"
							loading={library.isFetching}
							onClick={() => void reload()}
						>
							{t("workflow.presets.retry")}
						</Button>
					</Alert>
				)}
				{options.length > 0 ? (
					<Select
						label={t("workflow.duties.globalPreset")}
						placeholder={t("workflow.presets.choose")}
						data={options.map(({ id, original }) => ({ value: id, label: original.name }))}
						value={editing?.id ?? null}
						onChange={(id) => select(options.find((option) => option.id === id))}
						disabled={disabled}
						searchable
						comboboxProps={{ withinPortal: false }}
						data-autofocus
					/>
				) : (
					library.isSuccess && <Text size="sm">{t("workflow.duties.globalPresetsEmpty")}</Text>
				)}
				{editing && (
					<DutyEntryForm
						key={editing.version}
						initial={editing.original}
						disabled={disabled}
						onClose={close}
						onSave={(duty) =>
							update.mutate(
								{ presetId: editing.id, input: { ...duty, expected: editing.original } },
								{ onSuccess: close },
							)
						}
						feedback={
							error && (
								<Alert color="red" role="alert">
									{error.message}
									{error.code === "WORKFLOW_PRESET_CHANGED" && (
										<Button
											variant="subtle"
											size="compact-xs"
											loading={library.isFetching}
											onClick={() => void reload()}
										>
											{t("workflow.duties.reloadPreset")}
										</Button>
									)}
								</Alert>
							)
						}
					/>
				)}
			</Stack>
		</Modal>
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
