import { ActionIcon, Menu, SegmentedControl } from "@mantine/core";
import { IconLayout, IconMessage, IconSitemap } from "@tabler/icons-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { parseWorkflowView, type WorkflowView } from "../../../lib/workflow-ui";

export const WORKFLOW_VIEW_WIDTHS = { fullWidth: 178, compactWidth: 24 } as const;
const views = ["graph", "session", "split"] as const;
const icons = { graph: IconSitemap, session: IconMessage, split: IconLayout };

const badgeSize = 14;
export const workflowTitleBadge = { width: badgeSize + 4, element: <WorkflowTitleBadge /> };

function WorkflowTitleBadge() {
	const { t } = useTranslation("narrators");
	return (
		<IconSitemap size={badgeSize} aria-label={t("workflow.label")} style={{ flexShrink: 0 }} />
	);
}

export function WorkflowViewControl({
	view,
	onView,
	compact,
}: {
	view: WorkflowView;
	onView: (view: WorkflowView) => void;
	compact: boolean;
}) {
	const { t } = useTranslation("narrators");
	const options = useMemo(
		() => views.map((value) => ({ value, label: t(`workflow.view.${value}`) })),
		[t],
	);
	const label = t("workflow.view.label");
	const select = (value: string) => {
		const next = parseWorkflowView(value);
		if (next) onView(next);
	};
	const CurrentIcon = icons[view];
	if (compact) {
		return (
			<Menu position="bottom-start" withinPortal>
				<Menu.Target>
					<ActionIcon
						data-nf-titlebar-control
						data-workflow-view-control="compact"
						variant="default"
						size={WORKFLOW_VIEW_WIDTHS.compactWidth}
						style={{
							flexShrink: 0,
							width: WORKFLOW_VIEW_WIDTHS.compactWidth,
							minWidth: WORKFLOW_VIEW_WIDTHS.compactWidth,
						}}
						aria-label={label}
						title={label}
					>
						<CurrentIcon size={15} />
					</ActionIcon>
				</Menu.Target>
				<Menu.Dropdown aria-label={label}>
					<Menu.RadioGroup value={view} onChange={select}>
						{options.map(({ value, label }) => (
							<Menu.RadioItem key={value} value={value} closeMenuOnClick>
								{label}
							</Menu.RadioItem>
						))}
					</Menu.RadioGroup>
				</Menu.Dropdown>
			</Menu>
		);
	}
	return (
		<SegmentedControl
			data-nf-titlebar-control
			data-workflow-view-control="full"
			aria-label={label}
			size="xs"
			value={view}
			onChange={select}
			data={options}
			fullWidth
			style={{ width: WORKFLOW_VIEW_WIDTHS.fullWidth, flexShrink: 0 }}
			styles={{ label: { paddingInline: 4 } }}
		/>
	);
}
