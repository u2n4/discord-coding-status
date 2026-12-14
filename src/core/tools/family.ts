'use strict';

import type { ActiveTool, ToolFamily } from './types';

export function toolFamilyForTool(tool: ActiveTool | null | undefined): ToolFamily {
  if (!tool) {
    return 'other';
  }

  if (tool.family) {
    return tool.family;
  }

  const text = [tool.key, tool.details, tool.state]
    .join(' ')
    .toLowerCase();

  if (text.includes('claude')) {
    return 'claude';
  }

  if (text.includes('codex')) {
    return 'codex';
  }

  if (text.includes('grok')) {
    return 'grok';
  }

  if (text.includes('opencode')) {
    return 'opencode';
  }

  if (text.includes('cursor')) {
    return 'cursor';
  }

  if (text.includes('pi')) {
    return 'pi';
  }

  return 'other';
}
