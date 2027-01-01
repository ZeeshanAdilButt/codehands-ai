import { ComponentRegistry, type ComponentDef } from '@ap/core'
import emailTrigger from './triggers/email.ts'
import classify from './routes/classify.ts'
import readOrder from './agents/read-order.ts'
import readFile from './agents/read-file.ts'
import attachmentText from './code/attachment-text.ts'
import pickDocuments from './code/pick-documents.ts'
import searchKnowledge from './code/search-knowledge.ts'
import claimOnce from './code/claim-once.ts'
import verifyErp from './code/verify-erp.ts'
import checks from './decisions/checks.ts'
import person from './reviews/person.ts'
import erpCreateOrder from './actions/erp-create-order.ts'
import forEach from './flow/for-each.ts'
import wait from './flow/wait.ts'
import runWorkflow from './flow/run-workflow.ts'
import factCheck from './decisions/fact-check.ts'
import sendEmail from './actions/send-email.ts'
import httpRequest from './actions/http-request.ts'
import callTool from './code/call-tool.ts'
import linkFields from './code/link-fields.ts'
import rules from './decisions/rules.ts'
import documentTrigger from './triggers/document.ts'
import slackTrigger from './triggers/slack.ts'
import longRun from './agents/long-run.ts'
import chatTrigger from './triggers/chat.ts'
import assistant from './agents/assistant.ts'

export * from './define.ts'
export * from './schemas.ts'
export * from './text.ts'
export * from './tools/index.ts'
export * from './demo/fake-model.ts'
export * from './demo/erp.ts'
export { parseCheck } from './decisions/checks.ts'
export { parseRule, evalRule } from './decisions/rules.ts'
export * from './long-run/types.ts'
export * from './long-run/store.ts'
export * from './long-run/runner.ts'
export * from './long-run/context.ts'
export * from './long-run/prompts.ts'
export * from './assistant/types.ts'
export * from './assistant/turn.ts'
export * from './assistant/prompts.ts'

export const library = [emailTrigger, slackTrigger, classify, readOrder, readFile, pickDocuments, attachmentText, searchKnowledge, claimOnce, verifyErp, checks, person, erpCreateOrder, forEach, wait, runWorkflow, factCheck, sendEmail, httpRequest, callTool, linkFields, rules, documentTrigger, longRun, chatTrigger, assistant]

/** The component library, plus any components a client repo adds. */
export function createRegistry(extra: ComponentDef[] = []): ComponentRegistry {
  const r = new ComponentRegistry()
  for (const c of [...library, ...extra]) r.register(c)
  return r
}
