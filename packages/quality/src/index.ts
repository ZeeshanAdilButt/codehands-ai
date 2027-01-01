import type { Clock, DatabaseRoot, Http, Model, Replayer, Vault } from '@ap/ports'
import type { DeploymentService, MemoryService, PromptService } from '@ap/services'
import { AlertService, MemoryMailer, type Mailer } from './alerts.ts'
import { ClusterService } from './clusters.ts'
import { CostService } from './costs.ts'
import { JudgeService } from './judges.ts'
import { LearningService } from './learning.ts'
import { ProposalService } from './proposals.ts'
import { ScheduleService, type RunStarter } from './schedules.ts'

export * from './migrations.ts'
export * from './judges.ts'
export * from './judge-version.ts'
export * from './marks.ts'
export * from './agreement.ts'
export * from './claims.ts'
export * from './examples.ts'
export * from './pairwise.ts'
export * from './learning.ts'
export * from './proposals.ts'
export * from './clusters.ts'
export * from './alerts.ts'
export * from './schedules.ts'
export * from './costs.ts'
export * from './cron.ts'
export { QualityError } from './util.ts'

export interface QualityDeps {
  executionKey?: Buffer
  root: DatabaseRoot
  model: Model
  replayer: Replayer
  prompts: PromptService
  deployments: DeploymentService
  memory: MemoryService
  starter: RunStarter
  /** Real mail is not built yet; the default keeps messages in memory. */
  mailer?: Mailer
  /** Used for Slack webhooks (absolute urls). */
  http?: Http
  clock?: Clock
  /** The workspace's saved Slack webhook, for a rule that names Slack without an address. */
  slackWebhook?: (tenantId: string) => Promise<string | undefined>
  /** Where Slack addresses given on alert rules are kept. */
  vault?: Vault
}

/** Wires the quality services. Call `migrateQuality(root)` first. */
export function createQuality(d: QualityDeps) {
  const costs = new CostService(d.root, d.clock)
  const mailer = d.mailer ?? new MemoryMailer()
  const judges = new JudgeService(d.root, d.model, d.clock)
  return {
    judges,
    learning: new LearningService(d.root, d.model, d.memory),
    proposals: new ProposalService(d.root, d.model, d.replayer, d.prompts, d.deployments, d.clock, judges, d.executionKey, judges),
    clusters: new ClusterService(d.root, d.clock),
    alerts: new AlertService(d.root, { deployments: d.deployments, costs, mailer, http: d.http, clock: d.clock, slackWebhook: d.slackWebhook, vault: d.vault }),
    schedules: new ScheduleService(d.root, d.starter, d.clock),
    costs,
    mailer,
  }
}
export type QualityServices = ReturnType<typeof createQuality>
