# @ap/ai-providers

The **Ask with** menu lists Code Hands AI's configured builder providers.

| Provider | Class | Notes |
| --- | --- | --- |
| Anthropic API key | `AnthropicApiProvider` | `ANTHROPIC_API_KEY` or a key saved in settings. Builds return files as JSON and we write them inside the working copy only |
| Claude Code CLI | `ClaudeCliProvider` | `claude -p`, prompt on stdin, JSON result. Runs without the API key so it uses the Claude subscription, unless allowed |
| Claude Code and Codex for workflow runs | `LocalModels` | One question, one answer, no tools: [how](../../docs/builder.md#workflows-that-run-on-your-own-plan). Made only by a console on the owner's own computer |
| Codex CLI | `CodexCliProvider` | `codex exec`, prompt on stdin, last message read from a file |
| DeepSeek, OpenAI, OpenAI-compatible | `ChatApiProvider` | Shares the workflow gateway's Chat Completions clients. The console supplies encrypted credentials or environment keys. |
| Scripted | `ScriptedProvider` | Tests and the scripted walk-through only |

`ProviderRegistry` lists readiness without calling a model, remembers the last pick and runs a Test call only on request. `SettingsStore` stores model choices and the legacy Anthropic key outside Git. See [provider setup](../../README.md#choose-a-provider-for-ask-ai).

Tests use a fake executable (`test/fake-cli.mjs`) and a local fake HTTP server. They never call the real CLIs or the API.

See [docs/builder.md](../../docs/builder.md) for the exact flags.
