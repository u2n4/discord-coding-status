#!/usr/bin/env node
'use strict';

import { parseArgs } from './commands/args';
import { runStateCommand, type StateCommandContext } from './commands/state/command';

// The same entry point serves installed hooks and interactive commands.
// A hook must never pay to load Discord, setup, the daemon or the menu.
async function loadStateContext(): Promise<StateCommandContext> {
  const { STATE_FILE } = await import('./env');
  const store = await import('./state-store');
  return {
    stateFile: STATE_FILE,
    getState: () => store.cleanupStateSessions(store.readStateFile(), Date.now()),
    clearState: store.clearHookState,
    upsertState: store.upsertHookState,
    getCodexSession: store.codexHookSessionFromArgs,
    getClaudeSession: store.claudeHookSessionFromArgs,
    getGrokSession: async (args) => (await import('./grok-hooks')).grokHookSessionFromArgs(args),
    getMuseSession: async (args) => (await import('./muse-hooks')).museHookSessionFromArgs(args),
    getAntigravitySession: async (args) => (await import('./antigravity-hooks')).antigravityHookSessionFromArgs(args),
    getGenericSession: store.sessionFromArgs,
    isGrokAncestry: store.isGrokProcessAncestry
  };
}

async function main(): Promise<void> {
  const command = process.argv[2] || '';
  if (command === 'daemon') {
    const { startDaemon } = await import('./daemon');
    return startDaemon();
  }

  const args = parseArgs(process.argv.slice(3));
  if (await runStateCommand(command, args, loadStateContext)) {
    return;
  }

  const { runCli } = await import('./cli-main');
  await runCli(command, args);
}

main().catch(async (error) => {
  const { logError } = await import('./env');
  logError('Startup failed', error);
  process.exit(process.exitCode || 1);
});
