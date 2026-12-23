// A stand-in for the codex program, for the desktop checks only, so they never start the real one. It answers --version
// and "login status" as a program that is not signed in.
if (process.argv.includes('--version')) console.log('codex-cli 9.9.9 (Fake Codex)')
else {
  console.log('Not logged in')
  process.exit(1)
}
