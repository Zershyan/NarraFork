import { Alert, Button, Fieldset, Group, Stack, Switch, Text } from "@mantine/core";
import type { WorkflowGraph, WorkflowNode } from "@shared/workflow";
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
import type { WorkflowPresetLibrary } from "./WorkflowPresets";
import { RuleChoice, validChoice } from "./WorkflowRuleChoice";

export function WorkflowDirectionForm({
	first,
	second,
	graph,
	scope,
	library,
	startOutgoing,
	onBusy,
	onCancel,
	onSaved,
}: {
	first: WorkflowNode;
	second: WorkflowNode;
	graph: WorkflowGraph;
	library: WorkflowPresetLibrary;
	scope: RecentTabsScope;
	startOutgoing: boolean;
	onBusy: (busy: boolean) => void;
	onCancel: () => void;
	onSaved: () => void;
}) {
	const { t } = useTranslation("narrators");
	const action = useWorkflowAction(graph.rootId, scope);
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
										onChange={(condition) => patch(index, { condition })}
									/>
									<RuleChoice
										key={`content:${version.revision}`}
										kind="content"
										value={draft.content}
										library={library}
										disabled={disabled}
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
