import {
	Alert,
	Button,
	Fieldset,
	Group,
	Select,
	Stack,
	Switch,
	Text,
	Textarea,
} from "@mantine/core";
import {
	WORKFLOW_LIMITS,
	type WorkflowGraph,
	type WorkflowNode,
	type WorkflowSendCondition,
	type WorkflowSendContent,
	type WorkflowSendRule,
	workflowConditionPresets,
	workflowContentPresets,
} from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import {
	isWorkflowConnectionMember,
	type WorkflowDirectionDraft,
	type WorkflowDirectionDrafts,
	workflowDirectionDraft,
	workflowDirections,
	workflowPairEdges,
	workflowPairVersion,
} from "../../../lib/workflow-ui";
import {
	useWorkflowPresets,
	validWorkflowText,
	type WorkflowPresetLibrary,
	WorkflowPresetSave,
	workflowPresetGroups,
} from "./WorkflowPresets";

const conditions = workflowConditionPresets.map((kind) => ({ kind }));
const contents = workflowContentPresets.map((kind) => ({ kind }));

function validChoice(value: WorkflowSendCondition | WorkflowSendContent | undefined) {
	return !!value && (value.kind !== "custom" || validWorkflowText(value.text));
}

export function WorkflowDirectionForm({
	first,
	second,
	graph,
	scope,
	startOutgoing,
	onBusy,
	onCancel,
	onSaved,
}: {
	first: WorkflowNode;
	second: WorkflowNode;
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	startOutgoing: boolean;
	onBusy: (busy: boolean) => void;
	onCancel: () => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(graph.rootId, scope);
	const library = useWorkflowPresets(graph.rootId, scope);
	const [outgoing, incoming] = workflowPairEdges(graph.edges, first.id, second.id);
	const currentPair = workflowPairVersion(graph.edges, first.id, second.id);
	const [version, setVersion] = useState({ revision: graph.revision, pair: currentPair });
	const [conflict, setConflict] = useState(false);
	const [drafts, setDrafts] = useState<WorkflowDirectionDrafts>(() => [
		workflowDirectionDraft(outgoing, startOutgoing),
		workflowDirectionDraft(incoming),
	]);
	const needsReload =
		conflict || version.pair !== currentPair || version.revision !== graph.revision;
	const disabled =
		action.isPending ||
		!graph.canWrite ||
		!isWorkflowConnectionMember(first) ||
		!isWorkflowConnectionMember(second);
	const valid = drafts.every(
		({ enabled, prompt, condition, content }) =>
			!enabled || !!prompt || (validChoice(condition) && validChoice(content)),
	);
	const patch = (index: 0 | 1, next: Partial<WorkflowDirectionDraft>) =>
		setDrafts(([a, b]) => (index === 0 ? [{ ...a, ...next }, b] : [a, { ...b, ...next }]));
	const submit = async () => {
		if (disabled || needsReload || !valid) return;
		onBusy(true);
		try {
			await action.mutateAsync({
				kind: "patch",
				input: {
					kind: "edges",
					expectedRevision: version.revision,
					firstId: first.id,
					secondId: second.id,
					directions: workflowDirections(first, second, drafts),
				},
			});
			onSaved();
		} catch (error) {
			if (error instanceof ApiError && error.data?.code === "WORKFLOW_CONFLICT") setConflict(true);
		} finally {
			onBusy(false);
		}
	};
	return (
		<Stack gap="sm">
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
			{(
				[
					[0, first, second],
					[1, second, first],
				] as const
			).map(([index, from, to]) => {
				const draft = drafts[index];
				return (
					<Fieldset
						key={from.id}
						legend={t("workflow.direction", { from: from.title, to: to.title })}
						disabled={disabled}
					>
						<Stack gap="xs">
							<Switch
								label={t("workflow.directionEnabled")}
								checked={draft.enabled}
								onChange={(event) => patch(index, { enabled: event.currentTarget.checked })}
							/>
							{!draft.enabled ? null : draft.prompt ? (
								<Alert title={t("workflow.legacyRule")}>
									<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
										{draft.prompt}
									</Text>
									<Button
										type="button"
										size="compact-sm"
										mt="xs"
										variant="light"
										onClick={() => patch(index, { prompt: "", typeId: null })}
									>
										{t("workflow.replaceLegacyRule")}
									</Button>
								</Alert>
							) : (
								<>
									<RuleChoice
										key={`condition:${version.revision}`}
										kind="condition"
										value={draft.condition}
										library={library}
										disabled={disabled}
										builtin={conditions}
										onChange={(condition) => patch(index, { condition })}
									/>
									<RuleChoice
										key={`content:${version.revision}`}
										kind="content"
										value={draft.content}
										library={library}
										disabled={disabled}
										builtin={contents}
										onChange={(content) => patch(index, { content })}
									/>
								</>
							)}
						</Stack>
					</Fieldset>
				);
			})}
			{needsReload && (
				<Alert color="yellow" role="status">
					{t("workflow.ruleConflict")}
					<Button
						type="button"
						variant="subtle"
						onClick={() => {
							setDrafts([
								workflowDirectionDraft(outgoing, startOutgoing),
								workflowDirectionDraft(incoming),
							]);
							setVersion({ revision: graph.revision, pair: currentPair });
							setConflict(false);
							action.reset();
						}}
					>
						{t("workflow.reloadRules")}
					</Button>
				</Alert>
			)}
			{action.isError && !needsReload && (
				<Alert color="red" role="alert">
					{describeApiError(action.error, t).message}
				</Alert>
			)}
			<Group justify="flex-end">
				<Button variant="default" onClick={onCancel} disabled={action.isPending}>
					{t("common:cancel")}
				</Button>
				<Button
					data-workflow-save-rule
					onClick={() => void submit()}
					disabled={disabled || needsReload || !valid}
					loading={action.isPending}
				>
					{t("common:save")}
				</Button>
			</Group>
		</Stack>
	);
}

type Choice<K extends keyof WorkflowSendRule> = WorkflowSendRule[K];

function RuleChoice<K extends "condition" | "content">({
	kind,
	value,
	onChange,
	builtin,
	library,
	disabled,
}: {
	kind: K;
	value: Choice<K> | undefined;
	onChange: (value: Choice<K> | undefined) => void;
	builtin: Array<Choice<K>>;
	library: WorkflowPresetLibrary;
	disabled: boolean;
}) {
	const { t } = useTranslation("narrators");
	const [picked, setPicked] = useState<string>();
	const presets = library.presets.filter((item) => item.kind === kind);
	const selectedPreset = picked && presets.find(({ id }) => picked === `preset:${id}`);
	const current = selectedPreset ? picked : (value?.kind ?? null);
	const custom = value?.kind === "custom" && current === "custom";
	const label = t(`workflow.send.${kind}`);
	const draft =
		validChoice(value) && value
			? kind === "condition"
				? ({ kind: "condition", value: value as WorkflowSendCondition } as const)
				: ({ kind: "content", value: value as WorkflowSendContent } as const)
			: undefined;
	return (
		<Stack gap={4} data-workflow-rule-field={kind}>
			<Select
				label={label}
				placeholder={t("workflow.presets.choose")}
				searchable
				disabled={disabled}
				comboboxProps={{ withinPortal: true }}
				value={current}
				data={[
					{
						group: t("workflow.presets.builtin"),
						items: builtin.map(({ kind }) => ({ value: kind, label: t(`workflow.send.${kind}`) })),
					},
					...workflowPresetGroups(presets, t),
					{ value: "custom", label: t("workflow.send.custom") },
				]}
				onChange={(option) => {
					const preset = presets.find(({ id }) => `preset:${id}` === option);
					setPicked(preset ? (option ?? undefined) : undefined);
					if (preset) onChange(preset.value as Choice<K>);
					else if (option === "custom")
						onChange({
							kind: "custom",
							text: value?.kind === "custom" ? value.text : "",
						} as Choice<K>);
					else onChange(builtin.find(({ kind }) => kind === option));
				}}
			/>
			{value?.kind === "conclusionToTrigger" && (
				<Text size="xs" c="dimmed">
					{t("workflow.send.triggerHint")}
				</Text>
			)}
			{custom && (
				<Textarea
					label={t("workflow.send.customText", { field: label })}
					description={t("workflow.send.customTriggerHint")}
					value={value.text}
					maxLength={WORKFLOW_LIMITS.ruleTextBytes}
					autosize
					minRows={2}
					maxRows={6}
					error={
						value.text.trim() && !validWorkflowText(value.text)
							? t("workflow.presets.textLimit")
							: undefined
					}
					onChange={(event) =>
						onChange({ kind: "custom", text: event.currentTarget.value } as Choice<K>)
					}
				/>
			)}
			<WorkflowPresetSave library={library} draft={draft} disabled={disabled} />
		</Stack>
	);
}
