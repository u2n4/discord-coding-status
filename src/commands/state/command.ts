'use strict';

import { createColors } from 'picocolors';
import type { HookSessionState } from '../../core/hooks/types';

const pc = createColors(Boolean(process.stdout?.isTTY && !process.env.NO_COLOR));

export interface StateCommandContext {
  stateFile: string;
  getState: () => unknown;
  clearState: (sessionId?: string) => void;
  upsertState: (session: HookSessionState) => void;
  getCodexSession: (args: Record<string, string | boolean>) => HookSessionState | null;
  getClaudeSession: (args: Record<string, string | boolean>) => HookSessionState;
  getGrokSession: (args: Record<string, string | boolean>) => Promise<HookSessionState>;
  getMuseSession: (args: Record<string, string | boolean>) => Promise<HookSessionState>;
  getAntigravitySession: (args: Record<string, string | boolean>) => Promise<HookSessionState | null>;
  getGenericSession: (args: Record<string, string | boolean>) => HookSessionState | null;
  isGrokAncestry: () => boolean;
}

function isT3HostedHookEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(
    String(env.T3CODE_THREAD_ID || '').trim()
    || String(env.T3_ACP_MCP_ENDPOINT || '').trim()
  );
}

export async function runStateCommand(
  command: string,
  args: Record<string, string | boolean>,
  loadContext: () => Promise<StateCommandContext>
): Promise<boolean> {
  const providerHook = ['codex-hook', 'claude-hook', 'grok-hook', 'muse-hook', 'antigravity-hook'].includes(command);
  if (!providerHook && !['hook', 'clear', 'state'].includes(command)) {
    return false;
  }

  // T3 represents embedded agents itself. A known T3 hook needs no store,
  // config, provider or stdin. Check again for markers loaded from .env.
  const context = providerHook && isT3HostedHookEnv() ? null : await loadContext();
  if (!context || (providerHook && isT3HostedHookEnv())) {
    if (command === 'antigravity-hook') {
      process.stdout.write('{}\n');
    }
    return true;
  }

  if (command === 'state') {
    console.log(JSON.stringify(context.getState(), null, 2));
    return true;
  }

  if (command === 'clear') {
    const sessionId = (args['session-id'] || args.session_id || args['sessionId']) as string | undefined;
    context.clearState(sessionId || undefined);
    console.log(pc.green(`✔ ${sessionId ? `Cleared session ${sessionId}` : 'Cleared all active sessions'}`));
    return true;
  }

  switch (command) {
    case 'codex-hook': {
      const session = context.getCodexSession(args);
      if (session) context.upsertState(session);
      return true;
    }
    case 'claude-hook':
      context.upsertState(context.isGrokAncestry() ? await context.getGrokSession(args) : context.getClaudeSession(args));
      return true;
    case 'grok-hook':
      context.upsertState(await context.getGrokSession(args));
      return true;
    case 'muse-hook':
      context.upsertState(await context.getMuseSession(args));
      return true;
    case 'antigravity-hook': {
      const session = await context.getAntigravitySession(args);
      if (session) context.upsertState(session);
      process.stdout.write('{}\n');
      return true;
    }
  }

  const session = context.getGenericSession(args);
  if (!session) {
    console.error(pc.red('✖ Missing valid hook state. Required: --tool <name>. Recommended: --session-id <id> --cwd "$PWD".'));
    process.exitCode = 1;
    return true;
  }

  context.upsertState(session);
  console.log(JSON.stringify({ ok: true, stateFile: context.stateFile, session }, null, 2));
  return true;
}
