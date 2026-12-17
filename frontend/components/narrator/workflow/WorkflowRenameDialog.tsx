import { Alert, Button, Group, Modal, Stack, TextInput } from "@mantine/core";
import { WORKFLOW_LIMITS, type WorkflowNode } from "@shared/workflow";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useRenameWorkflowSession } from "../../../hooks/useWorkflow";
import { ApiError } from "../../../lib/api/client";
import { describeApiError } from "../../../lib/api-error";
import type { RecentTabsScope } from "../../../lib/recent-tabs-owner";

export function WorkflowRenameDialog({
	rootId,
	member,
	scope,
	onClose,
}: {
	rootId: string;
	member: WorkflowNode;
	scope: RecentTabsScope;
	onClose: () => void;
}) {
	const { t } = useTranslation("narrators");
	const rename = useRenameWorkflowSession(rootId, member.id, scope);
	const [title, setTitle] = useState(member.title);
	const cleanTitle = title.trim();
	const canSave =
		!!cleanTitle && cleanTitle.length <= WORKFLOW_LIMITS.title && cleanTitle !== member.title;
	return (
		<Modal
			opened
			title={t("workflow.renameSession")}
			onClose={() => !rename.isPending && onClose()}
		>
			<Stack
				component="form"
				gap="sm"
				onSubmit={(event) => {
					event.preventDefault();
					if (canSave && !rename.isPending) rename.mutate(cleanTitle, { onSuccess: onClose });
				}}
			>
				<TextInput
					data-autofocus
					label={t("workflow.sessionTitle")}
					description={t("workflow.renameSessionHint")}
					value={title}
					onChange={(event) => setTitle(event.currentTarget.value)}
					maxLength={WORKFLOW_LIMITS.title}
					disabled={rename.isPending}
					required
				/>
				{rename.error && (
					<Alert color="red" role="alert">
						{rename.error instanceof ApiError && rename.error.status < 500
							? describeApiError(rename.error, t).message
							: t("narrator:titleUpdateFailed")}
					</Alert>
				)}
				<Group justify="flex-end">
					<Button variant="default" onClick={onClose} disabled={rename.isPending}>
						{t("common:cancel")}
					</Button>
					<Button type="submit" disabled={!canSave} loading={rename.isPending}>
						{t("common:save")}
					</Button>
				</Group>
			</Stack>
		</Modal>
	);
}
