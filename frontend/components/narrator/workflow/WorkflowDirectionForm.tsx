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
	TextInput,
} from "@mantine/core";
import { WORKFLOW_LIMITS, type WorkflowGraph, type WorkflowNode } from "@shared/workflow";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useWorkflowAction } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import {
	isWorkflowConnectionMember,
	type WorkflowDirectionDraft,
	type WorkflowDirectionDrafts,
	type WorkflowSessionPair,
	workflowDirectionDraft,
	workflowDirections,
	workflowPairEdges,
	workflowPairVersion,
	workflowPromptChoices,
} from "../../../lib/workflow-ui";
import { WorkflowPromptPicker } from "./WorkflowPromptPicker";

type RuleVersion = { revision: number; pair: string };

export type WorkflowCloneSeed = {
	values: WorkflowDirectionDrafts;
	version: RuleVersion;
	source: WorkflowSessionPair;
	sourceVersion: string;
};

type DirectionMember = Pick<WorkflowNode, "id" | "title" | "available" | "status">;

const untyped = "__untyped__";

export function WorkflowDirectionForm({
	first,
	second,
	graph,
	scope,
	startOutgoing = false,
	clone,
	onBusy,
	onCancel,
	onSaved,
}: {
	first: DirectionMember;
	second: DirectionMember;
	graph: WorkflowGraph;
	scope: RecentTabsScope;
	startOutgoing?: boolean;
	clone?: WorkflowCloneSeed & { onRepreview: () => void };
	onBusy: (busy: boolean) => void;
	onCancel: () => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(graph.rootId, scope);
	const currentEdges = workflowPairEdges(graph.edges, first.id, second.id);
	const currentVersion = workflowPairVersion(graph.edges, first.id, second.id);
	const [version, setVersion] = useState<RuleVersion>(
		() =>
			clone?.version ?? {
				revision: graph.revision,
				pair: currentVersion,
			},
	);
	const [drafts, setDrafts] = useState<WorkflowDirectionDrafts>(
		() =>
			clone?.values ?? [
				workflowDirectionDraft(currentEdges[0], startOutgoing),
				workflowDirectionDraft(currentEdges[1]),
			],
	);
	const [reuseIndex, setReuseIndex] = useState<0 | 1 | null>(null);
	const untypedLabel = t("workflow.untyped");
	const prompts = useMemo(
		() =>
			workflowPromptChoices(
				{ nodes: graph.nodes, edges: graph.edges, types: graph.types },
				untypedLabel,
			),
		[graph.nodes, graph.edges, graph.types, untypedLabel],
	);
	const matchesSource =
		!clone ||
		(workflowPairVersion(graph.edges, ...clone.source) === clone.sourceVersion &&
			clone.source.every((id) =>
				graph.nodes.some((node) => node.id === id && isWorkflowConnectionMember(node)),
			));
	const [newType, setNewType] = useState<{ index: 0 | 1; name: string } | null>(null);
	const [conflict, setConflict] = useState(false);
	const needsReload =
		conflict ||
		currentVersion !== version.pair ||
		graph.revision !== version.revision ||
		!matchesSource;
	const targetAvailable = isWorkflowConnectionMember(first) && isWorkflowConnectionMember(second);
	const canEdit = graph.canWrite && !action.isPending && (!clone || targetAvailable);
	const valid = drafts.every((draft) => !draft.enabled || !!draft.prompt.trim());
	const updateDraft = (index: 0 | 1, patch: Partial<WorkflowDirectionDraft>) =>
		setDrafts((current) =>
			index === 0
				? [{ ...current[0], ...patch }, current[1]]
				: [current[0], { ...current[1], ...patch }],
		);

	const addType = async () => {
		const name = newType?.name.trim();
		if (clone || !newType || !name || !canEdit || needsReload) return;
		onBusy(true);
		try {
			const result = await action.mutateAsync({ kind: "patch", input: { kind: "addType", name } });
			const fold = (value: string) => value.normalize("NFKC").toLowerCase();
			const type = result.types.find((candidate) => fold(candidate.name) === fold(name));
			if (type) updateDraft(newType.index, { typeId: type.id });
			setNewType(null);
			// 新建类型可推进图修订号，但不能覆盖此会话对已被另一个视图编辑的方向。
			if (workflowPairVersion(result.edges, first.id, second.id) === version.pair)
				setVersion({ revision: result.revision, pair: version.pair });
		} catch {
			// 行内显示 API 错误，未保存的规则保留。
		} finally {
			onBusy(false);
		}
	};
	const submit = async () => {
		if (!canEdit || needsReload || !valid) return;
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
			<Text size="xs" c="dimmed">
				{t("workflow.removeDirection")}
			</Text>
			{clone && !targetAvailable && (
				<Alert color="yellow" role="alert">
					{t("workflow.clone.targetUnavailable")}
				</Alert>
			)}
			{needsReload && (
				<Alert color="yellow" role="alert">
					<Group gap="xs">
						<Text size="sm">{t(clone ? "workflow.clone.conflict" : "workflow.ruleConflict")}</Text>
						<Button
							size="compact-xs"
							variant="light"
							disabled={action.isPending}
							onClick={() => {
								if (clone) {
									clone.onRepreview();
									return;
								}
								setDrafts([
									workflowDirectionDraft(currentEdges[0]),
									workflowDirectionDraft(currentEdges[1]),
								]);
								setVersion({ revision: graph.revision, pair: currentVersion });
								setConflict(false);
								setReuseIndex(null);
								setNewType(null);
								action.reset();
							}}
						>
							{t(clone ? "workflow.clone.repreview" : "workflow.reloadRules")}
						</Button>
					</Group>
				</Alert>
			)}
			{([0, 1] as const).map((index) => {
				const draft = drafts[index];
				const [from, to] = index === 0 ? [first, second] : [second, first];
				return (
					<Fieldset
						key={index}
						legend={t("workflow.direction", { from: from.title, to: to.title })}
					>
						<Stack gap="xs">
							<Switch
								label={t("workflow.directionEnabled")}
								checked={draft.enabled}
								disabled={!canEdit}
								onChange={(event) => {
									const enabled = event.currentTarget.checked;
									if (!enabled && reuseIndex === index) setReuseIndex(null);
									updateDraft(index, { enabled });
								}}
							/>
							{draft.enabled && (
								<>
									<Group align="end" gap="xs" wrap="wrap">
										<Select
											style={{ flex: 1 }}
											label={t("workflow.type")}
											data={[
												{ value: untyped, label: untypedLabel },
												...graph.types.map((type) => ({ value: type.id, label: type.name })),
											]}
											value={draft.typeId ?? untyped}
											onChange={(value) =>
												updateDraft(index, { typeId: value === untyped ? null : value })
											}
											disabled={!canEdit}
											allowDeselect={false}
											comboboxProps={{ withinPortal: false }}
										/>
										{!clone && (
											<Button
												variant="light"
												disabled={
													!canEdit || needsReload || graph.types.length >= WORKFLOW_LIMITS.types
												}
												title={
													graph.types.length >= WORKFLOW_LIMITS.types
														? t("workflow.typeLimit")
														: undefined
												}
												onClick={() => setNewType({ index, name: "" })}
											>
												{t("workflow.addType")}
											</Button>
										)}
									</Group>
									{newType?.index === index && (
										<Group gap="xs" align="end" wrap="wrap">
											<TextInput
												style={{ flex: 1 }}
												label={t("workflow.typeName")}
												value={newType.name}
												disabled={!canEdit}
												onChange={(event) => setNewType({ index, name: event.currentTarget.value })}
												maxLength={WORKFLOW_LIMITS.typeName}
												onKeyDown={(event) => {
													if (event.key === "Enter") void addType();
												}}
											/>
											<Button
												variant="light"
												disabled={!canEdit || !newType.name.trim()}
												onClick={() => void addType()}
											>
												{t("workflow.addType")}
											</Button>
											<Button variant="subtle" disabled={!canEdit} onClick={() => setNewType(null)}>
												{t("common:cancel")}
											</Button>
										</Group>
									)}
									<Textarea
										label={t("workflow.prompt")}
										description={t("workflow.promptHint")}
										value={draft.prompt}
										disabled={!canEdit}
										onChange={(event) => updateDraft(index, { prompt: event.currentTarget.value })}
										maxLength={WORKFLOW_LIMITS.prompt}
										minRows={3}
										required
									/>
									<Group justify="flex-end">
										<Button
											variant="subtle"
											size="compact-xs"
											disabled={!canEdit}
											aria-expanded={reuseIndex === index}
											onClick={() => setReuseIndex((current) => (current === index ? null : index))}
										>
											{t("workflow.promptReuse.open")}
										</Button>
									</Group>
									{reuseIndex === index && (
										<WorkflowPromptPicker
											choices={prompts}
											disabled={!canEdit}
											onClose={() => setReuseIndex(null)}
											onApply={(prompt) => {
												updateDraft(index, { prompt });
												setReuseIndex(null);
											}}
										/>
									)}
								</>
							)}
						</Stack>
					</Fieldset>
				);
			})}
			{action.error && !conflict && (
				<Alert color="red" role="alert" title={t("workflow.actionFailed")}>
					{describeApiError(action.error, t).message}
				</Alert>
			)}
			<Group justify="flex-end">
				<Button variant="default" onClick={onCancel} disabled={action.isPending}>
					{t("common:cancel")}
				</Button>
				<Button
					disabled={!canEdit || needsReload || !valid}
					loading={action.isPending}
					onClick={() => void submit()}
				>
					{t("common:save")}
				</Button>
			</Group>
		</Stack>
	);
}
