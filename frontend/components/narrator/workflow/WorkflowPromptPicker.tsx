import { Button, Group, ScrollArea, Select, Stack, Text } from "@mantine/core";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { filterWorkflowPrompts, type workflowPromptChoices } from "../../../lib/workflow-ui";

type PromptChoices = ReturnType<typeof workflowPromptChoices>;

export function WorkflowPromptPicker({
	choices,
	disabled,
	onApply,
	onClose,
}: {
	choices: PromptChoices;
	disabled: boolean;
	onApply: (prompt: string) => void;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const [id, setId] = useState<string | null>(null);
	const selected = choices.find((choice) => choice.id === id);
	return (
		<Stack gap="xs">
			{choices.length > 0 ? (
				<Select
					label={t("workflow.promptReuse.search")}
					searchable
					data={choices.map((choice) => ({
						value: choice.id,
						label: t("workflow.promptReuse.option", {
							from: choice.from,
							to: choice.to,
							type: choice.type,
						}),
					}))}
					filter={({ options, search }) => {
						const matches = new Set(filterWorkflowPrompts(choices, search).map(({ id }) => id));
						return options.filter((option) => "value" in option && matches.has(option.value));
					}}
					value={selected?.id ?? null}
					onChange={setId}
					nothingFoundMessage={t("workflow.promptReuse.noMatches")}
					comboboxProps={{ withinPortal: false }}
					disabled={disabled}
				/>
			) : (
				<Text size="sm" c="dimmed">
					{t("workflow.promptReuse.empty")}
				</Text>
			)}
			{selected && (
				<ScrollArea.Autosize
					mah={140}
					type="auto"
					viewportProps={{
						tabIndex: 0,
						role: "region",
						"aria-label": t("workflow.promptReuse.preview"),
					}}
				>
					<Text size="sm" style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
						{selected.prompt}
					</Text>
				</ScrollArea.Autosize>
			)}
			<Group gap="xs" justify="flex-end">
				<Button size="compact-xs" variant="subtle" onClick={onClose}>
					{t("common:cancel")}
				</Button>
				{selected && (
					<Button
						size="compact-xs"
						variant="light"
						disabled={disabled}
						onClick={() => onApply(selected.prompt)}
					>
						{t("workflow.promptReuse.apply")}
					</Button>
				)}
			</Group>
		</Stack>
	);
}
