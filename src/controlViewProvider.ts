import * as vscode from 'vscode';
import { ChatViewProvider } from './chatViewProvider';

/** Activity-bar view. The same control screen can also open as a full editor tab. */
export class ControlViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'auggieChat.controlView';
  private subscription?: vscode.Disposable;

  constructor(private readonly chat: ChatViewProvider) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.subscription?.dispose();
    this.subscription = this.chat.connectWebview(webviewView.webview, 'control');
    webviewView.onDidDispose(() => this.subscription?.dispose());
  }
}
