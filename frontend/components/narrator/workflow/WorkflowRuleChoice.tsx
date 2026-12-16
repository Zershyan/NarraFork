import { Select, Stack, Text, Textarea } from "@mantine/core";
import {
	sameWorkflowPresetValue,
	WORKFLOW_LIMITS,
	type WorkflowPreset,
	type WorkflowSendCondition,
	type WorkflowSendContent,
	type WorkflowSendRule,
	workflowConditionPresets,
	workflowContentPresets,
} from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
	validWorkflowText,
	type WorkflowPresetLibrary,
	WorkflowPresetSave,
	workflowPresetGroups,
} from "./WorkflowPresets";

const builtins = {
	condition: workflowConditionPresets.map((kind) => ({ kind })),
	content: workflowContentPresets.map((kind) => ({ kind })),
};

export function validChoice(value: WorkflowSendCondition | WorkflowSendContent | undefined) {
	return !!value && (value.kind !== "custom" || validWorkflowText(value.text));
}

type Choice<K extends keyof WorkflowSendRule> = WorkflowSendRule[K];

export function RuleChoice<K extends keyof WorkflowSendRule>({
	kind,
	value,
	onChange,
	library,
	disabled,
}: {
	kind: K;
	value: Choice<K> | undefined;
	onChange: (value: Choice<K> | undefined) => void;
	library?: WorkflowPresetLibrary;
	disabled: boolean;
}) {
	const { t } = useTranslation("narrators");
	const [picked, setPicked] = useState<WorkflowPreset>();
	const builtin = builtins[kind];
	const presets = library?.presets.filter((item) => item.kind === kind) ?? [];
	const selected = presets.find((item) => item.id === picked?.id && item.name === picked.name);
	const current =
		selected && value && sameWorkflowPresetValue(selected.value, value)
			? `preset:${selected.id}`
			: (value?.kind ?? null);
	const custom = value?.kind === "custom" && current === "custom";
	const label = t(`workflow.send.${kind}`);
	const draft =
		value && validChoice(value)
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
				allowDeselect={!!library}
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
					setPicked(preset);
					if (preset) onChange(preset.value as Choice<K>);
					else if (option === "custom")
						onChange({
							kind: "custom",
							text: value?.kind === "custom" ? value.text : "",
						} as Choice<K>);
					else onChange(builtin.find(({ kind }) => kind === option) as Choice<K> | undefined);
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
					disabled={disabled}
					maxLength={WORKFLOW_LIMITS.ruleTextBytes}
					autosize
					minRows={2}
					maxRows={6}
					error={
						value.text.trim() && !validWorkflowText(value.text)
							? t("workflow.presets.textLimit")
							: undefined
					}
					onChange={(event) => {
						setPicked(undefined);
						onChange({ kind: "custom", text: event.currentTarget.value } as Choice<K>);
					}}
				/>
			)}
			{library && <WorkflowPresetSave library={library} draft={draft} disabled={disabled} />}
		</Stack>
	);
}
