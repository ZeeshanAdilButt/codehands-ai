/** Puts `value` where code reads `import.meta.url`. The words inside quotes are a name somebody wrote down, not a read, and stay. */
export const rewriteImportMetaUrl = (text, value) => text.replace(/(?<!['"`])import\.meta\.url(?!['"`])/g, () => value)
