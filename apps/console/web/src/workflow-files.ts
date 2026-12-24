/** Git status already excludes ignored files. Match the entire workspace and workflow segments. */
export function workflowFiles<T extends { path: string }>(files: T[], tenant: string, name: string): T[] {
  if (![tenant, name].every(s => s && !/[\\/]/.test(s) && s !== '.' && s !== '..')) return []
  const prefix = `clients/${tenant}/${name}/`
  return files.filter(f => f.path.startsWith(prefix))
}
