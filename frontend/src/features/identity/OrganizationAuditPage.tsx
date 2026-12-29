import type { ComponentProps } from "react";
import { DataView } from "../../components/DataView";
import "./organization.css";
import { OrganizationCenter } from "./OrganizationCenter";

type Props = ComponentProps<typeof OrganizationCenter>;
export function OrganizationAuditPage(props: Props) {
  return <DataView kicker="" title="组织与审计" copy="管理组织成员、邀请和配额，查看操作记录。"><OrganizationCenter {...props} /></DataView>;
}
