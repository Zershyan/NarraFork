import { Modal, Select, Stack, Text } from "@mantine/core";
import type { WorkflowGraph } from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";
import { isWorkflowConnectionMember, workflowConnectionLabels } from "../../../lib/workflow-ui";
import { WorkflowDirectionForm } from "./WorkflowDirectionForm";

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
	const [secondId, setSecondId] = useState(selection.secondId ?? null);
	const [busy, setBusy] = useState(false);
	const first = graph.nodes.find((node) => node.id === selection.firstId);
	const second = graph.nodes.find((node) => node.id === secondId);
	const labels = workflowConnectionLabels(graph.nodes);
	return (
		<Modal opened onClose={() => !busy && onClose()} title={t("workflow.editRule")} size="lg">
			<Stack gap="sm">
				{!selection.secondId && (
					<Select
						label={t("workflow.linkTarget")}
						data={graph.nodes
							.filter((node) => node.id !== first?.id && isWorkflowConnectionMember(node))
							.map((node) => ({ value: node.id, label: labels.get(node.id) ?? node.title }))}
						value={secondId}
						onChange={setSecondId}
						disabled={busy}
						comboboxProps={{ withinPortal: false }}
						searchable
					/>
				)}
				{first && second && first.id !== second.id ? (
					<WorkflowDirectionForm
						key={`${first.id}:${second.id}`}
						first={first}
						second={second}
						graph={graph}
						scope={scope}
						startOutgoing={selection.startOutgoing ?? !selection.secondId}
						onCancel={onClose}
						onSaved={onClose}
						onBusy={setBusy}
					/>
				) : (
					selection.secondId && <Text c="dimmed">{t("workflow.unavailableNode")}</Text>
				)}
			</Stack>
		</Modal>
	);
}
