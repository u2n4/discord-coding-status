'use strict';

import type { ToolProvider } from '../../core/providers/types';
import { isSkydiveProcess } from '../../core/detection/tool-detection';

export const DEFAULT_SKYDIVE_CLIENT_ID = '1583658799657521195';
export const DEFAULT_SKYDIVE_IMAGE_KEY = 'https://cdn.discordapp.com/app-icons/1583658799657521195/46dffbc2bd565f65705d3a20aed8b35d.png';

export const skydiveProvider: ToolProvider = {
  id: 'skydiveApp',
  family: 'skydive',
  presence: { key: 'skydiveApp', details: '', state: '', family: 'skydive' },
  process: {
    surface: 'desktop',
    priority: 30,
    familyOrder: 63,
    matches: isSkydiveProcess
  },
  setup: {
    name: 'Skydive',
    order: 97,
    probe: { kind: 'desktop', macCandidates: [], windowsStartNames: ['Skydive'] }
  },
  discord: {
    application: 'skydive',
    label: 'Skydive',
    defaultClientId: DEFAULT_SKYDIVE_CLIENT_ID,
    defaultImageKey: DEFAULT_SKYDIVE_IMAGE_KEY
  }
};
