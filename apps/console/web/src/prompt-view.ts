/** What the prompt screen derives from a prompt's versions and customer texts. */

/** The version Deploy as draft takes: the draft, else the newest. `versions` are newest first. */
export const draftOf = <V extends { labels: string[] }>(versions: V[]): V | undefined => versions.find((v) => v.labels.includes('draft')) ?? versions[0]

/** The text in use per customer. Older texts stay in the table, switched off. */
export const activeLayers = <L extends { customer: string; active: boolean }>(layers: L[]): L[] => layers.filter((l) => l.active).sort((a, b) => a.customer.localeCompare(b.customer))

export const writtenBy = (createdBy: string | null | undefined): string => (createdBy === 'builder' || createdBy === 'seed' ? 'from files' : createdBy ?? '')
