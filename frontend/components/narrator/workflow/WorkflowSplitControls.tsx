import { ActionIcon, Group, Tooltip } from "@mantine/core";
import { IconArrowsExchange, IconLayoutColumns, IconLayoutRows } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import type { WorkflowSplitLayout } from "../../../lib/workflow-ui";

const splitOptions = [
	{ axis: "rows", Icon: IconLayoutRows },
	{ axis: "columns", Icon: IconLayoutColumns },
] as const;

export function WorkflowSplitControls({
	layout,
	onChange,
}: {
	layout: WorkflowSplitLayout;
	onChange: (layout: WorkflowSplitLayout) => void;
}) {
	const { t } = useTranslation("narrators");
	const { axis } = layout;
	const swap = () =>
		onChange({ ...layout, [axis]: { ...layout[axis], swapped: !layout[axis].swapped } });
	return (
		<Group
			className="nf-workflow-split-controls"
			gap={2}
			wrap="nowrap"
			role="group"
			aria-label={t("workflow.splitLayout.label")}
		>
			{splitOptions.map(({ axis: option, Icon }) => {
				const label = t(`workflow.splitLayout.${option}`);
				const selected = option === axis;
				return (
					<Tooltip key={option} label={label} events={{ hover: true, focus: true, touch: false }}>
						<ActionIcon
							size="sm"
							variant={selected ? "light" : "subtle"}
							color={selected ? undefined : "gray"}
							aria-label={label}
							aria-pressed={selected}
							onClick={() => {
								if (!selected) onChange({ ...layout, axis: option });
							}}
						>
							<Icon size={15} aria-hidden="true" />
						</ActionIcon>
					</Tooltip>
				);
			})}
			<Tooltip
				label={t("workflow.splitLayout.swap")}
				events={{ hover: true, focus: true, touch: false }}
			>
				<ActionIcon
					size="sm"
					variant="subtle"
					color="gray"
					aria-label={t("workflow.splitLayout.swap")}
					onClick={swap}
				>
					<IconArrowsExchange
						size={15}
						aria-hidden="true"
						style={axis === "rows" ? { rotate: "90deg" } : undefined}
					/>
				</ActionIcon>
			</Tooltip>
		</Group>
	);
}
