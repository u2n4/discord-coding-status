'use strict';

import { createColors } from 'picocolors';

const pc = createColors(Boolean(process.stdout?.isTTY && !process.env.NO_COLOR));

export interface MetaCommandContext {
  appTitle: string;
  version: string;
  author: string;
  website: string;
  repository: string;
  license: string;
  codexClientId: string;
  claudeClientId: string;
  opencodeClientId: string;
  piClientId: string;
  grokClientId: string;
  cursorClientId: string;
  museClientId: string;
  antigravityClientId: string;
  t3ClientId: string;
  skydiveClientId: string;
  configFile: string;
  stateFile: string;
}

export function renderMetaHelp(context: MetaCommandContext): string {
  const accent = (value: string): string => pc.cyan(value);
  const commandText = (value: string): string => pc.bold(value);

  return `${pc.bold(pc.cyan(context.appTitle))} ${context.version} ${pc.dim(`by ${context.author}`)}
${pc.dim('Shows the AI coding tool you are using, and its model, in your Discord status.')}

${pc.bold('Usage:')}
  discord-coding-status                       Open the interactive menu (on a terminal)
  discord-coding-status setup                 Install startup and start the daemon
  discord-coding-status config                Set Discord application IDs and paths
  discord-coding-status config --show         Print the saved config as JSON
  discord-coding-status config --reset        Reset the config to defaults
  discord-coding-status config --no-restart   Save without restarting the daemon
  discord-coding-status daemon                Start the Discord Rich Presence daemon
  discord-coding-status uninstall             Remove managed hooks, startup entry and runtime
  discord-coding-status status                Print startup status
  discord-coding-status hooks setup           Install hooks for every detected harness
  discord-coding-status hooks setup codex     Install hooks for named harnesses only
  discord-coding-status hooks uninstall grok  Remove hooks for named harnesses
  discord-coding-status hooks status          Print hook install status as JSON
  discord-coding-status hook --tool codex     Write or update a local session state
  discord-coding-status codex-hook --event stop
  discord-coding-status claude-hook --event Stop
  discord-coding-status grok-hook --event SessionStart
  discord-coding-status muse-hook --event SessionStart
  discord-coding-status clear --session-id ID
  discord-coding-status state
  discord-coding-status quota
  discord-coding-status quota --tool claude
  discord-coding-status quota --tool grok
  discord-coding-status quota --tool opencode
  discord-coding-status quota --tool cursor
  discord-coding-status --version

${pc.bold('Default Discord Application IDs:')}
  Codex: ${accent(context.codexClientId)}
  Claude Code: ${accent(context.claudeClientId)}
  OpenCode: ${accent(context.opencodeClientId)}
  Pi: ${accent(context.piClientId)}
  Grok: ${accent(context.grokClientId)}
  Cursor: ${accent(context.cursorClientId)}
  Muse Code: ${accent(context.museClientId)}
  Antigravity: ${accent(context.antigravityClientId)}
  Skydive: ${accent(context.skydiveClientId || 'not set — add skydiveClientId')}
  T3 Code: ${accent(context.t3ClientId || 'not set — add t3ClientId')}

${pc.bold('Config file:')}
  ${accent(context.configFile)}

${pc.bold('State file:')}
  ${accent(context.stateFile)}

${pc.bold('Project:')}
  Author: ${accent(context.author)}
  Website: ${accent(context.website)}
  Repository: ${accent(context.repository)}
  License: ${accent(context.license)}

${pc.bold('Examples:')}
  ${commandText('npx @u2n4/discord-coding-status@latest setup')}
  ${commandText('discord-coding-status setup --no-grok-hooks')}
  ${commandText('discord-coding-status hooks setup codex grok')}
  ${commandText('discord-coding-status hooks status')}
  ${commandText('discord-coding-status status')}
  ${commandText('discord-coding-status daemon')}
  ${commandText('discord-coding-status quota --source oauth')}
  ${commandText('discord-coding-status quota --tool claude')}
`;
}

export function runMetaCommand(
  command: string,
  context: MetaCommandContext,
  output: (value: string) => void = console.log
): boolean {
  const normalized = command.trim().toLowerCase();

  if (!normalized || ['help', '--help', '-h'].includes(normalized)) {
    output(renderMetaHelp(context));
    return true;
  }

  if (['version', '--version', '-v'].includes(normalized)) {
    output(context.version);
    return true;
  }

  return false;
}
