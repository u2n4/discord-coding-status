'use strict';

export interface RichStateParts {
  planText: string | null;
  limitsText: string | null;
}

export interface PresencePayload {
  details?: string;
  state?: string;
  startTimestamp?: Date;
  instance: false;
  largeImageKey?: string;
  smallImageKey?: string;
  buttons?: PresenceButton[];
}

export interface PresenceButton {
  label: string;
  url: string;
}
