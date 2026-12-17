import {
	Alert,
	Button,
	Group,
	Loader,
	Modal,
	Paper,
	Select,
	Stack,
	Text,
	Title,
} from "@mantine/core";
import type { WorkflowPreset } from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { describeApiError } from "../../../lib/api-error";
import { type RecentTabsScope, useRecentTabsScope } from "../../../lib/recent-tabs-owner";
import { WorkflowPresetForm } from "./WorkflowPresetForm";
import { useUpdateGlobalPreset, useWorkflowPresetList } from "./WorkflowPresets";

type PresetList = ReturnType<typeof useWorkflowPresetList>;
type PresetGroup = "rules" | "duty";
const ruleKinds = ["condition", "content"] as const;

function PresetQueryStatus({ library }: { library: PresetList }) {
	const { t } = useTranslation("narrators");
	if (library.isPending) return <Loader size="sm" />;
	if (!library.isError) return null;
	return (
		<Alert color="red" role="alert">
			{describeApiError(library.error, t).message}
			<Button
				variant="subtle"
				size="compact-xs"
				loading={library.isFetching}
				onClick={() => void library.refetch()}
			>
				{t("workflow.presets.retry")}
			</Button>
		</Alert>
	);
}

function GlobalPresetDialog({
	opened,
	target,
	scope,
	library,
	onClose,
}: {
	opened: boolean;
	target: WorkflowPreset | PresetGroup;
	scope: RecentTabsScope;
	library: PresetList;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const update = useUpdateGlobalPreset(scope);
	const [editor, setEditor] = useState({
		preset: typeof target === "string" ? undefined : target,
		version: 0,
	});
	const editing = editor.preset;
	const disabled = update.isPending || library.isFetching;
	const error = update.isError ? describeApiError(update.error, t) : null;
	const select = (preset?: WorkflowPreset) => {
		update.reset();
		setEditor(({ version }) => ({ preset, version: version + 1 }));
	};
	const close = () => {
		select();
		onClose();
	};
	const reload = async () => {
		if (!editing) return;
		const result = await library.refetch();
		if (!result.isSuccess) return;
		const latest = result.data.presets.find(
			(item) => item.id === editing.id && item.scope === "global" && item.kind === editing.kind,
		);
		if (!latest) return;
		update.reset();
		setEditor((current) =>
			current === editor ? { preset: latest, version: current.version + 1 } : current,
		);
	};
	const duties = target === "duty" || (typeof target !== "string" && target.kind === "duty");
	const options = library.presets.filter(
		(item) => item.scope === "global" && (item.kind === "duty") === duties,
	);
	const option = ({ id, name }: WorkflowPreset) => ({ value: id, label: name });
	return (
		<Modal
			opened={opened}
			stackId="workflow-global-presets"
			title={t("workflow.presets.editGlobal")}
			onClose={() => !update.isPending && close()}
			centered
		>
			<Stack gap="sm">
				<Text size="sm" c="dimmed">
					{t(duties ? "workflow.duties.globalPresetHint" : "workflow.presets.ruleHint")}
				</Text>
				<PresetQueryStatus library={library} />
				{typeof target === "string" &&
					(options.length ? (
						<Select
							label={t(duties ? "workflow.duties.globalPreset" : "workflow.presets.globalRule")}
							placeholder={t("workflow.presets.choose")}
							data={
								duties
									? options.map(option)
									: ruleKinds.flatMap((kind) => {
											const items = options.filter((preset) => preset.kind === kind).map(option);
											return items.length ? [{ group: t(`workflow.send.${kind}`), items }] : [];
										})
							}
							value={editing?.id ?? null}
							onChange={(id) => select(options.find((item) => item.id === id))}
							disabled={disabled}
							searchable
							comboboxProps={{ withinPortal: false }}
							data-autofocus
						/>
					) : (
						library.isSuccess && (
							<Text size="sm">
								{t(duties ? "workflow.duties.globalPresetsEmpty" : "workflow.presets.rulesEmpty")}
							</Text>
						)
					))}
				{editing && (
					<WorkflowPresetForm
						key={editor.version}
						preset={editing}
						disabled={disabled}
						onClose={close}
						onSave={(input) => update.mutate({ presetId: editing.id, input }, { onSuccess: close })}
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
											{t("workflow.presets.reload")}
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

export function WorkflowGlobalPresetButton({
	group,
	scope,
	library,
	disabled,
}: {
	group: PresetGroup;
	scope: RecentTabsScope;
	library: PresetList;
	disabled: boolean;
}) {
	const { t } = useTranslation("narrators");
	const [opened, setOpened] = useState(false);
	return (
		<>
			<Button type="button" variant="default" disabled={disabled} onClick={() => setOpened(true)}>
				{t("workflow.presets.editGlobal")}
			</Button>
			<GlobalPresetDialog
				key={`${scope.userId}:${scope.authGeneration}:${scope.accessGeneration}`}
				opened={opened}
				target={group}
				scope={scope}
				library={library}
				onClose={() => setOpened(false)}
			/>
		</>
	);
}

export function WorkflowGlobalPresets() {
	const scope = useRecentTabsScope();
	if (!scope) return <Loader size="sm" />;
	return (
		<PersonalPresets
			key={`${scope.userId}:${scope.authGeneration}:${scope.accessGeneration}`}
			scope={scope}
		/>
	);
}

function PersonalPresets({ scope }: { scope: RecentTabsScope }) {
	const { t } = useTranslation("narrators");
	const library = useWorkflowPresetList(null, scope);
	const [editing, setEditing] = useState<WorkflowPreset>();
	const presets = library.presets.filter((preset) => preset.scope === "global");
	const rows = (kind: WorkflowPreset["kind"]) => {
		const items = presets.filter((preset) => preset.kind === kind);
		if (!items.length)
			return (
				<Text size="sm" c="dimmed">
					{t("workflow.presets.empty")}
				</Text>
			);
		return items.map((preset) => {
			const { value } = preset;
			const preview =
				typeof value === "string"
					? value
					: value.kind === "custom"
						? value.text
						: t(`workflow.send.${value.kind}`);
			return (
				<Paper key={preset.id} p="sm" withBorder>
					<Group wrap="nowrap" gap="sm">
						<Stack gap={2} flex={1} miw={0}>
							<Text size="sm" fw={500} truncate title={preset.name}>
								{preset.name}
							</Text>
							<Text size="sm" c="dimmed" lineClamp={2} style={{ overflowWrap: "anywhere" }}>
								{preview}
							</Text>
						</Stack>
						<Button
							size="compact-sm"
							variant="subtle"
							aria-label={t("workflow.presets.editItem", { name: preset.name })}
							onClick={() => setEditing(preset)}
						>
							{t("common:edit")}
						</Button>
					</Group>
				</Paper>
			);
		});
	};
	return (
		<Stack gap="lg">
			<PresetQueryStatus library={library} />
			{library.data && (
				<>
					<Stack gap="xs">
						<Title order={3}>{t("workflow.presets.rules")}</Title>
						<Text size="sm" c="dimmed">
							{t("workflow.presets.ruleHint")}
						</Text>
						{presets.some(({ kind }) => kind !== "duty") ? (
							ruleKinds.map((kind) => (
								<Stack key={kind} gap="xs">
									<Title order={4}>{t(`workflow.send.${kind}`)}</Title>
									{rows(kind)}
								</Stack>
							))
						) : (
							<Text size="sm">{t("workflow.presets.rulesEmpty")}</Text>
						)}
					</Stack>
					<Stack gap="xs">
						<Title order={3}>{t("workflow.duties.title")}</Title>
						<Text size="sm" c="dimmed">
							{t("workflow.duties.globalPresetHint")}
						</Text>
						{presets.some(({ kind }) => kind === "duty") ? (
							rows("duty")
						) : (
							<Text size="sm">{t("workflow.duties.globalPresetsEmpty")}</Text>
						)}
					</Stack>
				</>
			)}
			{editing && (
				<GlobalPresetDialog
					opened
					target={editing}
					scope={scope}
					library={library}
					onClose={() => setEditing(undefined)}
				/>
			)}
		</Stack>
	);
}
