import { Button, Group, Popover, Stack, Text, TextInput } from "@mantine/core";
import {
	WORKFLOW_LIMITS,
	type WorkflowDutyPresetUpdate,
	type WorkflowPreset,
	type WorkflowPresetInput,
} from "@shared/workflow";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { workflowsApi } from "../../../lib/api/workflows";
import { describeApiError } from "../../../lib/api-error";
import { type RecentTabsScope, requireRecentTabsScope } from "../../../lib/recent-tabs-owner";

const encoder = new TextEncoder();
export const validWorkflowText = (text: string) =>
	!!text.trim() && encoder.encode(text.trim()).byteLength <= WORKFLOW_LIMITS.ruleTextBytes;
export const validWorkflowName = (name: string) =>
	!!name.trim() && name.trim().length <= WORKFLOW_LIMITS.typeName && !/\p{Cc}/u.test(name.trim());

const workflowPresetsKey = (scope: RecentTabsScope) => ["workflow-presets", scope] as const;

function useWorkflowPresetMutation<T>(
	scope: RecentTabsScope,
	submit: (input: T) => Promise<WorkflowPreset>,
) {
	const qc = useQueryClient();
	return useMutation({
		meta: { suppressErrorToast: true },
		mutationFn: async (input: T) => {
			requireRecentTabsScope(scope);
			const result = await submit(input);
			requireRecentTabsScope(scope);
			return result;
		},
		onSuccess: () => qc.invalidateQueries({ queryKey: workflowPresetsKey(scope) }),
	});
}

export function useWorkflowPresets(rootId: string, scope: RecentTabsScope) {
	const query = useQuery({
		queryKey: [...workflowPresetsKey(scope), rootId],
		queryFn: async ({ signal }) => {
			requireRecentTabsScope(scope);
			const result = await workflowsApi.presets(rootId, signal);
			requireRecentTabsScope(scope);
			return result;
		},
		retry: false,
		staleTime: 10_000,
	});
	const save = useWorkflowPresetMutation(scope, (input: WorkflowPresetInput) =>
		workflowsApi.savePreset(rootId, input),
	);
	return { ...query, presets: query.data?.presets ?? [], save };
}

export function useUpdateGlobalDutyPreset(rootId: string, scope: RecentTabsScope) {
	return useWorkflowPresetMutation(
		scope,
		({ presetId, input }: { presetId: string; input: WorkflowDutyPresetUpdate }) =>
			workflowsApi.updateGlobalDutyPreset(rootId, presetId, input),
	);
}

export type WorkflowPresetLibrary = ReturnType<typeof useWorkflowPresets>;

type PresetDraft =
	| { kind: "condition"; value: Extract<WorkflowPreset, { kind: "condition" }>["value"] }
	| { kind: "content"; value: Extract<WorkflowPreset, { kind: "content" }>["value"] }
	| { kind: "duty"; value: string };

export function workflowPresetGroups(items: WorkflowPreset[], t: TFunction<"narrators">) {
	return (["workflow", "global"] as const).flatMap((scope) => {
		const options = items
			.filter((preset) => preset.scope === scope)
			.map(({ id, name }) => ({ value: `preset:${id}`, label: name }));
		return options.length ? [{ group: t(`workflow.presets.${scope}`), items: options }] : [];
	});
}

export function WorkflowPresetSave({
	library,
	draft,
	nameHint,
	disabled,
}: {
	library: WorkflowPresetLibrary;
	draft?: PresetDraft;
	nameHint?: string;
	disabled: boolean;
}) {
	const { t } = useTranslation("narrators");
	const [scope, setScope] = useState<WorkflowPresetInput["scope"]>();
	const [name, setName] = useState("");
	const [error, setError] = useState("");
	const [saved, setSaved] = useState(false);
	const open = (next: WorkflowPresetInput["scope"]) => {
		setName(nameHint ?? "");
		setSaved(false);
		setError("");
		setScope(next);
	};
	const submit = () => {
		if (!draft || !scope || !validWorkflowName(name) || library.save.isPending) return;
		library.save.mutate(
			{ ...draft, name: name.trim(), scope },
			{
				onSuccess: () => {
					setScope(undefined);
					setSaved(true);
				},
				onError: (failure) => setError(describeApiError(failure, t).message),
			},
		);
	};
	return (
		<Popover
			opened={!!scope}
			onChange={(opened) => !opened && !library.save.isPending && setScope(undefined)}
			position="bottom"
			withinPortal
			trapFocus
		>
			<Popover.Target>
				<Group gap="xs">
					{(["workflow", "global"] as const).map((item) => (
						<Button
							key={item}
							size="compact-xs"
							type="button"
							variant="subtle"
							disabled={disabled || !draft || library.save.isPending}
							onClick={() => open(item)}
						>
							{t(`workflow.presets.save.${item}`)}
						</Button>
					))}
					{saved && (
						<Text size="xs" c="dimmed" role="status">
							{t("workflow.presets.saved")}
						</Text>
					)}
				</Group>
			</Popover.Target>
			<Popover.Dropdown>
				<Stack gap="xs">
					<TextInput
						label={t("workflow.presets.name")}
						value={name}
						maxLength={WORKFLOW_LIMITS.typeName}
						onChange={(event) => setName(event.currentTarget.value)}
						error={error || undefined}
					/>
					<Button
						type="button"
						size="compact-sm"
						onClick={submit}
						loading={library.save.isPending}
						disabled={!draft || !validWorkflowName(name)}
					>
						{t("common:save")}
					</Button>
				</Stack>
			</Popover.Dropdown>
		</Popover>
	);
}
