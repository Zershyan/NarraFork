import { Button, Group, Stack, Textarea, TextInput } from "@mantine/core";
import {
	WORKFLOW_LIMITS,
	type WorkflowDuty,
	type WorkflowGlobalPresetUpdate,
	type WorkflowPreset,
} from "@shared/workflow";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import {
	validWorkflowName,
	validWorkflowText,
	type WorkflowPresetLibrary,
	WorkflowPresetSave,
} from "./WorkflowPresets";
import { RuleChoice, validChoice } from "./WorkflowRuleChoice";

type FormProps = {
	disabled: boolean;
	onClose: () => void;
	feedback?: ReactNode;
} & (
	| {
			preset: WorkflowPreset;
			onSave: (input: WorkflowGlobalPresetUpdate) => void;
	  }
	| {
			preset?: never;
			initial?: WorkflowDuty;
			library: WorkflowPresetLibrary;
			onSave: (duty: WorkflowDuty) => void;
	  }
);

export function WorkflowPresetForm(props: FormProps) {
	const { t } = useTranslation("narrators");
	const { disabled, preset } = props;
	const duty = !preset || preset.kind === "duty";
	const [name, setName] = useState(preset ? preset.name : (props.initial?.name ?? ""));
	const [text, setText] = useState(
		!preset ? (props.initial?.text ?? "") : preset.kind === "duty" ? preset.value : "",
	);
	const [condition, setCondition] = useState(
		preset?.kind === "condition" ? preset.value : undefined,
	);
	const [content, setContent] = useState(preset?.kind === "content" ? preset.value : undefined);
	const valid = duty
		? validWorkflowText(text)
		: validChoice(preset.kind === "condition" ? condition : content);
	const submit = () => {
		const trimmed = name.trim();
		if (!props.preset) return props.onSave({ name: trimmed, text: text.trim() });
		const { kind, name: oldName, value } = props.preset;
		if (kind === "duty") {
			props.onSave({ kind, name: trimmed, value: text.trim(), expected: { name: oldName, value } });
		} else if (kind === "condition" && condition) {
			props.onSave({ kind, name: trimmed, value: condition, expected: { name: oldName, value } });
		} else if (kind === "content" && content) {
			props.onSave({ kind, name: trimmed, value: content, expected: { name: oldName, value } });
		}
	};
	return (
		<Stack gap="sm">
			<TextInput
				label={t(duty ? "workflow.duties.name" : "workflow.presets.name")}
				value={name}
				maxLength={WORKFLOW_LIMITS.typeName}
				onChange={(event) => setName(event.currentTarget.value)}
				disabled={disabled}
				data-autofocus
				required
			/>
			{preset?.kind === "condition" ? (
				<RuleChoice
					kind="condition"
					value={condition}
					onChange={setCondition}
					disabled={disabled}
				/>
			) : preset?.kind === "content" ? (
				<RuleChoice kind="content" value={content} onChange={setContent} disabled={disabled} />
			) : (
				<Textarea
					label={t("workflow.duties.text")}
					value={text}
					maxLength={WORKFLOW_LIMITS.ruleTextBytes}
					autosize
					minRows={3}
					maxRows={8}
					error={text.trim() && !valid ? t("workflow.presets.textLimit") : undefined}
					onChange={(event) => setText(event.currentTarget.value)}
					disabled={disabled}
					required
				/>
			)}
			{!props.preset && (
				<WorkflowPresetSave
					library={props.library}
					nameHint={name}
					disabled={disabled}
					draft={valid ? { kind: "duty", value: text.trim() } : undefined}
				/>
			)}
			{props.feedback}
			<Group justify="flex-end">
				<Button type="button" variant="default" onClick={props.onClose} disabled={disabled}>
					{t("common:cancel")}
				</Button>
				<Button
					type="button"
					disabled={disabled || !validWorkflowName(name) || !valid}
					onClick={submit}
				>
					{preset || props.initial ? t("common:save") : t("workflow.duties.confirmAdd")}
				</Button>
			</Group>
		</Stack>
	);
}
