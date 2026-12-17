import { Button, Group, Modal, Select, Stack, Text } from "@mantine/core";
import type { WorkflowGraph } from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { isWorkflowConnectionMember, workflowConnectionLabels } from "../../../lib/workflow-ui";
import { WorkflowDirectionForm } from "./WorkflowDirectionForm";
import { WorkflowGlobalPresetButton } from "./WorkflowGlobalPresets";
import { useWorkflowPresets } from "./WorkflowPresets";

export interface WorkflowConnectionSelection {
	firstId: string;
	secondId?: string;
	startOutgoing?: boolean;
}

export function WorkflowConnectionDialog({
	graph,
	selection,
	scope,
	onClose,
}: {
	graph: WorkflowGraph;
	selection: WorkflowConnectionSelection;
	scope: RecentTabsScope;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const library = useWorkflowPresets(graph.rootId, scope);
	const [pickedId, setPickedId] = useState(selection.secondId ?? null);
	const [busy, setBusy] = useState(false);
	const first = graph.nodes.find((node) => node.id === selection.firstId);
	const sourceAvailable = first && isWorkflowConnectionMember(first);
	const candidates = sourceAvailable
		? graph.nodes.filter((node) => node.id !== first.id && isWorkflowConnectionMember(node))
		: [];
	const secondId = pickedId ?? (candidates.length === 1 ? candidates[0].id : null);
	const second = candidates.find((node) => node.id === secondId);
	const labels = workflowConnectionLabels(candidates);
	return (
		<Modal.Stack>
			<Modal
				stackId="workflow-connection"
				opened
				onClose={() => !busy && onClose()}
				title={t("workflow.editRule")}
				size="lg"
				yOffset="4dvh"
			>
				<Stack gap="sm">
					<Group justify="flex-end">
						<WorkflowGlobalPresetButton
							group="rules"
							scope={scope}
							library={library}
							disabled={busy}
						/>
					</Group>
					{!selection.secondId && candidates.length > 0 && (
						<Select
							label={t("workflow.linkTarget")}
							placeholder={t("workflow.chooseLinkTarget")}
							data={candidates.map((node) => ({
								value: node.id,
								label: labels.get(node.id) ?? node.title,
							}))}
							value={second?.id ?? null}
							onChange={setPickedId}
							disabled={busy}
							allowDeselect={false}
							comboboxProps={{ withinPortal: true }}
							searchable
						/>
					)}
					{first && second ? (
						<WorkflowDirectionForm
							key={`${first.id}:${second.id}`}
							first={first}
							second={second}
							graph={graph}
							scope={scope}
							library={library}
							startOutgoing={selection.startOutgoing ?? !selection.secondId}
							onCancel={onClose}
							onSaved={onClose}
							onBusy={setBusy}
						/>
					) : (
						<>
							<Text size="sm" c="dimmed">
								{t(
									!sourceAvailable || selection.secondId
										? "workflow.unavailableNode"
										: candidates.length > 0
											? "workflow.linkTargetHint"
											: "workflow.noLinkTargets",
								)}
							</Text>
							<Group justify="flex-end">
								<Button variant="default" onClick={onClose}>
									{t("common:close")}
								</Button>
							</Group>
						</>
					)}
				</Stack>
			</Modal>
		</Modal.Stack>
	);
}
