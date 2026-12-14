'use strict';

import type { PresenceButton } from './types';

// Discord's activity limits: a button label is 1-32 characters and its URL at
// most 512. Discord rejects the whole activity when a button breaks them, so an
// invalid pair is dropped here instead of blanking the status. Discord does not
// say whether it counts UTF-16 units or code points, nor which schemes it
// accepts, so the label is cut to 32 UTF-16 units (never splitting a character)
// and only https links are sent.
export const MAX_BUTTON_LABEL_LENGTH = 32;
export const MAX_BUTTON_URL_LENGTH = 512;

export function presenceButtonsFrom(label: string | null | undefined, url: string | null | undefined): PresenceButton[] {
  const text = String(label || '').replace(/\s+/g, ' ').trim();
  const link = String(url || '').trim();
  if (!text || !link) {
    return [];
  }

  let parsed: URL;
  try {
    parsed = new URL(link);
  } catch {
    return [];
  }
  // Send the normalized form: it is what Discord measures and opens.
  if (parsed.protocol !== 'https:' || parsed.href.length > MAX_BUTTON_URL_LENGTH) {
    return [];
  }

  return [{ label: truncateLabel(text), url: parsed.href }];
}

function truncateLabel(text: string): string {
  let result = '';
  for (const character of text) {
    if (result.length + character.length > MAX_BUTTON_LABEL_LENGTH) {
      break;
    }
    result += character;
  }
  return result.trim();
}
