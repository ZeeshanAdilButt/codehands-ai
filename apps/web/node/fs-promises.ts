import { promises } from './fs.ts'

export const { readFile, writeFile, appendFile, mkdir, mkdtemp, readdir, rm, unlink, rename, access, stat, lstat, copyFile, cp, realpath, statfs } = promises
export default promises
