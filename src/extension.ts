import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';
import { ControlViewProvider, StatusViewProvider } from './controlViewProvider';

export function activate(context: vscode.ExtensionContext): void {
  const provider = new ChatViewProvider(
    context.extensionUri,
    context.globalStorageUri,
    context.secrets,
    context.globalState,
  );
  const control = new ControlViewProvider(provider);
  const status = new StatusViewProvider(provider);

  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider(ControlViewProvider.viewType, control, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.window.registerWebviewViewProvider(StatusViewProvider.viewType, status, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    provider,
    vscode.commands.registerCommand('auggieChat.open', () => provider.openView()),
    vscode.commands.registerCommand('auggieChat.openControlCenter', () => provider.openControlPanel()),
    vscode.commands.registerCommand('auggieChat.pushToCosmos', () => provider.pushToCosmosCommand()),
    vscode.commands.registerCommand('auggieChat.bringToLocal', () => provider.bringToLocalCommand()),
    vscode.commands.registerCommand('auggieChat.showStatus', () => provider.showStatus()),
    vscode.commands.registerCommand('auggieChat.newChat', () => provider.newChat()),
    vscode.commands.registerCommand('auggieChat.addExternalFolder', () =>
      provider.addExternalFolderCommand(),
    ),
    vscode.commands.registerCommand('auggieChat.restartClient', () => provider.restartClient()),
    vscode.commands.registerCommand('auggieChat.openCosmos', () => provider.openCosmos()),
    vscode.commands.registerCommand('auggieChat.openCosmosConnectors', () =>
      provider.openCosmosConnectors(),
    ),
    vscode.commands.registerCommand('auggieChat.refreshMcp', () => provider.refreshMcp()),
    vscode.commands.registerCommand('auggieChat.signIn', () => provider.signInCommand()),
    vscode.commands.registerCommand('auggieChat.signOut', () => provider.signOutCommand()),
    vscode.commands.registerCommand('auggieChat.chooseDefaultModel', () =>
      provider.chooseDefaultModelCommand(),
    ),
    vscode.commands.registerCommand('auggieChat.installCli', async () => {
      await provider.openView();
      await provider.handleInstallCli();
    }),
  );

  // Setup and ACP startup are lazy: opening the view renders immediately,
  // then authentication/model discovery and indexing continue in background.
}

export function deactivate(): void {
  // Disposals handled via context.subscriptions
}
