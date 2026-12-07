import type { Assumptions } from "@/lib/flow-analysis";

const sp = (op: string) => ({
  host: { apiId: "/providers/Microsoft.PowerApps/apis/shared_sharepointonline", connectionName: "shared_sharepointonline", operationId: op },
});
const host = (api: string, op: string) => ({
  host: { apiId: `/providers/Microsoft.PowerApps/apis/${api}`, connectionName: api, operationId: op },
});

export interface SampleFlow {
  name: string;
  source: string;
  definition: Record<string, unknown>;
  assumptions: Partial<Assumptions>;
}

export const SAMPLE_FLOWS: SampleFlow[] = [
  {
    name: "Invoice approval routing",
    source: "InvoiceApprovalRouting.zip",
    assumptions: { runsPerDay: 180, loops: { "Apply_to_each_approver": 3 } },
    definition: {
      $schema: "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#",
      triggers: {
        When_an_invoice_is_created: { type: "OpenApiConnection", inputs: sp("GetOnNewItems"), recurrence: { frequency: "Minute", interval: 5 } },
      },
      actions: {
        Initialize_approval_status: { type: "InitializeVariable", runAfter: {}, inputs: {} },
        Get_approvers_for_cost_centre: {
          type: "OpenApiConnection",
          runAfter: { Initialize_approval_status: ["Succeeded"] },
          inputs: sp("GetItems"),
        },
        Apply_to_each_approver: {
          type: "Foreach",
          runAfter: { Get_approvers_for_cost_centre: ["Succeeded"] },
          actions: {
            Start_and_wait_for_an_approval: { type: "OpenApiConnectionWebhook", runAfter: {}, inputs: host("shared_approvals", "StartAndWaitForAnApproval") },
            Condition_approved: {
              type: "If",
              runAfter: { Start_and_wait_for_an_approval: ["Succeeded"] },
              actions: {
                Append_approver_to_log: { type: "AppendToStringVariable", runAfter: {}, inputs: {} },
              },
              else: {
                actions: {
                  Set_status_rejected: { type: "SetVariable", runAfter: {}, inputs: {} },
                  Notify_submitter: { type: "OpenApiConnection", runAfter: { Set_status_rejected: ["Succeeded"] }, inputs: host("shared_office365", "SendEmailV2") },
                },
              },
            },
          },
        },
        Update_invoice_status: {
          type: "OpenApiConnection",
          runAfter: { Apply_to_each_approver: ["Succeeded"] },
          inputs: sp("PatchItem"),
        },
        Post_to_finance_channel: {
          type: "OpenApiConnection",
          runAfter: { Update_invoice_status: ["Succeeded"] },
          inputs: host("shared_teams", "PostMessageToConversation"),
        },
      },
    },
  },
  {
    name: "Nightly customer sync",
    source: "NightlyCustomerSync.json",
    assumptions: { runsPerDay: 1, loops: { "Apply_to_each_account": 4200 }, pages: { "List_changed_accounts": 0 } },
    definition: {
      $schema: "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#",
      triggers: { Recurrence: { type: "Recurrence", recurrence: { frequency: "Day", interval: 1 } } },
      actions: {
        List_changed_accounts: {
          type: "OpenApiConnection",
          runAfter: {},
          inputs: host("shared_commondataserviceforapps", "ListRecords"),
          runtimeConfiguration: { paginationPolicy: { minimumItemCount: 5000 } },
        },
        Apply_to_each_account: {
          type: "Foreach",
          runAfter: { List_changed_accounts: ["Succeeded"] },
          actions: {
            Compose_row: { type: "Compose", runAfter: {}, inputs: {} },
            Upsert_customer_row: { type: "OpenApiConnection", runAfter: { Compose_row: ["Succeeded"] }, inputs: host("shared_sql", "PatchItem_V2") },
          },
        },
        Post_summary_to_webhook: { type: "Http", runAfter: { Apply_to_each_account: ["Succeeded"] }, inputs: {} },
      },
    },
  },
  {
    name: "High-priority mail alert",
    source: "HighPriorityMailAlert.zip",
    assumptions: { runsPerDay: 90 },
    definition: {
      $schema: "https://schema.management.azure.com/providers/Microsoft.Logic/schemas/2016-06-01/workflowdefinition.json#",
      triggers: { When_a_new_email_arrives: { type: "OpenApiConnectionNotification", inputs: host("shared_office365", "OnNewEmailV3") } },
      actions: {
        Check_importance: {
          type: "If",
          runAfter: {},
          actions: {
            Post_alert_in_Teams: { type: "OpenApiConnection", runAfter: {}, inputs: host("shared_teams", "PostMessageToConversation") },
          },
          else: { actions: {} },
        },
      },
    },
  },
];
