import * as path from 'node:path';
import * as vscode from 'vscode';
import { AgyBackendManager } from './acp/agyBackendManager.js';
import { GOOGLE_AUTH_PROVIDER_LABEL, GoogleAuthenticationProvider } from './auth/googleAuthenticationProvider.js';
import { checkAndEnsureProposedApi } from './bootstrap/argvPatcher.js';
import { AgyLanguageModelProvider } from './models/agyLanguageModelProvider.js';
import { AgyQuotaService } from './quota/agyQuotaService.js';
import { QuotaStatusUI } from './quota/quotaStatusUI.js';
import { AgyChatParticipant } from './sessions/agyChatParticipant.js';
import { AgyCustomizationProvider } from './sessions/agyCustomizationProvider.js';
import { AgySessionContentProvider } from './sessions/agySessionContentProvider.js';
import { AgySessionController } from './sessions/agySessionController.js';
import { BrowserSubagentRenderer, openMediaPreviewPanel } from './sessions/browserSubagentRenderer.js';
import { ANTIGRAVITY_SCHEME, AUTH_PROVIDER_ID, EXTENSION_ID } from './shared/contracts.js';

const DEFAULT_QUOTA_POLL_SEC = 60;
const AUTH_SCOPES: readonly string[] = ['antigravity'];

async function syncTrustedExtensionUsage(createIfNone = false): Promise<void> {
  try {
    const existing = await vscode.authentication.getSession(AUTH_PROVIDER_ID, AUTH_SCOPES, { silent: true });
    if (existing !== undefined || !createIfNone) {
      return;
    }
    await vscode.authentication.getSession(AUTH_PROVIDER_ID, AUTH_SCOPES, { createIfNone: true });
  } catch {
    // Ignore errors when authentication provider is not ready or access prompt was declined.
  }
}

function resolveQuotaIntervalSec(): number {
  const config = vscode.workspace.getConfiguration('antigravityHarness');
  const configured = config.get<number>('quotaRefreshIntervalSec');
  if (configured !== undefined && Number.isFinite(configured) && configured >= 15) {
    return configured;
  }
  return DEFAULT_QUOTA_POLL_SEC;
}

function resolveMediaArgPath(arg: unknown): string | undefined {
  if (typeof arg === 'string') {
    const trimmed = arg.trim();
    if (trimmed.length === 0) {
      return undefined;
    }
    if (trimmed.startsWith('file://')) {
      try {
        return vscode.Uri.parse(trimmed).fsPath;
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }

  if (arg instanceof vscode.Uri) {
    return arg.fsPath;
  }

  if (typeof arg === 'object' && arg !== null && !Array.isArray(arg)) {
    const record = arg as Record<string, unknown>;
    if (typeof record.path === 'string' && record.path.trim().length > 0) {
      return record.path.trim();
    }
    if (typeof record.uri === 'string' && record.uri.trim().length > 0) {
      return resolveMediaArgPath(record.uri);
    }
  }

  return undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const outputChannel = vscode.window.createOutputChannel('Antigravity Harness');
  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand('antigravityHarness.patchArgvAndReload', async (): Promise<void> => {
      const enabled = await checkAndEnsureProposedApi(EXTENSION_ID, outputChannel);
      if (enabled) {
        void vscode.window.showInformationMessage('Antigravity Harness proposed APIs are already enabled.');
      }
    }),
  );

  const proposedReady = await checkAndEnsureProposedApi(EXTENSION_ID, outputChannel);
  if (!proposedReady) {
    outputChannel.appendLine('[Extension] Waiting for VS Code reload to activate proposed APIs.');
    return;
  }

  const daemonScriptPath = path.join(context.extensionPath, 'dist', 'daemon.js');
  const backend = new AgyBackendManager(context.globalStorageUri.fsPath, outputChannel, {
    daemonScriptPath,
  });
  const quotaService = new AgyQuotaService(backend, outputChannel);
  const browserRenderer = new BrowserSubagentRenderer();
  const lmProvider = new AgyLanguageModelProvider(backend, quotaService);
  const sessionController = new AgySessionController(backend, outputChannel);
  browserRenderer.setOnSubagentDiscovered((subagentId) => {
    sessionController.registerSubagentSessionId(subagentId);
  });
  const attachmentDir = path.join(context.globalStorageUri.fsPath, 'attachments');
  const configuredAppDataDir = vscode.workspace
    .getConfiguration('antigravityHarness')
    .get<string>('appDataDir')
    ?.trim();
  const resolvedAppDataDir =
    configuredAppDataDir !== undefined && configuredAppDataDir.length > 0 ? configuredAppDataDir : 'antigravity';
  const chatParticipant = new AgyChatParticipant(
    backend,
    sessionController,
    lmProvider,
    quotaService,
    browserRenderer,
    outputChannel,
    (sessionId: string, mode: string): void => {
      backend.setSessionMode(sessionId, mode);
    },
    attachmentDir,
  );

  const contentProvider = new AgySessionContentProvider(
    backend,
    sessionController,
    browserRenderer,
    outputChannel,
    attachmentDir,
    (sessionId) => chatParticipant.getActiveSession(sessionId),
    (modelId, maxContextTokens, authoritative): void => {
      lmProvider.recordContextWindow(modelId, maxContextTokens, authoritative);
    },
    (modelId): number | undefined => lmProvider.getModelContextLimit(modelId),
    (modelId): string | undefined => lmProvider.getModelDisplayName(modelId),
    undefined,
    resolvedAppDataDir,
  );
  const customizationRegistration = AgyCustomizationProvider.register(backend, sessionController, resolvedAppDataDir);
  const participant = vscode.chat.createChatParticipant(ANTIGRAVITY_SCHEME, chatParticipant.createHandler());

  const runLogin = async (): Promise<void> => {
    await backend.authenticateWithGoogle();
    await quotaService.refresh(true);
    await sessionController.refreshSessions();
  };

  const runLogout = async (): Promise<void> => {
    try {
      await backend.logout();
      await quotaService.refresh(true);
      await sessionController.refreshSessions();
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      outputChannel.appendLine(`[Extension] Sign-out failed: ${message}`);
      void vscode.window.showErrorMessage(`Antigravity sign-out failed: ${message}`);
    }
  };

  const googleAuthProvider = new GoogleAuthenticationProvider(quotaService, {
    login: runLogin,
    logout: runLogout,
  });

  let lastRecordedSignedInEmail: string | undefined;
  const authUsageSubscription = quotaService.onDidChangeSnapshot((snapshot) => {
    const email = snapshot.signedIn ? snapshot.email?.trim() : undefined;
    if (email !== undefined && email.length > 0 && email !== lastRecordedSignedInEmail) {
      lastRecordedSignedInEmail = email;
      void syncTrustedExtensionUsage(false);
    } else if (!snapshot.signedIn) {
      lastRecordedSignedInEmail = undefined;
    }
  });

  const quotaStatusUI = new QuotaStatusUI(quotaService, {
    openModelsCommand: 'antigravityHarness.showQuotaPicker',
    openSettingsCommand: 'antigravityHarness.openSettings',
    signInCommand: 'antigravityHarness.signIn',
    signOutCommand: 'antigravityHarness.signOut',
  });

  context.subscriptions.push(
    backend,
    quotaService,
    lmProvider,
    sessionController,
    contentProvider,
    customizationRegistration.disposable,
    chatParticipant,
    participant,
    googleAuthProvider,
    authUsageSubscription,
    quotaStatusUI,
    vscode.lm.registerLanguageModelChatProvider('antigravity', lmProvider),
    vscode.chat.registerChatSessionContentProvider(ANTIGRAVITY_SCHEME, contentProvider, participant, {
      supportsInterruptions: true,
    }),
    vscode.authentication.registerAuthenticationProvider(
      AUTH_PROVIDER_ID,
      GOOGLE_AUTH_PROVIDER_LABEL,
      googleAuthProvider,
      { supportsMultipleAccounts: false },
    ),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('antigravityHarness.quotaRefreshIntervalSec')) {
        quotaService.startPolling(resolveQuotaIntervalSec());
      }
    }),
    vscode.commands.registerCommand('antigravityHarness.showQuotaPicker', async (): Promise<void> => {
      await quotaStatusUI.showQuotaPicker();
    }),
    vscode.commands.registerCommand('antigravityHarness.manageModels', async (): Promise<void> => {
      void quotaService.refresh();
      await vscode.commands.executeCommand(
        'workbench.action.chat.manage',
        '@provider:"Antigravity"',
        ANTIGRAVITY_SCHEME,
      );
    }),
    vscode.commands.registerCommand('antigravityHarness.signIn', async (): Promise<void> => {
      try {
        await runLogin();
        if (quotaService.latestSnapshot.signedIn) {
          await syncTrustedExtensionUsage(true);
        }
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        outputChannel.appendLine(`[Extension] Google sign-in failed: ${message}`);
        void vscode.window.showErrorMessage(`Antigravity Google sign-in failed: ${message}`);
      }
    }),
    vscode.commands.registerCommand('antigravityHarness.signOut', async (): Promise<void> => {
      await runLogout();
    }),
    vscode.commands.registerCommand('antigravityHarness.openSettings', async (): Promise<void> => {
      await vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${EXTENSION_ID}`);
    }),
    vscode.commands.registerCommand('antigravityHarness.restartBackend', async (): Promise<void> => {
      await backend.restart();
      await sessionController.refreshSessions();
      await quotaService.refresh(true);
    }),
    vscode.commands.registerCommand('antigravityHarness.refreshSessions', async (): Promise<void> => {
      await sessionController.refreshSessions();
      await quotaService.refresh(true);
    }),
    vscode.commands.registerCommand(
      'antigravityHarness._onEditingAction',
      async (sessionResourceRaw?: unknown, actionRaw?: unknown): Promise<void> => {
        await sessionController.handleEditingAction(sessionResourceRaw, actionRaw);
      },
    ),
    vscode.commands.registerCommand('antigravityHarness._resolveQuestionCarousel', (payload?: unknown): boolean => {
      return chatParticipant.resolvePendingCarousel(payload);
    }),
    vscode.commands.registerCommand(
      'antigravityHarness.openMediaPreview',
      async (mediaArg?: unknown, titleArg?: unknown): Promise<void> => {
        let resolvedPath = resolveMediaArgPath(mediaArg);
        if (resolvedPath === undefined) {
          const picked = await vscode.window.showOpenDialog({
            canSelectMany: false,
            filters: {
              Media: ['webm', 'webp', 'png', 'jpg', 'jpeg'],
            },
            title: 'Select Antigravity Browser Recording or Screenshot',
          });
          resolvedPath = picked?.[0]?.fsPath;
        }

        if (resolvedPath !== undefined && resolvedPath.length > 0) {
          const title = typeof titleArg === 'string' && titleArg.length > 0 ? titleArg : undefined;
          openMediaPreviewPanel(resolvedPath, title);
        }
      },
    ),
  );

  quotaService.startPolling(resolveQuotaIntervalSec());

  void quotaService.refresh().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    outputChannel.appendLine(`[Extension] Initial quota refresh warning: ${message}`);
  });

  void (async (): Promise<void> => {
    try {
      await backend.ensureStarted();
      await sessionController.refreshSessions();
      await quotaService.refresh(true);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      outputChannel.appendLine(`[Extension] Initial backend warmup warning: ${message}`);
    }
  })();
}

export function deactivate(): void {
  // All resources are disposed automatically via context.subscriptions.
}
