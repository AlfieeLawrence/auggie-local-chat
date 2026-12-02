import type { Auggie } from '@augmentcode/auggie-sdk';

export interface PermissionOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | string;
}

export interface PermissionRequest {
  sessionId?: string;
  options: PermissionOption[];
  toolCall?: {
    toolCallId?: string;
    title?: string | null;
    name?: string | null;
    kind?: string | null;
    rawInput?: unknown;
    locations?: unknown;
  };
}

export type PermissionHandler = (
  request: PermissionRequest,
) => Promise<{ outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' } }>;

type RuntimeClient = {
  requestPermission?: PermissionHandler;
  [key: string]: unknown;
};

type RuntimePrototype = {
  createClient(agent: unknown): RuntimeClient;
  __auggieLocalChatPatched?: boolean;
};

let handlerForNextClient: PermissionHandler | undefined;

/**
 * The upstream SDK currently auto-selects the first ACP permission option.
 * Patch its runtime client factory so the extension can display the actual
 * approval request. The method is TypeScript-private, but is a normal method
 * (not a JS #private field) in SDK 0.2.
 */
function installBridge(AuggieClass: typeof import('@augmentcode/auggie-sdk').Auggie): void {
  const proto = AuggieClass.prototype as unknown as RuntimePrototype;
  if (proto.__auggieLocalChatPatched) {
    return;
  }

  const original = proto.createClient;
  proto.createClient = function patchedCreateClient(agent: unknown): RuntimeClient {
    const client = original.call(this, agent);
    const capturedHandler = handlerForNextClient;
    if (capturedHandler) {
      client.requestPermission = capturedHandler;
    }
    return client;
  };
  proto.__auggieLocalChatPatched = true;
}

export async function createAuggieWithPermissionHandler(
  options: Parameters<typeof import('@augmentcode/auggie-sdk').Auggie.create>[0],
  handler: PermissionHandler,
): Promise<Auggie> {
  const { Auggie: AuggieClass } = await import('@augmentcode/auggie-sdk');
  installBridge(AuggieClass);
  handlerForNextClient = handler;
  try {
    return await AuggieClass.create(options);
  } finally {
    handlerForNextClient = undefined;
  }
}
